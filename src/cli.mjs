#!/usr/bin/env node
/**
 * foreman CLI（v2）
 *
 *   foreman doctor                 全链路体检（Node/CA/版本锁步/已发现扩展/代理/各环境）
 *   foreman init                   生成 v2 起始配置（含 local + 示例 host/container）
 *   foreman login [provider]       交互式登录任意 Pi / 内置 Provider（凭据共享 ~/.pi/agent/auth.json）
 *   foreman logout [provider]      登出指定 Provider
 *   foreman models                 列出全部已登录 Provider 的可用模型
 *   foreman envs                   列出并探测所有环境（支持 4 种环境）
 *   foreman trust <name> [--yes] [--reset]   扫描/接受/重置 host key
 *   foreman deploy <name>          部署 daemon 到环境（支持 local-docker / ssh-host / ssh-docker）
 *   foreman ask <from> <to> "<问题>" [--timeout 秒] [--new]
 *   foreman serve [--port 8788] [--host 127.0.0.1]
 *   foreman mcp [--url http://127.0.0.1:8788]   stdio ↔ HTTP 无状态 MCP 代理（stdout 只输出 JSON-RPC）
 *   foreman conversations          列出已登记会话
 */
if (!process.env.PI_FOREMAN_DEBUG) {
  const origEmitWarning = process.emitWarning;
  process.emitWarning = (warning, ...args) => {
    const type = typeof args[0] === "string" ? args[0] : args[0]?.type ?? warning?.name;
    if (type === "ExperimentalWarning") return;
    return origEmitWarning.call(process, warning, ...args);
  };
}

import { createInterface } from "node:readline/promises";
import { bootstrap, installedPiVersion } from "./bootstrap.mjs";
import { BACKGROUND_CONTEXT as CONTEXT } from "@earendil-works/chord/context";
import { projectEnvStatus, projectExec, projectModel } from "./projection.mjs";

const argv = process.argv.slice(2);
const command = argv[0] ?? "doctor";
const rest = argv.slice(1);
const flag = (name) => rest.includes(`--${name}`);

const ok = (m) => console.log(`  \x1b[32m✅\x1b[0m ${m}`);
const bad = (m) => console.log(`  \x1b[31m❌\x1b[0m ${m}`);
const warn = (m) => console.log(`  \x1b[33m⚠️ \x1b[0m ${m}`);
const info = (m) => console.log(`  ·  ${m}`);
const head = (m) => console.log(`\n\x1b[1m${m}\x1b[0m`);

let failures = 0;
const check = (pass, okMsg, failMsg) => { pass ? ok(okMsg) : (bad(failMsg), failures++); };

const { dataDir, loadConfig, paths: dataPaths, saveConfig, sshTargetFor } = await import("./config.mjs");

// `foreman mcp` 只是 stdio ↔ HTTP 的 JSON-RPC 代理：不读本地配置、不启动 EnvManager / Harness，
// 也绝不向 stdout 打印任何非 JSON-RPC 内容（日志一律走 stderr）。
if (command === "mcp") {
  await cmdMcp(rest);
  process.exit(0);
}

let dir, cfg;
try {
  dir = dataDir();
  cfg = loadConfig(dir);
} catch (e) {
  console.error(`\x1b[31m配置错误\x1b[0m: ${e.message}`);
  process.exit(2);
}

const boot = await bootstrap(cfg.proxy);

if (command === "init") { await cmdInit(); process.exit(0); }

const { EnvManager, describeError } = await import("./envs.mjs");
const envs = new EnvManager(cfg, dir, { onLog: (n, t) => process.env.PI_FOREMAN_DEBUG && console.error(`[${n}] ${t}`) });

