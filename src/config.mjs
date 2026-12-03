/**
 * 配置与路径解析（v2：Host → Environment 两层模型 + 自动迁移 v1）。
 *
 * 原则：
 *   - 唯一和机器绑定的值是 homedir()，且可用 PI_FOREMAN_DATA_DIR 覆盖
 *   - 能派生的绝不写进配置文件：knownHostsFile / hostKeyAlias / envId / daemon 路径
 *   - 配置文件里不存任何凭据（凭据走 ~/.pi/agent/auth.json）
 *   - 所有本地路径必须是【绝对路径】：pi-env 不做 ~ 展开
 */
import { homedir } from "node:os";
import { basename, dirname, join, isAbsolute, resolve } from "node:path";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { VALID_ROLES } from "./roles.mjs";

export const ENV_VAR_DATA_DIR = "PI_FOREMAN_DATA_DIR";
export const ENV_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** 应用数据目录。POSIX 下应设 0700。 */
export function dataDir() {
  const override = process.env[ENV_VAR_DATA_DIR];
  const dir = override ? resolve(override) : join(homedir(), ".pi", "pi-foreman");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function paths(dir = dataDir()) {
  return {
    dataDir: dir,
    config: join(dir, "config.json"),
    sessionDb: join(dir, "session.sqlite"),
    sshDir: join(dir, "ssh"),
    knownHosts: join(dir, "ssh", "known_hosts"),
    keysDir: join(dir, "ssh", "keys"),
  };
}

/** 每个 Host 派生出的、不进配置文件的值（同宿主机的容器共享同一份信任锚） */
export function deriveHost(hostName, dir = dataDir()) {
  if (!ENV_NAME_PATTERN.test(hostName)) {
    throw new Error(`主机名 "${hostName}" 非法：必须匹配 ${ENV_NAME_PATTERN}`);
  }
  const p = paths(dir);
  return {
    name: hostName,
    knownHostsFile: p.knownHosts,
    hostKeyAlias: `pi-foreman-host-${hostName}`,
    identityFile: join(p.keysDir, hostName),
  };
}

/** 每个 Environment 派生出的值 */
export function deriveEnv(envName, envCfg, dir = dataDir()) {
  if (!ENV_NAME_PATTERN.test(envName)) {
    throw new Error(`环境名 "${envName}" 非法：必须匹配 ${ENV_NAME_PATTERN}`);
  }
  const hostName = envCfg?.host ?? envName;
  return {
    name: envName,
    hostName,
    envId: envCfg?.fsGroup ? `pi-fs:${envCfg.fsGroup}` : `pi-env:${envName}`,
    ...deriveHost(hostName, dir),
  };
}

const DEFAULT_PEER = Object.freeze({
  allowAgentTool: true,
  maxDepth: 2,
  maxSpawnDepth: 1,
  maxSpawnsPerConv: 8,
});

const DEFAULTS = Object.freeze({
  version: 2,
  ssh: { program: null, configFile: null, autoTrust: true },
  proxy: { http: null, https: null, noProxy: null },
  defaultModel: { provider: null, modelId: null },
  providerExtensions: [],
  mcp: { webAccess: true, servers: {} },
  peer: { ...DEFAULT_PEER },
  roles: {},
  harness: { settings: null },
  hosts: { local: { type: "local" } },
  environments: {},
});

/** 把 v1 扁平 config 自动转成 v2（合并重复 SSH host） */
export function migrateV1ToV2(raw) {
  const hosts = { local: { type: "local" } };
  const environments = {};
  const sshHostMap = new Map();

  for (const [name, e] of Object.entries(raw?.environments ?? {})) {
    if (!e || typeof e !== "object") continue;
    if (e.type === "local") {
      environments[name] = {
        host: "local",
        runtime: e.container ? "docker" : "host",
        ...(e.container ? { container: e.container } : {}),
        ...(e.containerUser ? { containerUser: e.containerUser } : {}),
        ...(e.daemonPath ? { daemonPath: e.daemonPath } : {}),
        ...(e.cwd ? { cwd: e.cwd } : {}),
        ...(e.binDir ? { binDir: e.binDir } : {}),
        ...(e.shellEnv ? { shellEnv: e.shellEnv } : {}),
      };
      continue;
    }

    // ssh 类型：把相同 (host, user, port, identityFile) 的合并到同一个 Host
    const sig = JSON.stringify([e.host, e.user ?? null, e.port ?? null, e.identityFile ?? null]);
    let hostName = sshHostMap.get(sig);
    if (!hostName) {
      hostName = !e.container && ENV_NAME_PATTERN.test(name) ? name : makeUniqueHostName(e.host || name, hosts);
      hosts[hostName] = {
        type: "ssh",
        host: e.host,
        ...(e.user ? { user: e.user } : {}),
        ...(e.port ? { port: e.port } : {}),
        ...(e.identityFile ? { identityFile: e.identityFile } : {}),
      };
      sshHostMap.set(sig, hostName);
    }

    environments[name] = {
      host: hostName,
      runtime: e.container ? "docker" : "host",
      ...(e.container ? { container: e.container } : {}),
      ...(e.containerUser ? { containerUser: e.containerUser } : {}),
      ...(e.daemonPath ? { daemonPath: e.daemonPath } : {}),
      ...(e.cwd ? { cwd: e.cwd } : {}),
      ...(e.binDir ? { binDir: e.binDir } : {}),
      ...(e.shellEnv ? { shellEnv: e.shellEnv } : {}),
    };
  }

  const defaultModel = {
    provider: raw?.model?.provider ?? null,
    modelId: raw?.model?.modelId ?? null,
  };
  const _legacyProviderModule = raw?.model?.providerModule
    ? { providerModule: raw.model.providerModule, providerExport: raw.model.providerExport ?? null }
    : undefined;

  return {
    ...structuredClone(DEFAULTS),
    ssh: { ...DEFAULTS.ssh, ...(raw.ssh ?? {}) },
    proxy: { ...DEFAULTS.proxy, ...(raw.proxy ?? {}) },
    defaultModel,
    ...(_legacyProviderModule ? { _legacyProviderModule } : {}),
    harness: { settings: raw.harness?.settings ?? null },
    hosts,
    environments,
  };
}

function makeUniqueHostName(base, hosts) {
  const clean = String(base ?? "host")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 24) || "host";
  if (!hosts[clean]) return clean;
  for (let i = 2; i < 100; i++) {
    const candidate = `${clean.slice(0, 28)}-${i}`;
    if (!hosts[candidate]) return candidate;
  }
  return `host-${Date.now().toString(36)}`;
}

