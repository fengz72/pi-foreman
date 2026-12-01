/**
 * 环境管理层（v2）：四态统一执行面 + 全异步子进程 + 容器自动发现。
 *
 * 四种环境形态：
 *   1. local-host   本机宿主机 → LocalExecutionEnv（pi-env localDaemon，不可用时回退 NodeExecutionEnv）
 *   2. local-docker 本机容器   → Connection(["docker", "exec", ...]) + RemoteExecutionEnv（零 SSH）
 *   3. ssh-host     远程宿主机 → sshConnection() + RemoteExecutionEnv
 *   4. ssh-docker   远程容器   → Connection(["ssh", ..., "docker", "exec", ...]) + RemoteExecutionEnv
 *
 * 🔴 关键不变量：
 *   - HarnessOptions.env 被频繁调用（~1.8× 模型调用数），Connection 与 ExecutionEnv 必须缓存。
 *   - 绝不使用 spawnSync，全部异步 execFile + AbortSignal，避免卡死事件循环（I-21）。
 *   - 所有拼入远端 shell 的参数必须经过 shQuote() POSIX 单引号转义。
 *   - 共享 bind-mount 路径的环境通过 fsGroup 共享 env.id，确保 (env.id, path) 文件写锁生效（I-17）。
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import {
  Connection,
  LocalExecutionEnv,
  RemoteExecutionEnv,
  acceptHostKey,
  deployDaemon,
  detectPlatform,
  forgetHostKey,
  localDaemon,
  packagedDaemon,
  scanHostKey,
  sshConnection,
} from "@earendil-works/pi-env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT as CONTEXT } from "@earendil-works/chord/context";
import { isHostTrusted, resolveEnvTarget, sshTargetFor } from "./config.mjs";

const execFileAsync = promisify(execFile);

/** pi-env 硬编码的 SSH 安全参数（docker-exec 与远端容器发现共用） */
const SSH_HARDENING = [
  "-T",
  "-a",
  "-x",
  "-o", "BatchMode=yes",
  "-o", "ClearAllForwardings=yes",
  "-o", "ForwardAgent=no",
  "-o", "StrictHostKeyChecking=yes",
  "-o", "GlobalKnownHostsFile=none",
  "-o", "HashKnownHosts=no",
  "-o", "ConnectTimeout=15",
  "-o", "ServerAliveInterval=15",
  "-o", "ServerAliveCountMax=3",
  "-o", "RemoteCommand=none",
  "-o", "PermitLocalCommand=no",
  "-o", "SendEnv=-*",
];

/** POSIX 单引号安全转义 */
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}

/** `docker ps --format '{{.Names}}\t{{.ID}}\t{{.Status}}'` → [{ name, id, status }] */
function parseDockerPs(out) {
  return out.split("\n")
    .map((l) => l.trim().split("\t"))
    .filter((c) => c.length >= 2 && c[0])
    .map((c) => ({ name: c[0], id: c[1], status: c[2] ?? "" }));
}

export class EnvManager {
  #cfg;
  #dir;
  /** @type {Map<string, {connection: Connection, mode: string}>} envName -> connection */
  #connections = new Map();
  /** @type {Connection | null} 本机共享 localDaemon 连接 */
  #localConn = null;
  /** @type {Map<string, object>} `${envName}\0${cwd}` -> ExecutionEnv */
  #envs = new Map();
  /** @type {Map<string, {PATH:string}|undefined>} 每环境一次的远端 PATH 探测结果 */
  #shellEnv = new Map();
  /** @type {Map<string, string[]>} 最近几条远端连接/启动日志，便于定位 255 等无详情退出 */
  #lastLog = new Map();
  /** @type {Map<string, Promise<void>>} 主机首次自动信任去重锁 */
  #trusting = new Map();
  #onLog;

  constructor(cfg, dir, { onLog } = {}) {
    this.#cfg = cfg;
    this.#dir = dir;
    this.#onLog = onLog ?? (() => {});
  }