try {
  switch (command) {
    case "doctor":        await cmdDoctor(); break;
    case "login":         await cmdLogin(rest[0]); break;
    case "logout":        await cmdLogout(rest[0]); break;
    case "models":        await cmdModels(); break;
    case "envs":          await cmdEnvs(); break;
    case "trust":         await cmdTrust(rest[0]); break;
    case "deploy":        await cmdDeploy(rest[0]); break;
    case "ask":           await cmdAsk(rest); break;
    case "serve":         await cmdServe(rest); break;
    case "mcp":          break; // 已在加载配置前处理
    case "conversations": await cmdConversations(); break;
    default:
      console.log(`未知命令: ${command}\n可用: doctor | init | login | logout | models | envs | trust <name> | deploy <name> | ask | serve | mcp | conversations`);
      process.exit(2);
  }
} finally {
  if (command !== "serve") await envs.closeAll();
}
if (command !== "serve") process.exit(failures > 0 ? 1 : 0);

// ── 命令实现 ────────────────────────────────────────────────────────────────

/**
 * stdio JSON-RPC ↔ 无状态 Streamable HTTP(/api/mcp) 代理。
 * - stdin 每行一条 JSON-RPC；stdout 每行一条 JSON-RPC 响应（SSE 的每个 data 帧、JSON 响应都压成单行）。
 * - notification（无 id）与 202 / 空响应不写 stdout；非 2xx 回标准 JSON-RPC error 帧。
 * - stdin EOF 后等待进行中的请求全部刷新完再返回。
 */
async function cmdMcp(args) {
  let url;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--url") { url = args[++i]; continue; }
    if (a.startsWith("--url=")) { url = a.slice("--url=".length); continue; }
  }
  const baseUrl = String(url || process.env.FOREMAN_URL || "http://127.0.0.1:8788").replace(/\/+$/, "");
  const endpoint = `${baseUrl}/api/mcp`;
  const token = process.env.FOREMAN_TOKEN || "";
  const log = (m) => process.stderr.write(`[foreman mcp] ${m}\n`);

  const writeFrame = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
  const writeError = (id, message) => {
    if (id === undefined) return;
    writeFrame({ jsonrpc: "2.0", id, error: { code: -32000, message: String(message) } });
  };

  const readSseData = async (body, onData) => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const emit = (line) => {
      const s = line.replace(/\r$/, "");
      if (s === "" || s.startsWith(":") || s.startsWith("event:") || s.startsWith("id:") || s.startsWith("retry:")) return;
      if (!s.startsWith("data:")) return;
      const payload = s.slice(5).replace(/^ /, "");
      if (!payload.trim()) return;
      let parsed;
      try { parsed = JSON.parse(payload); } catch { return; }
      onData(parsed);
    };
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        emit(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    }
    if (buf) emit(buf);
  };

  const handleLine = async (raw) => {
    let reqObj;
    try { reqObj = JSON.parse(raw); } catch (e) {
      log(`忽略非法 JSON 行: ${e.message}`);
      return;
    }
    if (!reqObj || typeof reqObj !== "object" || typeof reqObj.method !== "string") {
      log("忽略非 JSON-RPC 请求行");
      return;
    }
    const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
    if (token) headers.Authorization = `Bearer ${token}`;
    let resp;
    try {
      resp = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(reqObj) });
    } catch (e) {
      log(`请求失败: ${e.message}`);
      writeError(reqObj.id, `无法连接 foreman (${endpoint}): ${e.message}`);
      return;
    }
    const ctype = resp.headers.get("content-type") ?? "";
    if (resp.status === 202) { await resp.arrayBuffer().catch(() => {}); return; }
    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      let message = `foreman HTTP ${resp.status}`;
      try { const j = JSON.parse(text); message = j?.error?.message ?? (typeof j?.error === "string" ? j.error : message); }
      catch { if (text) message = `${message}: ${text.slice(0, 300)}`; }
      log(`${reqObj.method} → HTTP ${resp.status}: ${message}`);
      writeError(reqObj.id, message);
      return;
    }
    if (ctype.includes("text/event-stream")) {
      await readSseData(resp.body, (msg) => writeFrame(msg));
      return;
    }
    const text = await resp.text();
    if (!text.trim()) return; // notification 的空响应
    try { writeFrame(JSON.parse(text)); }
    catch (e) { log(`忽略非 JSON 响应: ${e.message}`); writeError(reqObj.id, `foreman 返回非 JSON 响应: ${text.slice(0, 200)}`); }
  };

  log(`proxy stdin → ${endpoint}`);
  const rl = createInterface({ input: process.stdin, terminal: false });
  let queue = Promise.resolve();
  rl.on("line", (line) => {
    const raw = line.trim();
    if (!raw) return;
    queue = queue.then(() => handleLine(raw)).catch((e) => log(`处理请求出错: ${e?.message ?? e}`));
  });
  await new Promise((resolve) => rl.once("close", resolve));
  await queue;
}