/** 判断某个 target（hostKeyAlias + knownHostsFile）是否已被信任 */
export function isHostTrusted(target) {
  if (!target?.knownHostsFile || !target?.hostKeyAlias) return false;
  if (!existsSync(target.knownHostsFile)) return false;
  try {
    const content = readFileSync(target.knownHostsFile, "utf8");
    const alias = target.hostKeyAlias;
    return content.split("\n").some((line) => {
      const first = line.trim().split(/\s+/)[0] ?? "";
      return first === alias || first.split(",").includes(alias);
    });
  } catch {
    return false;
  }
}

/**
 * 将 v1 按环境保存的 known_hosts 条目（pi-foreman-<env>）迁移并补充为 v2 按主机别名保存的条目（pi-foreman-host-<host>）。
 * 只做增量克隆，不删除原有条目。
 */
export function migrateKnownHostsForV2(cfg, dir = dataDir()) {
  const khFile = paths(dir).knownHosts;
  if (!existsSync(khFile)) return false;
  const sshHosts = Object.entries(cfg?.hosts ?? {}).filter(([, h]) => h?.type === "ssh");
  if (sshHosts.length === 0) return false;

  const rawLines = readFileSync(khFile, "utf8").split("\n").filter((l) => l.trim() !== "");
  if (rawLines.length === 0) return false;

  const lineSet = new Set(rawLines);
  const appended = [];

  const firstTokenHosts = (line) => (line.trim().split(/\s+/)[0] ?? "").split(",").filter(Boolean);

  for (const [hostName] of sshHosts) {
    const targetAlias = deriveHost(hostName, dir).hostKeyAlias;
    const alreadyTrusted = rawLines.some((l) => firstTokenHosts(l).includes(targetAlias));
    if (alreadyTrusted) continue;

    const legacyAliases = new Set([`pi-foreman-${hostName}`]);
    for (const [envName, e] of Object.entries(cfg?.environments ?? {})) {
      if (e?.host === hostName) legacyAliases.add(`pi-foreman-${envName}`);
    }

    for (const line of rawLines) {
      const trimmed = line.trim();
      const m = trimmed.match(/^(\S+)(\s+.+)$/);
      if (!m) continue;
      const hostsField = m[1].split(",");
      if (!hostsField.some((h) => legacyAliases.has(h))) continue;
      const cloned = `${targetAlias}${m[2]}`;
      if (!lineSet.has(cloned)) {
        lineSet.add(cloned);
        appended.push(cloned);
      }
    }
  }

  if (appended.length === 0) return false;
  const all = [...rawLines, ...appended];
  const tmp = `${khFile}.${process.pid}.tmp`;
  writeFileSync(tmp, `${all.join("\n")}\n`, { mode: 0o600 });
  renameSync(tmp, khFile);
  return true;
}

export function loadConfig(dir = dataDir()) {
  const file = paths(dir).config;
  if (!existsSync(file)) return structuredClone(DEFAULTS);
  const raw = JSON.parse(readFileSync(file, "utf8"));
  let cfg;
  if ((raw.version ?? 1) < 2 && !raw.hosts) {
    cfg = migrateV1ToV2(raw);
  } else {
    const hosts = { local: { type: "local" }, ...(raw.hosts ?? {}) };
    cfg = {
      ...structuredClone(DEFAULTS),
      ...raw,
      version: 2,
      ssh: { ...DEFAULTS.ssh, ...(raw.ssh ?? {}) },
      proxy: { ...DEFAULTS.proxy, ...(raw.proxy ?? {}) },
      defaultModel: {
        provider: raw.defaultModel?.provider ?? raw.model?.provider ?? null,
        modelId: raw.defaultModel?.modelId ?? raw.model?.modelId ?? null,
      },
      providerExtensions: Array.isArray(raw.providerExtensions) ? raw.providerExtensions : [],
      mcp: {
        webAccess: raw.mcp?.webAccess !== false,
        servers: raw.mcp?.servers && typeof raw.mcp.servers === "object" && !Array.isArray(raw.mcp.servers)
          ? { ...raw.mcp.servers }
          : {},
      },
      peer: { ...DEFAULT_PEER, ...(raw.peer ?? {}) },
      roles: raw.roles && typeof raw.roles === "object" ? raw.roles : {},
      harness: { settings: raw.harness?.settings ?? null },
      hosts,
      environments: { ...(raw.environments ?? {}) },
    };
  }
  validateConfig(cfg);
  try {
    migrateKnownHostsForV2(cfg, dir);
  } catch { /* 忽略权限不足等非致命迁移失败 */ }
  return cfg;
}