  names() {
    return Object.keys(this.#cfg.environments ?? {});
  }

  hostNames() {
    return Object.keys(this.#cfg.hosts ?? {});
  }

  isContainer(name) {
    const e = this.#cfg.environments?.[name];
    return Boolean(e && (e.runtime === "docker" || e.container));
  }

  /** 替换内存配置并精准逐出变更或已删除的 host / env 缓存 */
  replaceConfig(nextHosts, nextEnvs) {
    const prevHosts = this.#cfg.hosts ?? {};
    const prevEnvs = this.#cfg.environments ?? {};
    const changedHosts = new Set();

    for (const hName of Object.keys(prevHosts)) {
      if (!nextHosts[hName] || JSON.stringify(nextHosts[hName]) !== JSON.stringify(prevHosts[hName])) {
        changedHosts.add(hName);
      }
    }

    for (const name of Object.keys(prevEnvs)) {
      const prev = prevEnvs[name];
      const next = nextEnvs[name];
      if (!next || JSON.stringify(next) !== JSON.stringify(prev) || changedHosts.has(prev.host) || changedHosts.has(next.host)) {
        this.#evict(name);
      }
    }
    for (const name of [...this.#connections.keys()]) {
      if (!nextEnvs[name]) this.#evict(name);
    }

    this.#cfg.hosts = nextHosts;
    this.#cfg.environments = nextEnvs;
  }

  /** 兼容旧调用 */
  replaceEnvironments(nextEnvs, nextHosts = this.#cfg.hosts) {
    this.replaceConfig(nextHosts, nextEnvs);
  }

  // ── 信任（Host Key Pinning，按 Host 粒度）──────────────────────────────────
  async scanTrust(hostOrEnvName) {
    const { target } = sshTargetFor(hostOrEnvName, this.#cfg, this.#dir);
    return scanHostKey(target);
  }

  async acceptTrust(hostOrEnvName, lines) {
    const { target, hostName } = sshTargetFor(hostOrEnvName, this.#cfg, this.#dir);
    await acceptHostKey(target, lines);
    this.#evictHost(hostName ?? hostOrEnvName);
  }

  async forgetTrust(hostOrEnvName) {
    const { target, hostName } = sshTargetFor(hostOrEnvName, this.#cfg, this.#dir);
    await forgetHostKey(target);
    this.#evictHost(hostName ?? hostOrEnvName);
  }

  /** 列出主机上的 Docker 容器（名称 / ID / 状态），供"添加环境"时校验容器名 */
  async listContainers(hostOrEnvName, { timeoutMs = 20_000 } = {}) {
    const format = "{{.Names}}\t{{.ID}}\t{{.Status}}";
    const out = hostOrEnvName === "local"
      ? await this.#execLocal("docker", ["ps", "--format", format], timeoutMs)
      : await this.#sshExec(
          sshTargetFor(hostOrEnvName, this.#cfg, this.#dir).target,
          `docker ps --format '${format}'`,
          timeoutMs,
        );
    return parseDockerPs(out);
  }

  // ── 连接管理 ────────────────────────────────────────────────────────────────
  #getLocalConnection() {
    if (this.#localConn) return this.#localConn;
    const daemon = localDaemon();
    this.#localConn = new Connection({ command: [daemon], onLog: (t) => this.#onLog("local", t) });
    return this.#localConn;
  }

  /** 取得（或建立）某环境的 Connection。local-host 走共享 localDaemon。 */
  connection(name) {
    const resolved = resolveEnvTarget(name, this.#cfg, this.#dir);
    if (resolved.mode === "local-host") {
      return this.#getLocalConnection();
    }

    const cached = this.#connections.get(name);
    if (cached) return cached.connection;

    const { env, target, mode } = resolved;
    const daemonPath = env.daemonPath ?? "/opt/pi-foreman/pi-env";
    const userArgs = env.containerUser ? ["-u", String(env.containerUser)] : [];
    let connection;

    const log = (t) => {
      this.#appendLog(name, t);
      this.#onLog(name, t);
    };

    if (mode === "local-docker") {
      const cmd = ["docker", "exec", ...userArgs, "-i", env.container, daemonPath];
      connection = new Connection({ command: cmd, onLog: log });
    } else if (mode === "ssh-docker") {
      const sshProgram = this.#cfg.ssh?.program ?? "ssh";
      const args = [
        sshProgram,
        ...this.#sshArgsForTarget(target),
        target.host,
        "docker",
        "exec",
        ...userArgs,
        "-i",
        env.container,
        daemonPath,
      ];
      connection = new Connection({ command: args, onLog: log });
    } else {
      // ssh-host
      connection = sshConnection({ ...target, onLog: log }).connection;
    }

    this.#connections.set(name, { connection, mode });
    return connection;
  }

  /** 取得（或建立）某环境下某目录的 ExecutionEnv（同步版，不处理 binDir PATH 探测） */
  env(name, cwd, { sharedFsId } = {}) {
    const resolved = resolveEnvTarget(name, this.#cfg, this.#dir);
    const effectiveCwd = cwd || resolved.env.cwd || (resolved.mode === "local-host" ? process.cwd() : "/");
    const key = `${name}\u0000${effectiveCwd}\u0000${sharedFsId ?? ""}`;
    const cached = this.#envs.get(key);
    if (cached) return cached;

    const { env, hostName, mode, derived } = resolved;
    const fsId = sharedFsId ?? (env.fsGroup
      ? `pi-fs:${env.fsGroup}`
      : resolved.runtime === "host"
        ? `pi-fs:${hostName}`
        : derived.envId);

    const probedShellEnv = this.#shellEnv.get(name);
    const mergedShellEnv = {
      ...(env.shellEnv ?? {}),
      ...(probedShellEnv ?? {}),
    };

    let execEnv;
    if (mode === "local-host") {
      const localShellEnv = {
        ...process.env,
        ...mergedShellEnv,
        ...(env.binDir && !probedShellEnv ? { PATH: `${env.binDir}:${process.env.PATH ?? ""}` } : {}),
      };
      try {
        execEnv = new LocalExecutionEnv({
          cwd: effectiveCwd,
          connection: this.#getLocalConnection(),
          shellEnv: localShellEnv,
        });
      } catch {
        execEnv = new NodeExecutionEnv({
          cwd: effectiveCwd,
          shellEnv: localShellEnv,
        });
      }
      // 对齐共享文件系统 id，使 local-host 与挂载同目录的 local-docker 共享写锁
      try {
        Object.defineProperty(execEnv, "id", { value: fsId, enumerable: true, configurable: true });
      } catch { /* 若不可重定义则沿用默认值 */ }
    } else {
      execEnv = new RemoteExecutionEnv({
        connection: this.connection(name),
        id: fsId,
        cwd: effectiveCwd,
        ...(Object.keys(mergedShellEnv).length ? { shellEnv: mergedShellEnv } : {}),
      });
    }

    this.#envs.set(key, execEnv);
    return execEnv;
  }

  /** 异步版：按需首次自动信任 SSH host key + 探测 binDir PATH */
  async envAsync(name, cwd, opts) {
    const resolved = resolveEnvTarget(name, this.#cfg, this.#dir);
    if (resolved.target) {
      await this.#ensureTrusted(resolved.hostName, resolved.target);
    }
    if (resolved.env?.binDir && resolved.mode !== "local-host" && !this.#shellEnv.has(name)) {
      await this.#prepareShellEnv(name, cwd || resolved.env.cwd || "/", resolved.env.binDir);
    }
    return this.env(name, cwd, opts);
  }

  async #prepareShellEnv(name, cwd, binDir) {
    const resolved = resolveEnvTarget(name, this.#cfg, this.#dir);
    const probe = new RemoteExecutionEnv({
      connection: this.connection(name),
      id: resolved.derived.envId,
      cwd,
    });
    let out = "";
    const r = await probe.exec('printf %s "$PATH"', {
      cwd,
      onOutput: (t) => { out += t; },
      timeout: 15,
    }, CONTEXT);
    const remotePath = out.trim();
    if (!r.ok || !remotePath) {
      this.#onLog(name, `无法取得远端 PATH（${r.ok ? "空" : r.error?.message}），跳过 binDir 注入`);
      this.#shellEnv.set(name, undefined);
      return;
    }
    const already = remotePath.split(":").includes(binDir);
    this.#shellEnv.set(name, { PATH: already ? remotePath : `${binDir}:${remotePath}` });
    this.#onLog(name, `binDir 已注入 PATH: ${binDir}`);
  }

  // ── 部署（全异步，不阻塞事件循环）──────────────────────────────────────────
  async deploy(name) {
    const resolved = resolveEnvTarget(name, this.#cfg, this.#dir);
    const { env, target, mode } = resolved;

    if (mode === "local-host") {
      const daemon = localDaemon();
      const sha256 = createHash("sha256").update(await readFile(daemon)).digest("hex");
      return { path: daemon, sha256, platform: { platform: process.platform, arch: process.arch }, mode };
    }

    if (mode === "local-docker") {
      const dest = env.daemonPath ?? "/opt/pi-foreman/pi-env";
      const infoOut = await this.#execLocal(
        "docker",
        ["exec", env.container, "sh", "-c", "uname -s && uname -m"],
        30_000,
      );
      const [rawOs, rawArch] = infoOut.trim().split(/\s+/);
      const platform = normalizePlatform(rawOs, rawArch);
      const localBin = packagedDaemon({ platform: platform.platform, arch: platform.arch });
      const sha256 = createHash("sha256").update(await readFile(localBin)).digest("hex");
      const staged = `${dest}.${sha256.slice(0, 12)}.tmp`;

      await this.#execLocal("docker", ["exec", env.container, "mkdir", "-p", dirOf(dest)], 30_000);
      await this.#execLocal("docker", ["cp", localBin, `${env.container}:${staged}`], 120_000);
      const cShaRaw = await this.#execLocal(
        "docker",
        ["exec", env.container, "sh", "-c", `sha256sum ${shQuote(staged)} | cut -d' ' -f1`],
        30_000,
      );
      const cSha = cShaRaw.trim();
      if (cSha !== sha256) throw new Error(`容器内校验失败: ${cSha} != ${sha256}`);
      await this.#execLocal(
        "docker",
        ["exec", env.container, "sh", "-c", `chmod 755 ${shQuote(staged)} && mv -f ${shQuote(staged)} ${shQuote(dest)}`],
        30_000,
      );
      return { path: dest, sha256, platform, mode };
    }

    // ssh-host 或 ssh-docker
    await this.#ensureTrusted(resolved.hostName, target);
    const remote = await detectPlatform(target);
    const localBin = packagedDaemon({ platform: remote.platform, arch: remote.arch });
    const sha256 = createHash("sha256").update(await readFile(localBin)).digest("hex");

    if (mode === "ssh-host") {
      const path = await deployDaemon(target, remote, localBin);
      return { path, sha256, platform: remote, mode };
    }

    // ssh-docker：异步 scp → 宿主机 sha256 → docker cp → 容器内 sha256 → 原子 mv
    const dest = env.daemonPath ?? "/opt/pi-foreman/pi-env";
    const staged = `${dest}.${sha256.slice(0, 12)}.tmp`;
    const hostTmp = `/tmp/pi-env-${sha256.slice(0, 12)}-${process.pid}`;
    const sh = (cmd, ms = 60_000) => this.#sshExec(target, cmd, ms);

    await this.#scp(localBin, target, hostTmp);
    try {
      const hostSha = (await sh(`sha256sum ${shQuote(hostTmp)} | cut -d' ' -f1`)).trim();
      if (hostSha !== sha256) throw new Error(`宿主机校验失败: ${hostSha} != ${sha256}`);

      // 用宿主机 root/docker 默认权限 mkdir & chmod，避免 containerUser 无权限写 /opt
      await sh(`docker exec ${shQuote(env.container)} mkdir -p ${shQuote(dirOf(dest))}`);
      await sh(`docker cp ${shQuote(hostTmp)} ${shQuote(`${env.container}:${staged}`)}`, 120_000);
      const cSha = (await sh(`docker exec ${shQuote(env.container)} sh -c ${shQuote(`sha256sum ${shQuote(staged)} | cut -d' ' -f1`)}`)).trim();
      if (cSha !== sha256) throw new Error(`容器内校验失败: ${cSha} != ${sha256}`);
      await sh(`docker exec ${shQuote(env.container)} sh -c ${shQuote(`chmod 755 ${shQuote(staged)} && mv -f ${shQuote(staged)} ${shQuote(dest)}`)}`);
    } finally {
      await sh(`rm -f ${shQuote(hostTmp)}`, 15_000).catch(() => {});
    }
    return { path: dest, sha256, platform: remote, mode };
  }

  // ── 健康探测 ────────────────────────────────────────────────────────────────
  async probe(name, { timeoutMs = 5000, cwd } = {}) {
    const t0 = Date.now();
    let mode;
    try {
      const resolved = resolveEnvTarget(name, this.#cfg, this.#dir);
      mode = resolved.mode;
      const targetCwd = cwd ?? resolved.env.cwd ?? (mode === "local-host" ? process.cwd() : undefined);

      if (mode === "local-host") {
        let info = { os: process.platform, arch: process.arch, home: process.env.HOME, cwd: targetCwd, features: ["listFiles"] };
        let connectMs = 0;
        try {
          info = await this.#getLocalConnection().info(AbortSignal.timeout(timeoutMs));
          connectMs = Date.now() - t0;
        } catch {
          connectMs = Date.now() - t0;
        }
        const t1 = Date.now();
        const r = await this.env(name, targetCwd).fileInfo(targetCwd, CONTEXT);
        if (!r.ok) throw new Error(r.error?.message ?? "目录不可达");
        const opMs = Date.now() - t1;
        return { ok: true, info, connectMs, opMs, mode };
      }

      if (mode === "ssh-host" || mode === "ssh-docker") {
        await this.#ensureTrusted(resolved.hostName, resolved.target);
      }

      if (!this.#connections.has(name)) this.#lastLog.delete(name);
      const info = await this.connection(name).info(AbortSignal.timeout(timeoutMs));
      const connectMs = Date.now() - t0;
      let opMs;
      if (targetCwd) {
        const t1 = Date.now();
        const r = await this.env(name, targetCwd).fileInfo(targetCwd, { abortSignal: AbortSignal.timeout(timeoutMs) });
        if (!r.ok) throw new Error(r.error?.message ?? r.error?.code ?? "工作目录探测失败");
        opMs = Date.now() - t1;
      }
      return { ok: true, info, connectMs, opMs, mode };
    } catch (error) {
      const rawMsg = describeError(error);
      if (mode === "ssh-host" || mode === "ssh-docker") {
        try {
          const { hostName, target } = resolveEnvTarget(name, this.#cfg, this.#dir);
          const logs = this.#lastLog.get(name) ?? [];
          if (/HostKeyChangedError|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(rawMsg)
            || logs.some((l) => /REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(l))) {
            return {
              ok: false,
              error: `主机 ${target.host} 的 SSH 密钥已变更，请确认主机安全后点击“重置密钥”或运行 foreman trust ${hostName} --reset`,
              ms: Date.now() - t0,
              mode,
            };
          }
          const trusted = isHostTrusted(target);
          if (!trusted && /is not trusted yet|exited with code 255|Host key verification failed/i.test(rawMsg)) {
            return {
              ok: false,
              error: `主机 ${target.host} 尚未信任 host key，请点击“信任密钥”或运行: foreman trust ${hostName}`,
              ms: Date.now() - t0,
              mode,
            };
          }
          if (mode === "ssh-docker" && /exited with code 255/i.test(rawMsg)) {
            const hint =
              logs.find((l) => /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key verification failed|Permission denied|No such container|docker: command not found|not running/i.test(l))
              ?? logs[logs.length - 1];
            if (hint) {
              return {
                ok: false,
                error: `ssh-docker 连接失败 (exit 255): ${hint}`,
                ms: Date.now() - t0,
                mode,
              };
            }
          }
        } catch { /* 回退到原始错误 */ }
      }
      return { ok: false, error: rawMsg, ms: Date.now() - t0, mode };
    }
  }

  async closeAll() {
    for (const name of [...this.#connections.keys()]) this.#evict(name);
    if (this.#localConn) {
      try { this.#localConn.close(); } catch { /* ignore */ }
      this.#localConn = null;
    }
    this.#envs.clear();
    this.#shellEnv.clear();
    this.#lastLog.clear();
  }

  // ── 内部工具 ────────────────────────────────────────────────────────────────
  async #ensureTrusted(hostName, target) {
    if (!target || this.#cfg.ssh?.autoTrust === false) return;
    if (isHostTrusted(target)) return;
    const inflight = this.#trusting.get(hostName);
    if (inflight) return inflight;
    const task = (async () => {
      const scan = await scanHostKey(target);
      await acceptHostKey(target, scan.lines);
      this.#evictHost(hostName);
      this.#onLog(hostName, `首次连接自动信任 SSH host key (${target.host})`);
    })().finally(() => {
      if (this.#trusting.get(hostName) === task) this.#trusting.delete(hostName);
    });
    this.#trusting.set(hostName, task);
    return task;
  }

  #appendLog(name, chunk) {
    const lines = String(chunk ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;
    const prev = this.#lastLog.get(name) ?? [];
    this.#lastLog.set(name, prev.concat(lines).slice(-10));
  }

  #evictHost(hostName) {
    for (const [envName, e] of Object.entries(this.#cfg.environments ?? {})) {
      if (e?.host === hostName) this.#evict(envName);
    }
  }

  #evict(name) {
    const cached = this.#connections.get(name);
    if (cached) {
      try { cached.connection.close(); } catch (e) { this.#onLog(name, `close 失败: ${e.message}`); }
      this.#connections.delete(name);
    }
    const prefix = `${name}\u0000`;
    for (const key of [...this.#envs.keys()]) if (key.startsWith(prefix)) this.#envs.delete(key);
    this.#shellEnv.delete(name);
    this.#lastLog.delete(name);
  }

  #sshArgsForTarget(target) {
    const args = [
      ...SSH_HARDENING,
      "-o", `UserKnownHostsFile=${target.knownHostsFile}`,
      "-o", `HostKeyAlias=${target.hostKeyAlias}`,
    ];
    if (target.user) args.push("-l", target.user);
    if (target.port) args.push("-p", String(target.port));
    if (target.identityFile) args.push("-i", target.identityFile, "-o", "IdentitiesOnly=yes");
    if (target.configFile) args.push("-F", target.configFile);
    args.push("--");
    return args;
  }

  async #execLocal(bin, args, timeoutMs = 30_000) {
    try {
      const { stdout } = await execFileAsync(bin, args, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return stdout;
    } catch (e) {
      const detail = e.stderr || e.stdout || e.message;
      throw new Error(`${bin} ${args[0] ?? ""} 失败: ${String(detail).trim()}`);
    }
  }

  async #sshExec(target, command, timeoutMs = 120_000) {
    const program = this.#cfg.ssh?.program ?? "ssh";
    const args = [...this.#sshArgsForTarget(target), target.host, command];
    try {
      const { stdout } = await execFileAsync(program, args, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return stdout;
    } catch (e) {
      const detail = e.stderr || e.stdout || e.message;
      throw new Error(`ssh 执行失败: ${command}\n${String(detail).trim()}`);
    }
  }

  async #scp(localPath, target, remotePath, timeoutMs = 300_000) {
    const sshProg = this.#cfg.ssh?.program;
    let scpProgram = "scp";
    if (sshProg) {
      const base = basename(sshProg);
      scpProgram = base === "ssh" ? join(dirname(sshProg), "scp") : sshProg.replace(/ssh$/, "scp");
      if (scpProgram === sshProg) scpProgram = "scp";
    }
    const args = [
      "-o", "BatchMode=yes",
      "-o", "StrictHostKeyChecking=yes",
      "-o", `UserKnownHostsFile=${target.knownHostsFile}`,
      "-o", `HostKeyAlias=${target.hostKeyAlias}`,
    ];
    if (target.port) args.push("-P", String(target.port));
    if (target.identityFile) args.push("-i", target.identityFile, "-o", "IdentitiesOnly=yes");
    if (target.configFile) args.push("-F", target.configFile);
    const user = target.user ? `${target.user}@` : "";
    args.push(localPath, `${user}${target.host}:${remotePath}`);
    try {
      await execFileAsync(scpProgram, args, {
        encoding: "utf8",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const detail = e.stderr || e.stdout || e.message;
      throw new Error(`scp 失败: ${String(detail).trim()}`);
    }
  }
}

function normalizePlatform(osRaw, archRaw) {
  const os = String(osRaw ?? "").toLowerCase().includes("darwin") ? "darwin" : "linux";
  const a = String(archRaw ?? "").toLowerCase();
  const arch = (a === "aarch64" || a === "arm64") ? "arm64" : "x64";
  return { platform: os, arch };
}

function dirOf(p) {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

export function describeError(error) {
  const name = error?.constructor?.name ?? "Error";
  const code = error?.code ? ` [${error.code}]` : "";
  return `${name}${code}: ${String(error?.message ?? error).split("\n")[0]}`;
}