async function cmdInit() {
  const file = dataPaths(dir).config;
  const template = {
    version: 2,
    ssh: { program: null, configFile: null },
    proxy: { http: null, https: null, noProxy: "localhost,127.0.0.1,::1" },
    defaultModel: { provider: null, modelId: null },
    providerExtensions: [],
    peer: { allowAgentTool: true, maxDepth: 2 },
    hosts: {
      local: { type: "local" },
    },
    environments: {
      local: { host: "local", runtime: "host", cwd: process.cwd(), description: "本机宿主机" },
    },
  };
  saveConfig(template, dir);
  console.log(`已写入 v2 配置: ${file}`);
  console.log(`\n下一步:`);
  console.log(`  1. foreman login                  # 登录一个模型 Provider（自动识别已安装的第三方 provider 扩展）`);
  console.log(`  2. foreman serve                  # 启动控制台，在页面左侧添加主机 / 发现容器`);
  console.log(`  3. foreman doctor                 # 全链路体检`);
}

async function cmdDoctor() {
  const piVer = installedPiVersion();
  console.log(`\x1b[1mforeman doctor\x1b[0m  (pi ${piVer}, Node ${process.versions.node}, ${process.platform}/${process.arch})`);
  console.log(`数据目录: ${dir}`);

  head("1. 运行时");
  check(boot.node.ok, `Node ${boot.node.current} 满足 ${boot.node.required}`, `Node ${boot.node.current} 不满足 ${boot.node.required}`);
  if (Number(process.versions.node.split(".")[0]) < 24) warn("node:sqlite 在 Node 24.15 前仍是 experimental（会有警告，功能正常）");

  head("2. TLS / CA bundle");
  if (boot.ca.applied) warn(`已启用 CA 兜底: SSL_CERT_FILE=${boot.ca.bundle}`);
  else if (boot.ca.reason === "already-set") info(`使用外部设置: SSL_CERT_FILE=${process.env.SSL_CERT_FILE ?? ""} NODE_EXTRA_CA_CERTS=${process.env.NODE_EXTRA_CA_CERTS ?? ""}`);
  else ok("CA bundle 正常，无需兜底");

  head("3. 版本锁步（无硬编码版本限制）");
  if (boot.versions.ok) ok(`全部 @earendil-works/* 锁步一致 = ${boot.versions.version}`);
  else { bad(`版本不一致: ${boot.versions.found.map((f) => `${f.pkg}@${f.version}`).join(", ")}`); failures++; }
  const nested = await countNestedCopies();
  check(nested === 0, "无嵌套的 chord/pi-durable 副本", `发现 ${nested} 个嵌套副本 → instanceof 会静默失效`);

  head("4. Provider 与模型（内置 + pi-cannbot）");
  const { buildModels, listProvidersWithAuth, refreshAllModels } = await import("./providers.mjs");
  const { models, discoveredExtensions, extensionProviders, errors } = await buildModels(cfg);
  for (const ext of discoveredExtensions) {
    if (ext.registeredProviders > 0) ok(`Provider 扩展 ${ext.label}（注册 ${ext.registeredProviders} 个 provider）`);
    else info(`跳过非 Provider 扩展 ${ext.label}（工具/命令扩展仅在原生 pi CLI 生效）`);
  }
  for (const e of errors) warn(`扩展加载警告: ${e}`);
  await refreshAllModels(models, { allowNetwork: true });
  const providers = await listProvidersWithAuth(models, extensionProviders);
  const loggedIn = providers.filter((p) => p.loggedIn);
  if (loggedIn.length === 0) {
    warn("还没有已登录的 Provider → 运行: foreman login");
  } else {
    for (const p of loggedIn) {
      ok(`${p.name} (${p.id}) · 已登录 (${p.authSource ?? p.authType}) · ${p.modelCount} 个模型${p.baseUrl ? ` · ${p.baseUrl}` : ""}`);
    }
  }

  head("5. 环境连通性");
  const names = envs.names();
  if (names.length === 0) warn("没有配置环境");
  for (const name of names) {
    const envCfg = cfg.environments[name];
    const hostCfg = cfg.hosts[envCfg.host];
    const label = envCfg.container ? `${hostCfg?.host ?? envCfg.host} ▸ ${envCfg.container}` : (hostCfg?.host ?? name);
    console.log(`\n  \x1b[1m${name}\x1b[0m  (${label})`);
    try {
      if (hostCfg?.type === "ssh") {
        const { target } = sshTargetFor(envCfg.host, cfg, dir);
        const trusted = await isTrusted(target);
        if (!trusted) { warn(`host key 未信任 → 运行: foreman trust ${envCfg.host}`); continue; }
        ok("host key 已信任");
      }
      const cwd = envCfg.cwd ?? (hostCfg?.type === "local" ? process.cwd() : "/tmp");
      const st = projectEnvStatus(name, await envs.probe(name, { timeoutMs: 20000, cwd }));
      if (!st.ok) { bad(`连接失败: ${st.error}`); failures++; continue; }
      ok(`已连通 (${st.mode}, 建连 ${st.connectMs}ms${st.opMs !== undefined ? `, 文件 RTT ${st.opMs}ms · ${st.latencyGrade}` : ""})`);
    } catch (e) {
      bad(describeError(e));
      failures++;
    }
  }

  head("6. 宿主机 MCP 工具（内置 + mcp.servers）");
  const { createRegistry } = await import("@earendil-works/pi-durable");
  const { createHostMcpManager } = await import("./mcp-clients.mjs");
  const probeMcp = createHostMcpManager({ cfg, registry: createRegistry() });
  try {
    const mcpRows = await probeMcp.start();
    if (mcpRows.length === 0) info("未启用宿主机 MCP Server（mcp.webAccess=false 且 mcp.servers 为空）");
    for (const m of mcpRows) {
      if (m.ok) ok(`${m.name}${m.bundled ? " (内置 pi-web-access)" : ""} · ${m.transport} · ${m.toolCount} 个工具 (${m.tools.join(", ")})`);
      else warn(`${m.name} (${m.transport}) 连接失败: ${m.error}`);
    }
  } finally {
    await probeMcp.closeAll().catch(() => {});
  }

  head("结果");
  if (failures === 0) console.log(`  \x1b[32m全部通过\x1b[0m`);
  else console.log(`  \x1b[31m${failures} 项失败\x1b[0m`);
}