export function validateConfig(cfg) {
  const errors = [];
  const hosts = cfg.hosts ?? {};
  for (const [hName, h] of Object.entries(hosts)) {
    if (!ENV_NAME_PATTERN.test(hName)) errors.push(`主机名 "${hName}" 非法`);
    if (!h || (h.type !== "local" && h.type !== "ssh")) {
      errors.push(`host ${hName}: type 必须是 "local" 或 "ssh"`);
      continue;
    }
    if (h.type === "ssh") {
      if (!h.host || typeof h.host !== "string") errors.push(`host ${hName}: ssh 主机必须有 host`);
      if (h.port !== undefined && (!Number.isInteger(h.port) || h.port < 1 || h.port > 65535)) {
        errors.push(`host ${hName}: port 必须是 1-65535 的整数`);
      }
      if (h.identityFile && !isAbsolute(h.identityFile)) {
        errors.push(`host ${hName}: identityFile 必须是绝对路径（pi-env 不展开 ~）`);
      }
      if (h.identityFile?.includes("%")) {
        errors.push(`host ${hName}: identityFile 不能含 %（ssh 会展开 token）`);
      }
    }
  }

  for (const [name, env] of Object.entries(cfg.environments ?? {})) {
    if (!ENV_NAME_PATTERN.test(name)) errors.push(`环境名 "${name}" 非法`);
    if (!env || typeof env !== "object") {
      errors.push(`${name}: 环境配置必须是对象`);
      continue;
    }
    if (!env.host || typeof env.host !== "string" || !hosts[env.host]) {
      errors.push(`${name}: host "${env.host ?? ""}" 不存在`);
    }
    const runtime = env.runtime ?? (env.container ? "docker" : "host");
    if (runtime !== "host" && runtime !== "docker") {
      errors.push(`${name}: runtime 必须是 "host" 或 "docker"`);
    }
    if (runtime === "docker" && (!env.container || typeof env.container !== "string")) {
      errors.push(`${name}: docker 环境必须指定 container`);
    }
    if (env.container !== undefined && typeof env.container !== "string") {
      errors.push(`${name}: container 必须是字符串`);
    }
    if (env.containerUser !== undefined && !/^\d+(:\d+)?$/.test(String(env.containerUser))) {
      errors.push(`${name}: containerUser 必须是 "uid" 或 "uid:gid"（例如 "1130:1130"）`);
    }
    if (env.binDir !== undefined && typeof env.binDir !== "string") errors.push(`${name}: binDir 必须是字符串`);
    if (env.fsGroup !== undefined && typeof env.fsGroup !== "string") errors.push(`${name}: fsGroup 必须是字符串`);
    if (env.description !== undefined && typeof env.description !== "string") errors.push(`${name}: description 必须是字符串`);
    if (env.shellEnv !== undefined && (typeof env.shellEnv !== "object" || env.shellEnv === null)) {
      errors.push(`${name}: shellEnv 必须是对象`);
    }
    if (env.readOnly !== undefined && typeof env.readOnly !== "boolean") {
      errors.push(`${name}: readOnly 必须是布尔值`);
    }
    if (env.inspectAllowPrefixes !== undefined) {
      if (!Array.isArray(env.inspectAllowPrefixes)
        || !env.inspectAllowPrefixes.every((x) => typeof x === "string" && x.trim().length > 0)) {
        errors.push(`${name}: inspectAllowPrefixes 必须是非空字符串数组`);
      }
    }
    if (env.workspaces !== undefined) {
      if (!Array.isArray(env.workspaces)) {
        errors.push(`${name}: workspaces 必须是数组`);
      } else {
        for (const ws of env.workspaces) {
          if (!ws || typeof ws !== "object" || !ws.cwd || typeof ws.cwd !== "string") {
            errors.push(`${name}: workspace 必须包含字符串类型的 cwd`);
          }
        }
      }
    }
  }

  // 角色预设：workspace 默认角色 + roles.<role> 覆盖
  for (const [name, env] of Object.entries(cfg.environments ?? {})) {
    for (const ws of Array.isArray(env?.workspaces) ? env.workspaces : []) {
      if (ws?.role !== undefined && !VALID_ROLES.includes(ws.role)) {
        errors.push(`${name}: workspace role 必须是 ${VALID_ROLES.join(" / ")}`);
      }
    }
  }
  if (cfg.roles !== undefined && cfg.roles !== null) {
    if (!cfg.roles || typeof cfg.roles !== "object" || Array.isArray(cfg.roles)) {
      errors.push("roles 必须是对象（scout / worker / reviewer → { model?, thinkingLevel?, readOnly?, instructions? }）");
    } else {
      for (const [role, preset] of Object.entries(cfg.roles)) {
        if (!VALID_ROLES.includes(role)) {
          errors.push(`roles.${role}: 未知角色，必须是 ${VALID_ROLES.join(" / ")}`);
          continue;
        }
        if (!preset || typeof preset !== "object" || Array.isArray(preset)) {
          errors.push(`roles.${role} 必须是对象`);
          continue;
        }
        if (preset.model !== undefined) {
          const m = preset.model;
          if (!m || typeof m !== "object" || typeof m.provider !== "string" || typeof m.modelId !== "string") {
            errors.push(`roles.${role}.model 必须是 { provider: string, modelId: string }`);
          }
        }
        if (preset.thinkingLevel !== undefined && typeof preset.thinkingLevel !== "string") {
          errors.push(`roles.${role}.thinkingLevel 必须是字符串`);
        }
        if (preset.readOnly !== undefined && typeof preset.readOnly !== "boolean") {
          errors.push(`roles.${role}.readOnly 必须是布尔值`);
        }
        if (preset.instructions !== undefined && typeof preset.instructions !== "string") {
          errors.push(`roles.${role}.instructions 必须是字符串`);
        }
      }
    }
  }
  if (cfg.peer?.maxSpawnDepth !== undefined
    && (!Number.isInteger(cfg.peer.maxSpawnDepth) || cfg.peer.maxSpawnDepth < 0)) {
    errors.push("peer.maxSpawnDepth 必须是非负整数");
  }
  if (cfg.peer?.maxSpawnsPerConv !== undefined
    && (!Number.isInteger(cfg.peer.maxSpawnsPerConv) || cfg.peer.maxSpawnsPerConv < 1)) {
    errors.push("peer.maxSpawnsPerConv 必须是正整数");
  }

  for (const f of ["provider", "modelId"]) {
    if (cfg.defaultModel?.[f] !== undefined && cfg.defaultModel[f] !== null && typeof cfg.defaultModel[f] !== "string") {
      errors.push(`defaultModel.${f} 必须是字符串`);
    }
  }

  if (cfg.peer?.teachers !== undefined) {
    if (!cfg.peer.teachers || typeof cfg.peer.teachers !== "object" || Array.isArray(cfg.peer.teachers)) {
      errors.push("peer.teachers 必须是对象（codex / gemini / 自定义名 → { command, args?, timeoutMs? }）");
    } else {
      for (const [who, spec] of Object.entries(cfg.peer.teachers)) {
        if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
          errors.push(`peer.teachers.${who} 必须是对象`);
          continue;
        }
        if (typeof spec.command !== "string" || !spec.command.trim()) {
          errors.push(`peer.teachers.${who}.command 必须是非空字符串`);
        }
        if (spec.args !== undefined && (!Array.isArray(spec.args) || !spec.args.every((a) => typeof a === "string"))) {
          errors.push(`peer.teachers.${who}.args 必须是字符串数组`);
        }
        if (spec.timeoutMs !== undefined && (typeof spec.timeoutMs !== "number" || !(spec.timeoutMs > 0))) {
          errors.push(`peer.teachers.${who}.timeoutMs 必须是正数`);
        }
      }
    }
  }
  if (cfg.peer?.teacherMaxCalls !== undefined
    && (!Number.isInteger(cfg.peer.teacherMaxCalls) || cfg.peer.teacherMaxCalls < 1)) {
    errors.push("peer.teacherMaxCalls 必须是正整数");
  }

  // 宿主机 MCP 客户端（mcp.webAccess + mcp.servers）
  if (cfg.mcp !== undefined && cfg.mcp !== null) {
    if (!cfg.mcp || typeof cfg.mcp !== "object" || Array.isArray(cfg.mcp)) {
      errors.push("mcp 必须是对象（{ webAccess?, servers? }）");
    } else {
      if (cfg.mcp.webAccess !== undefined && typeof cfg.mcp.webAccess !== "boolean") {
        errors.push("mcp.webAccess 必须是布尔值");
      }
      if (cfg.mcp.servers !== undefined && cfg.mcp.servers !== null) {
        if (typeof cfg.mcp.servers !== "object" || Array.isArray(cfg.mcp.servers)) {
          errors.push("mcp.servers 必须是对象");
        } else {
          for (const [sName, spec] of Object.entries(cfg.mcp.servers)) {
            if (!ENV_NAME_PATTERN.test(sName)) {
              errors.push(`mcp.servers.${sName}: 名称非法（必须匹配 ${ENV_NAME_PATTERN}）`);
              continue;
            }
            if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
              errors.push(`mcp.servers.${sName} 必须是对象`);
              continue;
            }
            if (spec.enabled !== undefined && typeof spec.enabled !== "boolean") {
              errors.push(`mcp.servers.${sName}.enabled 必须是布尔值`);
            }
            const hasCmd = spec.command !== undefined && spec.command !== null;
            const hasUrl = spec.url !== undefined && spec.url !== null;
            if (hasCmd && (typeof spec.command !== "string" || !spec.command.trim())) {
              errors.push(`mcp.servers.${sName}.command 必须是非空字符串`);
            }
            if (hasUrl && (typeof spec.url !== "string" || !/^https?:\/\//i.test(spec.url.trim()))) {
              errors.push(`mcp.servers.${sName}.url 必须是 http:// 或 https:// URL`);
            }
            if (hasCmd && hasUrl) {
              errors.push(`mcp.servers.${sName} 不能同时设置 command 与 url`);
            }
            if (spec.enabled !== false && !hasCmd && !hasUrl) {
              errors.push(`mcp.servers.${sName} 必须设置 command（stdio）或 url（HTTP）`);
            }
            if (spec.args !== undefined && (!Array.isArray(spec.args) || !spec.args.every((a) => typeof a === "string"))) {
              errors.push(`mcp.servers.${sName}.args 必须是字符串数组`);
            }
            for (const mapField of ["env", "headers"]) {
              if (spec[mapField] !== undefined) {
                const m = spec[mapField];
                if (!m || typeof m !== "object" || Array.isArray(m)
                  || !Object.values(m).every((v) => typeof v === "string")) {
                  errors.push(`mcp.servers.${sName}.${mapField} 必须是字符串键值对象`);
                }
              }
            }
            if (spec.cwd !== undefined && (typeof spec.cwd !== "string" || !spec.cwd.trim())) {
              errors.push(`mcp.servers.${sName}.cwd 必须是非空字符串`);
            }
            if (spec.prefix !== undefined && typeof spec.prefix !== "boolean" && typeof spec.prefix !== "string") {
              errors.push(`mcp.servers.${sName}.prefix 必须是布尔值或字符串`);
            }
            if (spec.timeoutMs !== undefined && (typeof spec.timeoutMs !== "number" || !(spec.timeoutMs > 0))) {
              errors.push(`mcp.servers.${sName}.timeoutMs 必须是正数`);
            }
          }
        }
      }
    }
  }

  if (errors.length) throw new Error(`配置校验失败:\n  - ${errors.join("\n  - ")}`);
  return cfg;
}

export const HOST_WRITABLE_FIELDS = Object.freeze([
  "type", "host", "user", "port", "identityFile",
]);

export const ENV_WRITABLE_FIELDS = Object.freeze([
  "host", "runtime", "container", "containerUser", "daemonPath",
  "cwd", "binDir", "shellEnv", "fsGroup", "description", "workspaces",
  "readOnly", "inspectAllowPrefixes",
]);

export function normalizeWorkspaceCwd(cwd) {
  const raw = String(cwd ?? "").trim();
  if (!raw) return "";
  if (raw === "/") return "/";
  return raw.replace(/\/+$/, "") || "/";
}

function uniqStrings(arr) {
  if (!Array.isArray(arr)) return undefined;
  const clean = [...new Set(arr.map((x) => String(x ?? "").trim()).filter(Boolean))];
  return clean.length > 0 ? clean : undefined;
}

export function normalizeWorkspaceInput(input) {
  const cwd = normalizeWorkspaceCwd(input?.cwd);
  if (!cwd) throw new Error("目录路径 cwd 必填");
  const ws = { cwd };
  if (typeof input?.name === "string" && input.name.trim()) ws.name = input.name.trim();
  if (input?.model?.provider && input?.model?.modelId) {
    ws.model = { provider: String(input.model.provider).trim(), modelId: String(input.model.modelId).trim() };
  }
  if (typeof input?.thinkingLevel === "string" && input.thinkingLevel.trim()) {
    ws.thinkingLevel = input.thinkingLevel.trim();
  }
  // 默认角色预设（scout / worker / reviewer）：只读角色会物理移除 write / edit
  if (input?.role !== undefined && input?.role !== null && String(input.role).trim() !== "") {
    const role = String(input.role).trim();
    if (!VALID_ROLES.includes(role)) throw new Error(`workspace role 必须是 ${VALID_ROLES.join(" / ")}`);
    ws.role = role;
  }
  const skills = uniqStrings(input?.skills);
  if (skills) ws.skills = skills;
  const disabledSkills = uniqStrings(input?.disabledSkills);
  if (disabledSkills) ws.disabledSkills = disabledSkills;
  if (typeof input?.instructions === "string" && input.instructions.trim()) {
    ws.instructions = input.instructions.trim();
  }
  return ws;
}