async function cmdLogin(targetProvider) {
  const { buildModels, listProvidersWithAuth, refreshAllModels } = await import("./providers.mjs");
  const { models, extensionProviders, discoveredExtensions } = await buildModels(cfg);
  if (discoveredExtensions.length) {
    info(`已自动加载扩展: ${discoveredExtensions.map((d) => d.label).join(", ")}`);
  }
  const all = (await listProvidersWithAuth(models, extensionProviders)).filter((p) => p.canLogin);
  const rl = createInterface({ input: process.stdin, output: process.stdout });

  try {
    let chosenId = targetProvider;
    if (!chosenId) {
      console.log(`\n\x1b[1m可登录的 Provider：\x1b[0m`);
      all.forEach((p, idx) => {
        const mark = p.loggedIn ? "\x1b[32m(已登录)\x1b[0m" : "";
        const ext = p.extension ? ` \x1b[36m[${p.extension}]\x1b[0m` : "";
        console.log(`  ${String(idx + 1).padStart(2)}. ${p.id.padEnd(20)} ${p.name}${ext} ${mark}`);
      });
      const ans = (await rl.question("\n输入序号或 provider id: ")).trim();
      const num = Number(ans);
      chosenId = Number.isInteger(num) && num >= 1 && num <= all.length ? all[num - 1].id : ans;
    }

    const provider = models.getProvider(chosenId);
    if (!provider) {
      bad(`未知 provider: ${chosenId}`);
      failures++;
      return;
    }
    const authType = provider.auth?.oauth ? "oauth" : provider.auth?.apiKey?.login ? "api_key" : null;
    if (!authType) {
      bad(`${chosenId} 不支持交互式登录`);
      failures++;
      return;
    }

    const ac = new AbortController();
    await models.login(chosenId, authType, {
      signal: ac.signal,
      prompt: async (p) => {
        if (p.type === "select" && Array.isArray(p.options)) {
          console.log(`\n${p.message}`);
          p.options.forEach((o, i) => console.log(`  ${i + 1}. ${o.label}${o.description ? ` - ${o.description}` : ""}`));
          const raw = (await rl.question("选择序号: ")).trim();
          const idx = Number(raw) - 1;
          return p.options[idx]?.id ?? raw;
        }
        const hint = p.placeholder ? ` (${p.placeholder})` : "";
        return (await rl.question(`${p.message}${hint}: `)).trim();
      },
      notify: (ev) => {
        if (ev.type === "auth_url") console.log(`\n请打开链接完成授权:\n  ${ev.url}\n${ev.instructions ?? ""}`);
        else if (ev.type === "device_code") console.log(`\n打开 ${ev.verificationUri} 并输入验证码: \x1b[1m${ev.userCode}\x1b[0m`);
        else if (ev.type === "info" || ev.type === "progress") info(ev.message);
      },
    }, { agentName: "pi-foreman" });

    await refreshAllModels(models, { allowNetwork: true, providers: [chosenId] });
    const count = models.getModels(chosenId).length;
    ok(`登录成功！凭据已写入 ~/.pi/agent/auth.json（${chosenId} 当前 ${count} 个模型可用）`);
  } finally {
    rl.close();
  }
}