export function getEnvWorkspaces(cfg, envName) {
  const env = cfg?.environments?.[envName];
  if (!env) return [];
  const configured = Array.isArray(env.workspaces)
    ? env.workspaces.filter((w) => w?.cwd).map((w) => normalizeWorkspaceInput(w))
    : [];
  if (configured.length > 0) return configured;
  if (env.cwd) {
    const c = normalizeWorkspaceCwd(env.cwd);
    const seg = c === "/" ? "/" : (c.split("/").filter(Boolean).pop() ?? c);
    return [{ cwd: c, name: seg, implicit: true }];
  }
  return [];
}

export function resolveWorkspaceFor(cfg, envName, cwd) {
  const env = cfg?.environments?.[envName];
  if (!env || !Array.isArray(env.workspaces) || env.workspaces.length === 0) return null;
  const target = normalizeWorkspaceCwd(cwd || env.cwd);
  if (!target) return null;
  const normalized = env.workspaces.filter((w) => w?.cwd).map((w) => normalizeWorkspaceInput(w));
  const exact = normalized.find((w) => w.cwd === target);
  if (exact) return exact;
  let best = null;
  for (const w of normalized) {
    const prefix = w.cwd === "/" ? "/" : `${w.cwd}/`;
    if (target.startsWith(prefix) && (!best || w.cwd.length > best.cwd.length)) {
      best = w;
    }
  }
  return best;
}

function expandTilde(p) {
  const raw = String(p ?? "");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

export function normalizeHostInput(input) {
  const h = {};
  for (const key of HOST_WRITABLE_FIELDS) {
    const value = input?.[key];
    if (value === undefined || value === null || value === "") continue;
    if (key === "port") {
      const n = Number(value);
      if (Number.isFinite(n)) h.port = n;
      continue;
    }
    const trimmed = String(value).trim();
    h[key] = key === "identityFile" ? expandTilde(trimmed) : trimmed;
  }
  if (!h.type) h.type = h.host ? "ssh" : "local";
  return h;
}

export function normalizeEnvInput(input) {
  const env = {};
  for (const key of ENV_WRITABLE_FIELDS) {
    const value = input?.[key];
    if (value === undefined || value === null || value === "") continue;
    if (key === "shellEnv") {
      if (typeof value !== "object" || Array.isArray(value)) throw new Error("shellEnv 必须是对象");
      const clean = {};
      for (const [k, v] of Object.entries(value)) {
        if (v === null || v === undefined || v === "") continue;
        clean[String(k)] = String(v);
      }
      if (Object.keys(clean).length) env.shellEnv = clean;
      continue;
    }
    if (key === "readOnly") {
      if (typeof value === "boolean") {
        env.readOnly = value;
      } else if (value === "true" || value === "false") {
        env.readOnly = value === "true";
      } else {
        throw new Error("readOnly 必须是布尔值");
      }
      continue;
    }
    if (key === "inspectAllowPrefixes") {
      const list = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : null;
      if (!list) throw new Error("inspectAllowPrefixes 必须是字符串数组");
      const clean = [...new Set(list.map((x) => String(x ?? "").trim()).filter(Boolean))];
      if (clean.length) env.inspectAllowPrefixes = clean;
      continue;
    }
    if (key === "workspaces") {
      if (!Array.isArray(value)) throw new Error("workspaces 必须是数组");
      const clean = value.map((w) => normalizeWorkspaceInput(w));
      if (clean.length) env.workspaces = clean;
      continue;
    }
    env[key] = String(value).trim();
  }
  if (!env.runtime) env.runtime = env.container ? "docker" : "host";
  return env;
}

export function upsertWorkspace(cfg, envName, wsInput, dir = dataDir()) {
  const existingEnv = cfg?.environments?.[envName];
  if (!existingEnv) throw new Error(`未知环境: ${envName}`);
  const ws = normalizeWorkspaceInput(wsInput);
  const current = Array.isArray(existingEnv.workspaces)
    ? existingEnv.workspaces.filter((w) => w?.cwd).map((w) => normalizeWorkspaceInput(w))
    : [];
  // 若从隐式 env.cwd 首次新增另一个目录，把原默认 cwd 一并显式化避免丢失入口
  if (current.length === 0 && existingEnv.cwd) {
    const defCwd = normalizeWorkspaceCwd(existingEnv.cwd);
    if (defCwd && defCwd !== ws.cwd) {
      const seg = defCwd === "/" ? "/" : (defCwd.split("/").filter(Boolean).pop() ?? defCwd);
      current.push({ cwd: defCwd, name: seg });
    }
  }
  const idx = current.findIndex((w) => w.cwd === ws.cwd);
  const nextList = [...current];
  if (idx >= 0) nextList[idx] = ws;
  else nextList.push(ws);
  const nextEnv = { ...existingEnv, workspaces: nextList };
  const nextEnvs = { ...cfg.environments, [envName]: nextEnv };
  const file = saveConfig({ ...cfg, environments: nextEnvs }, dir);
  return { file, workspace: ws, environments: nextEnvs };
}

export function removeWorkspace(cfg, envName, cwd, dir = dataDir()) {
  const existingEnv = cfg?.environments?.[envName];
  if (!existingEnv) throw new Error(`未知环境: ${envName}`);
  const target = normalizeWorkspaceCwd(cwd);
  const current = Array.isArray(existingEnv.workspaces)
    ? existingEnv.workspaces.filter((w) => w?.cwd).map((w) => normalizeWorkspaceInput(w))
    : [];
  const nextList = current.filter((w) => w.cwd !== target);
  const nextEnv = { ...existingEnv };
  if (nextList.length > 0) nextEnv.workspaces = nextList;
  else delete nextEnv.workspaces;
  const nextEnvs = { ...cfg.environments, [envName]: nextEnv };
  const file = saveConfig({ ...cfg, environments: nextEnvs }, dir);
  return { file, environments: nextEnvs };
}

export function setHost(cfg, name, hostInput, dir = dataDir()) {
  const h = normalizeHostInput(hostInput);
  const nextHosts = { ...cfg.hosts, [name]: h };
  const file = saveConfig({ ...cfg, hosts: nextHosts }, dir);
  return { file, host: h, hosts: nextHosts };
}

export function removeHost(cfg, name, dir = dataDir()) {
  if (name === "local") throw new Error("内置 local 主机不能删除");
  if (!cfg.hosts?.[name]) throw new Error(`未知主机: ${name}`);
  const dependents = Object.entries(cfg.environments ?? {})
    .filter(([, e]) => e.host === name)
    .map(([envName]) => envName);
  if (dependents.length > 0) {
    throw new Error(`主机 ${name} 下还有环境（${dependents.join(", ")}），请先删除这些环境`);
  }
  const nextHosts = { ...cfg.hosts };
  delete nextHosts[name];
  const file = saveConfig({ ...cfg, hosts: nextHosts }, dir);
  return { file, hosts: nextHosts };
}

/**
 * 写入一个环境定义（新增或覆盖）。支持 v2（host + runtime）和向导/旧调用的扁平输入（自动确保对应 host 存在）。
 * 🔴 先落盘再改内存。
 */
export function setEnvironment(cfg, name, envInput, dir = dataDir()) {
  let nextHosts = { ...(cfg.hosts ?? { local: { type: "local" } }) };
  let candidateInput = { ...(envInput ?? {}) };
  if (!candidateInput.host && typeof candidateInput.hostName === "string" && nextHosts[candidateInput.hostName]) {
    candidateInput.host = candidateInput.hostName;
  }

  // 如果传入的是扁平形状（type="ssh"|"local" + host 是远程地址/未传 host 引用名），自动绑定/创建对应 host
  const isAlreadyHostRef = typeof candidateInput.host === "string" && Boolean(nextHosts[candidateInput.host]);
  if (!isAlreadyHostRef) {
    if (candidateInput.type === "local") {
      candidateInput.host = "local";
    } else if (candidateInput.type === "ssh" || (candidateInput.host && !nextHosts[candidateInput.host])) {
      const remoteAddr = String(candidateInput.host ?? "").trim();
      if (!remoteAddr) throw new Error(`${name}: ssh 环境必须有 host`);
      // 复用已存在的同参数 SSH host，或创建新 host
      const existing = Object.entries(nextHosts).find(([, h]) =>
        h.type === "ssh" &&
        h.host === remoteAddr &&
        (h.user ?? undefined) === (candidateInput.user || undefined) &&
        (h.port ?? undefined) === (candidateInput.port ? Number(candidateInput.port) : undefined) &&
        (h.identityFile ?? undefined) === (candidateInput.identityFile || undefined),
      );
      if (existing) {
        candidateInput.host = existing[0];
      } else {
        const hostName = candidateInput.hostName && ENV_NAME_PATTERN.test(candidateInput.hostName)
          ? candidateInput.hostName
          : (!candidateInput.container && ENV_NAME_PATTERN.test(name) && !nextHosts[name]
              ? name
              : makeUniqueHostName(remoteAddr, nextHosts));
        nextHosts[hostName] = normalizeHostInput({
          type: "ssh",
          host: remoteAddr,
          user: candidateInput.user,
          port: candidateInput.port,
          identityFile: candidateInput.identityFile,
        });
        candidateInput.host = hostName;
      }
    }
  }

  const env = normalizeEnvInput(candidateInput);
  if (env.workspaces === undefined && Array.isArray(cfg.environments?.[name]?.workspaces)) {
    env.workspaces = cfg.environments[name].workspaces;
  }
  const nextEnvs = { ...cfg.environments, [name]: env };
  const file = saveConfig({ ...cfg, hosts: nextHosts, environments: nextEnvs }, dir);
  return { file, env, hosts: nextHosts, environments: nextEnvs };
}

export function removeEnvironment(cfg, name, dir = dataDir()) {
  if (!cfg.environments[name]) throw new Error(`未知环境: ${name}`);
  const nextEnvs = { ...cfg.environments };
  delete nextEnvs[name];
  const file = saveConfig({ ...cfg, environments: nextEnvs }, dir);
  return { file, environments: nextEnvs };
}

export function setDefaultModel(cfg, model, dir = dataDir()) {
  const nextModel = {
    provider: model?.provider ?? null,
    modelId: model?.modelId ?? null,
  };
  const file = saveConfig({ ...cfg, defaultModel: nextModel }, dir);
  return { file, defaultModel: nextModel };
}

/** 原子写：临时文件 + rename，避免半截配置 */
export function saveConfig(cfg, dir = dataDir()) {
  const normalized = { ...cfg, version: 2 };
  validateConfig(normalized);
  const file = paths(dir).config;
  mkdirSync(dirnamePath(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(normalized, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return file;
}

function dirnamePath(p) {
  const i = p.lastIndexOf("/");
  return i <= 0 ? "." : p.slice(0, i);
}

/** 解析某环境所属的 Host 配置与派生信息 */
export function resolveEnvTarget(envName, cfg, dir = dataDir()) {
  const env = cfg.environments?.[envName];
  if (!env) throw new Error(`未知环境: ${envName}`);
  const hostName = env.host;
  const hostCfg = cfg.hosts?.[hostName];
  if (!hostCfg) throw new Error(`环境 ${envName} 引用的主机 "${hostName}" 不存在`);
  const runtime = env.runtime ?? (env.container ? "docker" : "host");
  const mode = `${hostCfg.type}-${runtime}`; // "local-host" | "local-docker" | "ssh-host" | "ssh-docker"
  const derived = deriveEnv(envName, env, dir);
  const target = hostCfg.type === "ssh" ? buildSshTarget(hostName, hostCfg, cfg, dir) : null;
  return { envName, env, hostName, hostCfg, runtime, mode, derived, target };
}

/** 根据 Host 名构建 pi-env SshConnectOptions */
export function sshTargetForHost(hostName, cfg, dir = dataDir()) {
  const hostCfg = cfg.hosts?.[hostName];
  if (!hostCfg) throw new Error(`未知主机: ${hostName}`);
  if (hostCfg.type !== "ssh") throw new Error(`主机 ${hostName} 不是 ssh 类型`);
  const derived = deriveHost(hostName, dir);
  return { hostName, target: buildSshTarget(hostName, hostCfg, cfg, dir), derived, host: hostCfg };
}

/** 兼容封装：允许传 envName 或 hostName */
export function sshTargetFor(name, cfg, dir = dataDir()) {
  if (cfg.hosts?.[name]) return sshTargetForHost(name, cfg, dir);
  const resolved = resolveEnvTarget(name, cfg, dir);
  if (!resolved.target) throw new Error(`环境 ${name} 不是 ssh 类型`);
  return { target: resolved.target, derived: resolved.derived, env: resolved.env, hostName: resolved.hostName };
}

function buildSshTarget(hostName, hostCfg, cfg, dir) {
  const d = deriveHost(hostName, dir);
  const target = {
    host: hostCfg.host,
    knownHostsFile: d.knownHostsFile,
    hostKeyAlias: d.hostKeyAlias,
  };
  if (hostCfg.user) target.user = hostCfg.user;
  if (hostCfg.port) target.port = hostCfg.port;
  if (hostCfg.identityFile) target.identityFile = hostCfg.identityFile;
  else if (existsSync(d.identityFile)) target.identityFile = d.identityFile;
  if (cfg.ssh?.program) target.ssh = cfg.ssh.program;
  if (cfg.ssh?.configFile) target.configFile = cfg.ssh.configFile;
  return target;
}

function stripSshComment(line) {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "\"") inQuotes = !inQuotes;
    else if (ch === "#" && !inQuotes) return line.slice(0, i);
  }
  return line;
}

function splitSshTokens(raw) {
  const tokens = [];
  let cur = "";
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "\"") {
      inQuotes = !inQuotes;
      hasToken = true;
      continue;
    }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken || cur.length > 0) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken || cur.length > 0) tokens.push(cur);
  return tokens;
}