async function cmdLogout(targetProvider) {
  const { buildModels, listProvidersWithAuth } = await import("./providers.mjs");
  const { models, extensionProviders } = await buildModels(cfg);
  const logged = (await listProvidersWithAuth(models, extensionProviders)).filter((p) => p.loggedIn);
  let id = targetProvider;
  if (!id) {
    if (logged.length === 0) { info("当前没有任何已登录的 Provider"); return; }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      logged.forEach((p, i) => console.log(`  ${i + 1}. ${p.id} (${p.name})`));
      const ans = (await rl.question("选择要登出的序号或 id: ")).trim();
      const idx = Number(ans) - 1;
      id = logged[idx]?.id ?? ans;
    } finally { rl.close(); }
  }
  await models.logout(id);
  ok(`已登出 ${id}`);
}

async function cmdModels() {
  const { buildModels, listAvailableModels, listProvidersWithAuth, refreshAllModels } = await import("./providers.mjs");
  const { models, extensionProviders } = await buildModels(cfg);
  const r = await refreshAllModels(models, { allowNetwork: !flag("offline") });
  if (r.errors.length) warn(`刷新有错误: ${r.errors.join("; ")}`);

  const providers = await listProvidersWithAuth(models, extensionProviders);
  const avail = await listAvailableModels(models);
  if (!avail.length) {
    console.log("  (当前没有可用模型 —— 运行 `foreman login` 登录一个 Provider)");
    return;
  }

  console.log(`\n\x1b[1m可用模型\x1b[0m  共 ${avail.length} 个（默认: ${cfg.defaultModel?.provider ?? "-"}/${cfg.defaultModel?.modelId ?? "-"}）\n`);
  const byProvider = new Map();
  for (const { model, supportedThinkingLevels } of avail) {
    const view = projectModel(model, supportedThinkingLevels);
    const list = byProvider.get(view.provider) ?? [];
    list.push(view);
    byProvider.set(view.provider, list);
  }
  for (const [pid, list] of byProvider) {
    const pMeta = providers.find((x) => x.id === pid);
    console.log(`  \x1b[1m${pid}\x1b[0m (${pMeta?.name ?? pid}${pMeta?.extension ? ` · 扩展: ${pMeta.extension}` : ""})`);
    for (const m of list) {
      const cur = m.provider === cfg.defaultModel?.provider && m.id === cfg.defaultModel?.modelId ? " \x1b[32m← 默认\x1b[0m" : "";
      const flags = [m.vision ? "vision" : null, m.reasoning ? "reasoning" : null].filter(Boolean).join("+");
      console.log(`    ${m.id.padEnd(26)} ${(m.name ?? "").padEnd(22)} ctx=${String(m.contextWindow).padEnd(8)} ${flags}${cur}`);
    }
    console.log("");
  }
}

async function cmdEnvs() {
  const names = envs.names();
  if (names.length === 0) { console.log("没有配置环境。运行 foreman init"); return; }
  console.log(`\x1b[1m环境列表\x1b[0m\n`);
  for (const name of names) {
    const envCfg = cfg.environments[name];
    const hostCfg = cfg.hosts[envCfg.host];
    const st = projectEnvStatus(name, await envs.probe(name, { timeoutMs: 20000, cwd: envCfg.cwd }));
    const mark = st.ok ? "\x1b[32m●\x1b[0m" : "\x1b[31m○\x1b[0m";
    const target = envCfg.container ? `${hostCfg?.host ?? envCfg.host} ▸ ${envCfg.container}` : (hostCfg?.host ?? envCfg.host);
    const detail = st.ok
      ? `${st.mode}  ${st.os}/${st.arch}  连接 ${st.connectMs}ms${st.opMs !== undefined ? `  文件 ${st.opMs}ms (${st.latencyGrade})` : ""}`
      : st.error;
    console.log(`  ${mark} \x1b[1m${name.padEnd(20)}\x1b[0m ${target.padEnd(34)} ${detail}`);
  }
}

async function cmdTrust(name) {
  if (!name) { console.error("用法: foreman trust <host|env> [--yes] [--reset]"); process.exit(2); }
  const { target } = sshTargetFor(name, cfg, dir);
  if (flag("reset")) {
    await envs.forgetTrust(name);
    info(`已移除 ${target.hostKeyAlias} 的旧 host key`);
  }
  console.log(`扫描 ${target.host} 的 host key ...\n`);
  let scanned;
  try {
    scanned = await envs.scanTrust(name);
  } catch (e) {
    if (e?.constructor?.name === "HostKeyChangedError") {
      console.error(`\x1b[31m⚠️  HOST KEY 已变更\x1b[0m —— 请确认后运行: foreman trust ${name} --reset --yes`);
      process.exit(1);
    }
    throw e;
  }
  console.log(`指纹:`);
  for (const f of scanned.fingerprints) console.log(`  ${f}`);
  console.log(`\n原始行:\n${scanned.lines.map((l) => `  ${l}`).join("\n")}`);

  if (!flag("yes")) {
    console.log(`\n核对无误后运行: foreman trust ${name} --yes`);
    return;
  }
  await envs.acceptTrust(name, scanned.lines);
  ok(`已写入 ${dataPaths(dir).knownHosts}`);
}

async function cmdDeploy(name) {
  if (!name) { console.error("用法: foreman deploy <name>"); process.exit(2); }
  const t0 = Date.now();
  const r = await envs.deploy(name);
  ok(`${r.mode} 部署完成 (${Date.now() - t0}ms)`);
  info(`路径:   ${r.path}`);
  info(`平台:   ${r.platform.platform}/${r.platform.arch}`);
  info(`SHA256: ${r.sha256}`);
}