function unquoteSshValue(raw) {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith("\"") && t.endsWith("\"")) {
    return t.slice(1, -1);
  }
  return t;
}

function expandIncludePattern(pattern, parentConfigDir) {
  const expanded = expandTilde(unquoteSshValue(pattern));
  if (!expanded) return [];
  const defaultSshDir = join(homedir(), ".ssh");
  let resolvedPattern = expanded;
  if (!isAbsolute(expanded)) {
    const relToParent = resolve(parentConfigDir, expanded);
    const relDir = dirname(relToParent);
    resolvedPattern = existsSync(relDir) ? relToParent : resolve(defaultSshDir, expanded);
  }
  const dirPart = dirname(resolvedPattern);
  const basePat = basename(resolvedPattern);
  if (!/[*?]/.test(basePat)) {
    return existsSync(resolvedPattern) ? [resolvedPattern] : [];
  }
  if (!existsSync(dirPart)) return [];
  const regexStr = `^${basePat
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".")}$`;
  const re = new RegExp(regexStr);
  try {
    return readdirSync(dirPart)
      .filter((name) => {
        if (!basePat.startsWith(".") && name.startsWith(".")) return false;
        return re.test(name);
      })
      .sort()
      .map((name) => join(dirPart, name));
  } catch {
    return [];
  }
}