async function cmdAsk(args) {
  const positional = [];
  let timeoutSec = 600;
  let forceNew = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--timeout") { timeoutSec = Number(args[++i]); continue; }
    if (a.startsWith("--timeout=")) { timeoutSec = Number(a.slice("--timeout=".length)); continue; }
    if (a === "--new") { forceNew = true; continue; }
    positional.push(a);
  }
  const [fromEnv, toEnv, question] = positional;
  if (!fromEnv || !toEnv || !question) {
    console.error('用法: foreman ask <fromEnv> <toEnv> "<问题>" [--timeout <秒>] [--new]');
    process.exit(2);
  }

  const { openFleet, createEnvConversation } = await import("./harness.mjs");
  const { buildModels, refreshAllModels, resolveDefaultModel } = await import("./providers.mjs");
  const { askPeer } = await import("./tasks/ask-peer.mjs");

  const { models } = await buildModels(cfg);
  await refreshAllModels(models, { allowNetwork: true });
  const { harness, index, hostMcp } = await openFleet({ cfg, dir, envs, models });

  try {
    const model = await resolveDefaultModel(models, cfg);
    const convOf = async (name, excludeId) => {
      if (!forceNew) {
        const existing = index.forEnv(name).filter((c) => c.conversationId !== excludeId);
        if (existing.length) {
          const newest = existing.reduce((a, b) => ((b.createdAt ?? 0) > (a.createdAt ?? 0) ? b : a));
          const c = await harness.conversation(newest.conversationId, CONTEXT);
          if (c) return c;
        }
      }
      return createEnvConversation(harness, index, {
        env: name, cwd: cfg.environments[name].cwd, model, title: `ask-${name}`,
        readOnly: Boolean(cfg.environments[name].readOnly),
      });
    };
    const convFrom = await convOf(fromEnv);
    const convTo = await convOf(toEnv, fromEnv === toEnv ? Number(convFrom.id) : undefined);
    console.log(`\x1b[1m${fromEnv}\x1b[0m(#${convFrom.id}) ──问──> \x1b[1m${toEnv}\x1b[0m(#${convTo.id})`);

    const res = await askPeer({ harness, index, cfg, models, ctx: CONTEXT }, {
      fromEnv, toEnv, fromConversationId: Number(convFrom.id), toConversationId: Number(convTo.id),
      question, timeoutMs: timeoutSec * 1000,
    });

    if (!res.ok) { console.error(`\n\x1b[31m❌ ${res.error}\x1b[0m`); failures++; return; }
    console.log(`\n\x1b[32m✅ ${toEnv} 的回答\x1b[0m (${res.elapsedMs}ms)`);
    console.log(res.answer);
  } finally {
    await hostMcp?.closeAll().catch(() => {});
    await harness.close(CONTEXT);
  }
}

async function cmdServe(args) {
  let port = 8788;
  let host = "127.0.0.1";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port") port = Number(args[++i]);
    else if (args[i] === "--host") host = args[++i];
    else if (args[i].startsWith("--port=")) port = Number(args[i].slice(7));
    else if (args[i].startsWith("--host=")) host = args[i].slice(7);
  }

  const { openFleet, createEnvConversation } = await import("./harness.mjs");
  const { buildModels, refreshAllModels } = await import("./providers.mjs");
  const { startServer } = await import("./server.mjs");
  const { fileURLToPath } = await import("node:url");
  const { existsSync } = await import("node:fs");
  const { join, dirname } = await import("node:path");

  const { models, discoveredExtensions, extensionProviders, errors } = await buildModels(cfg);
  for (const e of errors) warn(e);
  const refreshed = await refreshAllModels(models, { allowNetwork: true });
  if (refreshed.errors.length) warn(`模型目录刷新有错误: ${refreshed.errors.join("; ")}`);

  let svcRef = null;
  const { harness, index, hostMcp } = await openFleet({
    cfg, dir, envs, models,
  });
  const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "web", "dist");

  const svc = await startServer({
    cfg, dir, envs, harness, index, models, extensionProviders, hostMcp,
    createConversationFn: (_deps, opts) => createEnvConversation(harness, index, opts),
    webRoot: existsSync(webRoot) ? webRoot : undefined,
    host, port,
  });
  svcRef = svc;

  const providerExts = discoveredExtensions.filter((d) => d.registeredProviders > 0);
  const skippedExts = discoveredExtensions.filter((d) => d.registeredProviders === 0);
  const mcpRows = hostMcp?.status() ?? [];

  console.log(`\n\x1b[1mpi-foreman v2 服务已启动\x1b[0m`);
  console.log(`  地址:       ${svc.origin}`);
  console.log(`  数据目录:   ${dir}`);
  console.log(`  Provider:   ${providerExts.length ? providerExts.map((d) => `${d.label} (${d.registeredProviders})`).join(", ") : "仅内置"}`);
  console.log(`  环境:       ${Object.keys(cfg.environments ?? {}).join(", ") || "(无)"}`);
  if (mcpRows.length > 0) {
    console.log(`  宿主机 MCP: ${mcpRows.map((m) => (m.ok ? `${m.name} (${m.toolCount})` : `${m.name} (失败)`)).join(", ")}`);
  }
  if (skippedExts.length > 0) {
    console.log(`  跳过扩展:   ${skippedExts.map((d) => d.label).join(", ")}（非 Provider 扩展，仅在原生 pi CLI 生效）`);
  }
  if (!svc.origin.startsWith("http://127.0.0.1") && !svc.origin.startsWith("http://localhost")) {
    console.log(`  \x1b[33m⚠️  绑定在 ${host}，请确认这是可信网络。\x1b[0m`);
  }
  console.log(`  按 Ctrl-C 退出\n`);

  let closing = false;
  const shutdown = async (signal) => {
    if (closing) return;
    closing = true;
    console.log(`\n收到 ${signal}，正在关闭 …`);
    try { await svc.close(); } catch (e) { console.error(`  关闭服务失败: ${e.message}`); }
    try { await harness.close(CONTEXT); } catch (e) { console.error(`  关闭 Harness 失败: ${e.message}`); }
    try { await hostMcp?.closeAll(); } catch (e) { console.error(`  关闭宿主机 MCP 失败: ${e.message}`); }
    try { await envs.closeAll(); } catch (e) { console.error(`  关闭连接失败: ${e.message}`); }
    console.log("  ✅ 已关闭");
    process.exit(0);
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

async function cmdConversations() {
  const { openFleet } = await import("./harness.mjs");
  const { buildModels } = await import("./providers.mjs");
  const { models } = await buildModels(cfg, { fauxOnly: true });
  const { harness, index } = await openFleet({ cfg, dir, envs, models });
  try {
    const all = index.all().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    if (!all.length) { console.log("  (还没有会话)"); return; }
    console.log(`\n\x1b[1m会话\x1b[0m  共 ${all.length} 个\n`);
    for (const c of all.slice(0, Number(process.env.FOREMAN_LIST_LIMIT ?? 30))) {
      const when = c.createdAt ? new Date(c.createdAt).toISOString().slice(0, 16).replace("T", " ") : "-";
      console.log(`  #${String(c.conversationId).padEnd(5)} ${String(c.env).padEnd(12)} ${when}  ${c.title ?? ""}`);
    }
    console.log("");
  } finally {
    await hostMcp?.closeAll().catch(() => {});
    await harness.close(CONTEXT);
  }
}

async function isTrusted(target) {
  const { existsSync, readFileSync } = await import("node:fs");
  if (!existsSync(target.knownHostsFile)) return false;
  const content = readFileSync(target.knownHostsFile, "utf8");
  return content.split("\n").some((l) => l.startsWith(`${target.hostKeyAlias} `) || l.startsWith(`${target.hostKeyAlias},`));
}

async function countNestedCopies() {
  const { readdirSync, existsSync } = await import("node:fs");
  const { join } = await import("node:path");
  let count = 0;
  const walk = (base, depth) => {
    if (depth > 4 || !existsSync(base)) return;
    let entries;
    try { entries = readdirSync(base, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const p = join(base, e.name);
      if (e.name === "node_modules" && base !== join(process.cwd(), "node_modules")) {
        for (const dup of ["chord", "pi-durable"]) {
          if (existsSync(join(p, "@earendil-works", dup))) count++;
        }
      }
      if (e.name === "node_modules" || base.endsWith("node_modules")) walk(p, depth + 1);
    }
  };
  walk(join(process.cwd(), "node_modules"), 0);
  return count;
}