function parseSshConfigFile(filePath, byAlias, seen, depth = 0) {
  if (depth > 3) return;
  const abs = resolve(filePath);
  if (seen.has(abs) || !existsSync(abs)) return;
  seen.add(abs);

  let content = "";
  try {
    content = readFileSync(abs, "utf8");
  } catch {
    return;
  }

  let currentAliases = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const clean = stripSshComment(rawLine).trim();
    if (!clean) continue;
    const match = clean.match(/^([^\s=]+)(?:\s*=\s*|\s+)(.*)$/);
    if (!match) continue;
    const keyword = match[1].toLowerCase();
    const rest = match[2].trim();

    if (keyword === "include") {
      for (const pat of splitSshTokens(rest)) {
        for (const incFile of expandIncludePattern(pat, dirname(abs))) {
          parseSshConfigFile(incFile, byAlias, seen, depth + 1);
        }
      }
      continue;
    }

    if (keyword === "match") {
      currentAliases = [];
      continue;
    }

    if (keyword === "host") {
      currentAliases = [];
      for (const token of splitSshTokens(rest)) {
        if (!token || token.startsWith("!") || /[*?]/.test(token)) continue;
        let entry = byAlias.get(token);
        if (!entry) {
          entry = { alias: token };
          byAlias.set(token, entry);
        }
        currentAliases.push(entry);
      }
      continue;
    }

    if (currentAliases.length === 0) continue;
    const val = unquoteSshValue(rest);
    if (!val) continue;

    for (const entry of currentAliases) {
      if (keyword === "hostname" && entry.hostName === undefined) entry.hostName = val;
      else if (keyword === "user" && entry.user === undefined) entry.user = val;
      else if (keyword === "port" && entry.port === undefined) {
        const p = Number(val);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) entry.port = p;
      } else if (keyword === "proxyjump" && entry.proxyJump === undefined) entry.proxyJump = val;
      else if (keyword === "identityfile" && entry.identityFile === undefined) entry.identityFile = val;
    }
  }
}

/**
 * 读取本机 ~/.ssh/config（或 cfg.ssh.configFile）中可用的具名 SSH Host 列表（忽略通配符与排除模式）。
 */
export function listSshConfigHosts(cfg) {
  const file = cfg?.ssh?.configFile
    ? expandTilde(cfg.ssh.configFile)
    : join(homedir(), ".ssh", "config");
  const byAlias = new Map();
  parseSshConfigFile(file, byAlias, new Set(), 0);
  return Array.from(byAlias.values());
}
