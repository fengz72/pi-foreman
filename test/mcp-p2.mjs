#!/usr/bin/env node
/**
 * test/mcp-p2.mjs
 * P2 回归（零外网依赖）：角色预设 + 并行子会话派发（spawn / collect_spawn）+ MCP Resources / App Card。
 *   1. 角色配置与预设解析（normalizeWorkspaceInput / validateConfig / resolveRoleModel）
 *   2. foreman_run 的 role（scout / worker / reviewer）、目录默认角色、cfg.roles 覆盖与物理只读锁
 *   3. 一轮内并行 spawn ×2（scout + worker/worktree）+ collect_spawn：并发、隔离 worktree、配额与深度护栏、清理
 *   4. MCP 工具 _meta.ui.resourceUri、ui://foreman/conversation-card（无 innerHTML）、foreman://conversation/{id}/live
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const dir = mkdtempSync(join(tmpdir(), "pi-foreman-p2-"));
const repo = join(dir, "repo");
const plain = join(dir, "plain");
const reviewWs = join(dir, "review-ws");
mkdirSync(plain, { recursive: true });
mkdirSync(reviewWs, { recursive: true });

process.env.PI_FOREMAN_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "pi-agent");

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const { loadConfig, normalizeWorkspaceInput, saveConfig, validateConfig } = await import("../src/config.mjs");
const { buildModels } = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, createEnvConversation, openFleet } = await import("../src/harness.mjs");
const { startServer } = await import("../src/server.mjs");
const { AsksDoc } = await import("../src/docs.mjs");
const { DEFAULT_ROLE_PRESETS, VALID_ROLES, getRolePreset, listRolePresets, resolveRoleModel } = await import("../src/roles.mjs");
const { READ_ONLY_REMOVED_TOOLS } = await import("../src/tasks/mode-tools.mjs");
const { fauxAssistantMessage, fauxToolCall, fauxProvider } = await import("@earendil-works/pi-ai/providers/faux");

const TOKEN = "p2-token-789";
let failures = 0;
async function section(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
  } catch (e) {
    failures++;
    console.error(`❌ ${name}\n${e?.stack ?? e}`);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 0. 纯函数：角色配置与预设 ───────────────────────────────────────────────
const fakeModels = {
  providers: new Set(),
  getProvider: (id) => (fakeModels.providers.has(id) ? { id } : undefined),
};
await section("0. 角色：VALID_ROLES / 预设合并 / 配置校验 / resolveRoleModel 回退", async () => {
  assert.deepEqual([...VALID_ROLES], ["scout", "worker", "reviewer"]);
  assert.equal(Object.keys(DEFAULT_ROLE_PRESETS).sort().join(","), "reviewer,scout,worker");
  assert.equal(DEFAULT_ROLE_PRESETS.scout.readOnly, true);
  assert.equal(DEFAULT_ROLE_PRESETS.worker.readOnly, false);
  assert.equal(DEFAULT_ROLE_PRESETS.reviewer.model.modelId, "qwen3.8-max");
  assert.equal(getRolePreset({}, "boss"), null);
  assert.equal(getRolePreset({}, undefined), null);

  // 覆盖：只接受类型正确的字段，其余保留默认值；返回干净副本
  const cfg = {
    roles: {
      scout: { model: { provider: "faux", modelId: "faux-scout" }, thinkingLevel: "high", readOnly: false, instructions: "SCOUT_OVERRIDE" },
      worker: { readOnly: "yes", instructions: 42 },
    },
  };
  const scout = getRolePreset(cfg, "scout");
  assert.deepEqual(scout.model, { provider: "faux", modelId: "faux-scout" });
  assert.equal(scout.thinkingLevel, "high");
  assert.equal(scout.readOnly, false);
  assert.equal(scout.instructions, "SCOUT_OVERRIDE");
  const worker = getRolePreset(cfg, "worker");
  assert.equal(worker.readOnly, DEFAULT_ROLE_PRESETS.worker.readOnly, "非法类型的覆盖字段被忽略");
  assert.equal(worker.instructions, DEFAULT_ROLE_PRESETS.worker.instructions);
  assert.equal(DEFAULT_ROLE_PRESETS.scout.model.provider, "cannbot", "默认预设不可被篡改");
  const all = listRolePresets(cfg);
  assert.deepEqual(Object.keys(all).sort(), ["reviewer", "scout", "worker"]);
  assert.equal(all.reviewer.label, DEFAULT_ROLE_PRESETS.reviewer.label);

  // workspace role：归一化 + 校验
  assert.equal(normalizeWorkspaceInput({ cwd: "/x", role: " scout " }).role, "scout");
  assert.equal(normalizeWorkspaceInput({ cwd: "/x", role: "" }).role, undefined);
  assert.equal(normalizeWorkspaceInput({ cwd: "/x", role: null }).role, undefined);
  assert.throws(() => normalizeWorkspaceInput({ cwd: "/x", role: "boss" }), /workspace role 必须是 scout \/ worker \/ reviewer/);

  const base = {
    version: 2, hosts: { local: { type: "local" } },
    environments: { a: { host: "local", runtime: "host", workspaces: [{ cwd: "/x", role: "reviewer" }] } },
    roles: { reviewer: { model: { provider: "p", modelId: "m" }, thinkingLevel: "high", readOnly: true, instructions: "x" } },
    peer: { maxSpawnDepth: 0, maxSpawnsPerConv: 1 },
  };
  assert.ok(validateConfig(structuredClone(base)), "合法 role / roles / peer 配置应通过");
  const invalid = [
    [{ ...base, environments: { a: { host: "local", workspaces: [{ cwd: "/x", role: "boss" }] } } }, /workspace role/],
    [{ ...base, roles: [] }, /roles 必须是对象/],
    [{ ...base, roles: { boss: {} } }, /roles\.boss/],
    [{ ...base, roles: { reviewer: "x" } }, /roles\.reviewer 必须是对象/],
    [{ ...base, roles: { reviewer: { model: { provider: "p" } } } }, /roles\.reviewer\.model/],
    [{ ...base, roles: { reviewer: { thinkingLevel: 3 } } }, /thinkingLevel/],
    [{ ...base, roles: { reviewer: { readOnly: "true" } } }, /readOnly/],
    [{ ...base, roles: { reviewer: { instructions: 1 } } }, /instructions/],
    [{ ...base, peer: { maxSpawnDepth: -1 } }, /maxSpawnDepth/],
    [{ ...base, peer: { maxSpawnDepth: 1.5 } }, /maxSpawnDepth/],
    [{ ...base, peer: { maxSpawnsPerConv: 0 } }, /maxSpawnsPerConv/],
  ];
  for (const [bad, re] of invalid) {
    assert.throws(() => validateConfig(structuredClone(bad)), re, JSON.stringify(bad.roles ?? bad.peer ?? bad.environments));
  }
  assert.ok(validateConfig(structuredClone({ ...base, peer: { maxSpawnDepth: 0, maxSpawnsPerConv: 1 } })), "maxSpawnDepth 允许 0（完全禁止派发）");

  // resolveRoleModel：provider 已注册 → 预设模型；未注册（如只有 faux）→ null 交给默认模型
  fakeModels.providers.add("faux");
  assert.equal(resolveRoleModel(cfg, "scout", fakeModels).modelId, "faux-scout");
  assert.deepEqual(resolveRoleModel({}, "worker", fakeModels), null, "cannbot 未注册时回退为默认模型");
  fakeModels.providers.add("cannbot");
  assert.deepEqual(resolveRoleModel({}, "worker", fakeModels), { provider: "cannbot", modelId: "glm-5.4" });
  assert.equal(resolveRoleModel({}, "boss", fakeModels), null);
  assert.equal(resolveRoleModel({}, "scout", undefined).provider, "cannbot", "未提供 models 时无法校验，按预设返回");

  // 只读锁仍然基于真实 ToolRegistration 对象
  assert.deepEqual(READ_ONLY_REMOVED_TOOLS.map((t) => t.name).sort(), ["edit", "write"]);
  assert.equal(typeof READ_ONLY_REMOVED_TOOLS[0].execute, "function");
});

// ── 测试仓库 ────────────────────────────────────────────────────────────────
function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
function initRepo(cwd, file, content, message) {
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q");
  git(cwd, "config", "user.email", "p2@example.com");
  git(cwd, "config", "user.name", "p2");
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
}
initRepo(repo, "base.txt", "p2 base\n", "p2 base commit");

const cfg = {
  version: 2,
  ssh: { program: null, configFile: null },
  proxy: { http: null, https: null, noProxy: null },
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providerExtensions: [],
  roles: {},
  peer: { allowAgentTool: true, maxDepth: 2, maxSpawnDepth: 1, maxSpawnsPerConv: 2 },
  harness: { settings: null },
  hosts: { local: { type: "local" } },
  environments: {
    env_a: { host: "local", runtime: "host", cwd: repo },
    env_ws: {
      host: "local", runtime: "host", cwd: plain,
      workspaces: [{ cwd: plain }, { cwd: reviewWs, name: "review", role: "reviewer" }],
    },
  },
};
saveConfig(cfg, dir);
const loadedCfg = loadConfig(dir);
assert.deepEqual(loadedCfg.roles, {}, "loadConfig 应带出 roles: {}");
assert.equal(loadedCfg.peer.maxSpawnDepth, 1);
assert.equal(loadedCfg.peer.maxSpawnsPerConv, 2);

const { models } = await buildModels(loadedCfg, { fauxOnly: true });
// 再注册一个带第二个模型 id 的 faux provider，用来区分「角色预设模型」与「全局默认模型」
const faux = fauxProvider({
  models: [
    { id: "faux-1", input: ["text", "image"], contextWindow: 128000, maxTokens: 16384 },
    { id: "faux-scout", input: ["text", "image"], contextWindow: 128000, maxTokens: 16384 },
  ],
});
models.setProvider(faux.provider);
assert.equal(resolveRoleModel(loadedCfg, "scout", models), null, "cannbot 未注册：角色模型回退");

// ── faux 模型：父会话按最后一条用户消息路由，子会话按任务文本路由；记录每次请求的工具集 / 系统提示 / 模型 ──
const textOf = (m) => {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
  return "";
};
function effectiveTools(messages) {
  const tools = new Map();
  for (const m of messages) {
    if (m?.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) tools.set(t.name, t);
    for (const r of m.toolsRemoved ?? []) tools.delete(r.name);
  }
  return [...tools.keys()].sort();
}
const requests = new Map(); // convId → [{ tools, system, model }]
const factoryErrors = [];
const record = (context, model) => {
  const messages = context.messages ?? [];
  const system = messages.filter((m) => m.role === "system").map((m) => `${textOf(m)}\n${Object.values(m.sections ?? {}).join("\n")}`).join("\n");
  const id = /session is #(\d+)/.exec(system)?.[1];
  const entry = { tools: effectiveTools(messages), system, model: model?.id ?? null };
  if (id) requests.set(Number(id), [...(requests.get(Number(id)) ?? []), entry]);
  return entry;
};
const parseJson = (t) => {
  try {
    const v = JSON.parse(t);
    return v && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
};
const spawnIds = (messages) => turnToolResults(messages).map(parseJson)
  .filter((v) => v && v.status === "running" && v.conversationId !== undefined)
  .map((v) => Number(v.conversationId));
/** 本轮（最后一条用户消息之后）的工具结果：上一轮的 collect / spawn 结果不能再参与路由 */
const turnToolResults = (messages) => {
  const at = messages.map((m) => m.role).lastIndexOf("user");
  return messages.slice(at + 1).filter((m) => m.role === "toolResult").map(textOf);
};
const collectResult = (messages) => turnToolResults(messages).map(parseJson)
  .find((v) => v && Array.isArray(v.results)) ?? null;
const summarize = (r) => `COLLECTED ${r.results.map((x) => (
  `${x.conversationId}:${x.status}${x.answer ? `(${x.answer.slice(0, 140)})` : ""}${x.liveSummary ? `(${x.liveSummary})` : ""}`
  + `${x.error || x.errorReason ? `<${x.error ?? x.errorReason}>` : ""}`
)).join(" | ")}`;

// 并发闸门：fan-out 的两个子会话都到达模型请求后才放行；任何一个需要等另一个跑完才能开始就会超时
let fanoutArrivals = 0;
let releaseFanout = () => {};
const fanoutGate = new Promise((r) => { releaseFanout = r; });
let fanoutTimedOut = false;
// 慢子会话：由测试决定何时放行，用来验证 collect_spawn 超时返回 running
let releaseSlow = () => {};
const slowGate = new Promise((r) => { releaseSlow = r; });
let foreignTarget = null;

const factory = async (context, _options, _state, model) => {
  faux.appendResponses([factory]);
  const req = record(context, model);
  const messages = context.messages ?? [];
  const msgs = messages.filter((m) => m.role !== "system");
  const last = msgs.at(-1);
  const lastText = textOf(last);
  const lastUser = textOf(msgs.filter((m) => m.role === "user").at(-1));
  const has = (name) => req.tools.includes(name);
  const locked = !has("write") && !has("edit");
  const check = (cond, msg) => { if (!cond) { factoryErrors.push(msg); return `FACTORY_ERROR: ${msg}`; } return null; };
  try {
    // ── 子会话：首条用户消息 ──
    if (last?.role === "user" && lastText.startsWith("SCOUT_CHILD")) {
      assert.equal(locked, true, `scout 子会话必须移除 write/edit: ${req.tools}`);
      assert.ok(req.system.includes("Role=scout (read-only)"), "scout 子会话应注入角色指令");
      fanoutArrivals += 1;
      if (fanoutArrivals >= 2) releaseFanout();
      fanoutTimedOut = await Promise.race([fanoutGate.then(() => false), sleep(5000).then(() => true)]);
      return fauxAssistantMessage("SCOUT_OK explored src/a.ts and src/b.ts");
    }
    if (last?.role === "user" && lastText.startsWith("WORKER_CHILD")) {
      assert.equal(locked, false, `worker 子会话必须保留 write/edit: ${req.tools}`);
      assert.ok(req.system.includes("Role=worker"), "worker 子会话应注入角色指令");
      fanoutArrivals += 1;
      if (fanoutArrivals >= 2) releaseFanout();
      fanoutTimedOut = await Promise.race([fanoutGate.then(() => false), sleep(5000).then(() => true)]);
      return fauxAssistantMessage([fauxToolCall("bash", { command: "pwd" })], { stopReason: "toolUse" });
    }
    if (last?.role === "toolResult" && lastUser.startsWith("WORKER_CHILD")) {
      return fauxAssistantMessage(`WORKER_PWD isError=${last.isError === true}: ${lastText.slice(0, 200)}`);
    }
    if (last?.role === "user" && lastText.startsWith("CHILD_SPAWN_AGAIN")) {
      assert.ok(has("spawn") && has("collect_spawn"), "子会话也应看到 spawn / collect_spawn 工具（由深度护栏拒绝）");
      return fauxAssistantMessage([fauxToolCall("spawn", { task: "grandchild task" })], { stopReason: "toolUse" });
    }
    if (last?.role === "user" && lastText.startsWith("SLOW_CHILD")) {
      await slowGate;
      return fauxAssistantMessage("SLOW_OK finished after release");
    }

    // ── 父会话 ──
    if (last?.role === "user" && lastText.startsWith("FANOUT")) {
      assert.ok(has("spawn") && has("collect_spawn"), "父会话必须拿到 spawn / collect_spawn 工具");
      assert.ok(req.system.includes("prefer `spawn` + `collect_spawn`"), "foreman-topology 应提示 spawn + collect_spawn");
      return fauxAssistantMessage([
        fauxToolCall("spawn", { task: "SCOUT_CHILD explore the repo", role: "scout" }),
        fauxToolCall("spawn", { task: "WORKER_CHILD implement the feature", role: "worker", worktree: true }),
      ], { stopReason: "toolUse" });
    }
    if (last?.role === "user" && (lastText.startsWith("SPAWN_DEPTH") || lastText.startsWith("SPAWN_ONCE"))) {
      return fauxAssistantMessage([fauxToolCall("spawn", { task: lastText.startsWith("SPAWN_DEPTH") ? "CHILD_SPAWN_AGAIN go deeper" : "plain child task" })], { stopReason: "toolUse" });
    }
    if (last?.role === "user" && lastText.startsWith("SLOW")) {
      return fauxAssistantMessage([fauxToolCall("spawn", { task: "SLOW_CHILD wait for release", title: "slow child" })], { stopReason: "toolUse" });
    }
    if (last?.role === "user" && lastText.startsWith("COLLECT_FOREIGN")) {
      return fauxAssistantMessage([fauxToolCall("collect_spawn", { conversationIds: [foreignTarget] })], { stopReason: "toolUse" });
    }
    if (last?.role === "user" && lastText.startsWith("RECOLLECT")) {
      // 新一轮里没有本轮回执：从整段上下文里找回此前 spawn 返回的 conversationId
      const ids = messages.filter((m) => m.role === "toolResult").map(textOf).map(parseJson)
        .filter((v) => v && v.status === "running" && v.conversationId !== undefined).map((v) => Number(v.conversationId));
      assert.ok(ids.length > 0, "RECOLLECT 需要此前的 spawn 回执");
      return fauxAssistantMessage([fauxToolCall("collect_spawn", { conversationIds: ids })], { stopReason: "toolUse" });
    }
    if (last?.role === "toolResult") {
      const collected = collectResult(messages);
      if (collected) {
        if (lastText.includes("conversationIds")) assert.fail("collect_spawn 的入参不应被当成工具结果");
        return fauxAssistantMessage(summarize(collected));
      }
      const ids = spawnIds(messages);
      if (ids.length > 0 && /^(FANOUT|SPAWN_DEPTH|SLOW)/.test(lastUser)) {
        return fauxAssistantMessage([
          fauxToolCall("collect_spawn", { conversationIds: ids, ...(lastUser.startsWith("SLOW") ? { timeoutSec: 1 } : {}) }),
        ], { stopReason: "toolUse" });
      }
      return fauxAssistantMessage(`TOOL_RESULT_SEEN isError=${last.isError === true}: ${lastText.slice(0, 240)}`);
    }
    return fauxAssistantMessage(`[echo] ${lastText.slice(0, 80)}`);
  } catch (e) {
    factoryErrors.push(e?.message ?? String(e));
    return fauxAssistantMessage(`FACTORY_ERROR: ${e?.message ?? e}`);
  }
};
faux.setResponses([factory]);

const envs = new EnvManager(loadedCfg, dir);
const fleet = await openFleet({ cfg: loadedCfg, dir, envs, models });
const { harness, index } = fleet;
const svc = await startServer({
  cfg: loadedCfg, dir, envs, harness, index, models,
  createConversationFn: (_deps, opts) => createEnvConversation(harness, index, opts),
  authToken: TOKEN,
  host: "127.0.0.1",
  port: 0,
});
const origin = svc.origin;

const client = new Client({ name: "p2-test", version: "0.0.1" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`)));
const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args });
  assert.notEqual(res.isError, true, `${name} 不应返回 isError: ${JSON.stringify(res.content)}`);
  return res.structuredContent;
};
const http = async (method, path, body) => {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};
const lastRequest = (convId) => requests.get(convId)?.at(-1) ?? {};
const spawnRecords = async () => Object.values((await harness.snapshot(AsksDoc, CONTEXT))?.items ?? {})
  .filter((a) => a && a.kind === "spawn");
const noFactoryErrors = (where) => assert.deepEqual(factoryErrors.splice(0), [], `${where}: faux 工厂内断言失败`);
const childrenOf = (convId) => index.all({ includeArchived: true }).filter((c) => Number(c.parentConversationId) === convId);

let fanoutParentId = null;
let scoutId = null;
let workerId = null;

try {
  // ── 1. foreman_run 的 role ──────────────────────────────────────────────
  await section("1. foreman_run role（scout / reviewer 只读锁、worker 保留写工具、目录默认角色、cfg.roles 覆盖）", async () => {
    for (const role of ["scout", "reviewer"]) {
      const r = await call("foreman_run", { env: "env_a", task: `ROLE_TASK ${role}`, role, waitSec: 60 });
      assert.equal(r.status, "done", JSON.stringify(r));
      assert.equal(r.role, role, "settle() 应回传 role");
      assert.equal(r.mode, "execute", "角色不改变 mode 字段");
      const req = lastRequest(r.conversationId);
      assert.ok(!req.tools.includes("write") && !req.tools.includes("edit"), `${role} 必须物理移除 write/edit: ${req.tools}`);
      assert.ok(req.system.includes(`Role=${role}`), `${role} 的角色指令应注入 <foreman-mode>`);
      assert.ok(req.system.includes("mode=readOnly"), "只读角色追加在只读说明之后，而不是替换它");
      assert.equal(index.get(r.conversationId).mode, "execute");
      assert.equal(req.model, "faux-1", "cannbot 未注册 → 回退到全局默认模型");
      assert.equal(index.get(r.conversationId).role, role);
      noFactoryErrors(role);
    }

    const worker = await call("foreman_run", { env: "env_a", task: "ROLE_TASK worker", role: "worker", waitSec: 60 });
    assert.equal(worker.status, "done", JSON.stringify(worker));
    assert.equal(worker.role, "worker");
    const workerReq = lastRequest(worker.conversationId);
    assert.ok(workerReq.tools.includes("write") && workerReq.tools.includes("edit"), `worker 必须保留 write/edit: ${workerReq.tools}`);
    assert.ok(workerReq.system.includes("Role=worker"));
    assert.ok(workerReq.system.includes("mode=execute is active"), "worker 的角色指令追加在 execute 说明之后");

    // 只读角色会话：显式 foreman_send(mode=execute) 也不能解锁 write / edit
    const again = await call("foreman_run", { env: "env_a", task: "ROLE_TASK reviewer again", role: "reviewer", waitSec: 60 });
    const reviewerId = again.conversationId;
    const sent = await call("foreman_send", { conversationId: reviewerId, text: "try to unlock", mode: "execute", waitSec: 60 });
    assert.equal(sent.status, "done", JSON.stringify(sent));
    assert.equal(sent.role, "reviewer");
    assert.ok(!lastRequest(reviewerId).tools.includes("write"), "reviewer 会话显式切 mode=execute 仍须保持 write/edit 锁定");

    // 目录默认角色：workspace role=reviewer，foreman_run 不传 role 也自动应用
    const byWs = await call("foreman_run", { env: "env_ws", task: "WS_ROLE_TASK", cwd: reviewWs, waitSec: 60 });
    assert.equal(byWs.status, "done", JSON.stringify(byWs));
    assert.equal(byWs.role, "reviewer", "目录默认角色应自动应用");
    const byWsReq = lastRequest(byWs.conversationId);
    assert.ok(!byWsReq.tools.includes("write") && !byWsReq.tools.includes("edit"));
    assert.ok(byWsReq.system.includes("Role=reviewer"));
    const noRole = await call("foreman_run", { env: "env_ws", task: "PLAIN_WS_TASK", cwd: plain, waitSec: 60 });
    assert.equal(noRole.role, undefined, "没有角色的目录不回传 role");
    assert.ok(lastRequest(noRole.conversationId).tools.includes("write"));

    const envList = (await call("foreman_envs", { probe: false })).envs;
    const wsRows = envList.find((e) => e.name === "env_ws").workspaces;
    assert.equal(wsRows.find((w) => w.cwd === reviewWs).role, "reviewer");
    assert.equal(wsRows.find((w) => w.cwd === plain).role, undefined);

    // HTTP：POST /api/conversations 接受 role（非法 → 400），缺省回退目录默认角色
    const created = await http("POST", "/api/conversations", { env: "env_a", role: "worker", title: "p2 worker" });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    assert.equal(created.body.role, "worker");
    assert.equal(index.get(created.body.conversationId).role, "worker");
    const createdByWs = await http("POST", "/api/conversations", { env: "env_ws", cwd: reviewWs });
    assert.equal(createdByWs.status, 200, JSON.stringify(createdByWs.body));
    assert.equal(createdByWs.body.role, "reviewer");
    const badRole = await http("POST", "/api/conversations", { env: "env_a", role: "boss" });
    assert.equal(badRole.status, 400);
    assert.match(badRole.body.error, /role 必须是 scout \/ worker \/ reviewer/);

    const boot = await http("GET", "/api/bootstrap");
    assert.equal(boot.status, 200);
    assert.equal(boot.body.roles.scout.model.modelId, "deepseek-v4.1-flash");
    assert.equal(boot.body.roles.worker.readOnly, false);
    assert.equal(boot.body.roles.reviewer.thinkingLevel, "high");
    const bootRow = boot.body.conversations.find((c) => c.conversationId === created.body.conversationId);
    assert.equal(bootRow.role, "worker");

    // cfg.roles 覆盖：scout 模型指向已注册的 faux provider 上的另一个模型 → 实际请求使用它
    loadedCfg.roles = {
      scout: { model: { provider: "faux", modelId: "faux-scout" } },
      reviewer: { instructions: "REVIEWER_OVERRIDE_MARKER" },
    };
    assert.deepEqual(resolveRoleModel(loadedCfg, "scout", models), { provider: "faux", modelId: "faux-scout" });
    const custom = await call("foreman_run", { env: "env_a", task: "ROLE_TASK custom scout", role: "scout", waitSec: 60 });
    assert.equal(custom.status, "done", JSON.stringify(custom));
    assert.equal(lastRequest(custom.conversationId).model, "faux-scout", "provider 存在时应用 cfg.roles 的模型");
    const overridden = await call("foreman_run", { env: "env_a", task: "ROLE_TASK custom reviewer", role: "reviewer", waitSec: 60 });
    assert.ok(lastRequest(overridden.conversationId).system.includes("REVIEWER_OVERRIDE_MARKER"));
    assert.ok(!lastRequest(overridden.conversationId).system.includes("Role=reviewer (read-only)"), "被覆盖的 instructions 不再注入默认文案");
    assert.ok(!lastRequest(overridden.conversationId).tools.includes("write"), "未覆盖的 readOnly 仍生效");
    const boot2 = await http("GET", "/api/bootstrap");
    assert.equal(boot2.body.roles.scout.model.modelId, "faux-scout");
    // 显式 model 参数优先级最高
    const explicit = await call("foreman_run", {
      env: "env_a", task: "ROLE_TASK explicit model", role: "scout", model: { provider: "faux", modelId: "faux-1" }, waitSec: 60,
    });
    assert.equal(lastRequest(explicit.conversationId).model, "faux-1");
    noFactoryErrors("1");
  });

  // ── 2. 并行 spawn + collect_spawn ───────────────────────────────────────
  await section("2. 一轮内并行 spawn ×2（scout + worker/worktree）+ collect_spawn：并发、隔离、汇总、账本", async () => {
    fanoutArrivals = 0;
    const parent = await call("foreman_run", { env: "env_a", task: "FANOUT explore then implement", waitSec: 120 });
    assert.equal(parent.status, "done", JSON.stringify(parent));
    assert.match(parent.answer, /^COLLECTED /);
    fanoutParentId = parent.conversationId;

    const children = childrenOf(fanoutParentId);
    assert.equal(children.length, 2, `应派生 2 个子会话: ${JSON.stringify(children)}`);
    scoutId = children.find((c) => c.role === "scout")?.conversationId;
    workerId = children.find((c) => c.role === "worker")?.conversationId;
    assert.ok(Number.isInteger(scoutId) && Number.isInteger(workerId), "子会话应带 role");
    for (const c of children) {
      assert.equal(c.source, "spawn");
      assert.equal(c.spawnDepth, 1);
      assert.equal(c.parentConversationId, fanoutParentId);
      assert.match(c.title, /^\[spawn:(scout|worker)\] /);
    }
    assert.equal(fanoutTimedOut, false, "两个子会话必须同时在运行（并发），而不是排队");
    assert.ok(requests.get(scoutId).length === 1 && requests.get(workerId).length === 2, "scout 一轮作答；worker 跑了一次 bash 后作答");

    // worker 子会话在自己的 worktree 里执行
    const wtPath = index.get(workerId).worktreePath;
    assert.equal(wtPath, join(dirname(realpathSync(repo)), ".foreman-wt", `c${workerId}`));
    assert.ok(existsSync(wtPath), `worktree 目录应存在: ${wtPath}`);
    assert.equal(git(wtPath, "branch", "--show-current"), `foreman/c${workerId}`);
    assert.equal(index.get(workerId).cwd, wtPath);
    assert.equal(index.get(workerId).worktreeRepoRoot, realpathSync(repo));
    assert.ok(git(repo, "worktree", "list").includes(realpathSync(wtPath)));
    assert.equal(index.get(scoutId).worktreePath, undefined, "未要求 worktree 的子会话不分配");

    // collect_spawn 汇总：两条都是 done，带回答案与 worktreePath
    assert.match(parent.answer, new RegExp(`${scoutId}:done\\(SCOUT_OK explored`));
    const workerPart = parent.answer.split("|").map((p) => p.trim()).find((p) => p.startsWith(`${workerId}:`));
    assert.ok(workerPart, `应包含 worker 子会话的结果: ${parent.answer}`);
    assert.match(workerPart, new RegExp(`\\.foreman-wt/c${workerId}`), "worker 的 bash pwd 应落在自己的 worktree 里");
    // 父会话共 3 次模型请求：① 同时发出两个 spawn ② 收到两个结果后 collect_spawn ③ 收到汇总后作答
    assert.equal(requests.get(fanoutParentId).length, 3, "父会话：spawn×2 → collect → 总结");
    assert.equal(requests.get(fanoutParentId)[0].tools.filter((t) => t === "spawn").length, 1);

    // 账本：AsksDoc 两条 kind=spawn / answered，HTTP 时间线干净暴露
    const records = (await spawnRecords()).filter((a) => Number(a.fromConversationId) === fanoutParentId);
    assert.equal(records.length, 2);
    for (const a of records) {
      assert.equal(a.status, "answered");
      assert.equal(a.kind, "spawn");
      assert.ok(Number.isInteger(Number(a.childSubmissionId)));
      assert.ok(["scout", "worker"].includes(a.role));
      assert.equal(a.question.includes("CHILD"), true);
      assert.equal(Number(a.submissionId), parent.submissionId, "spawn 记录归属到发起它的那一轮输入");
    }
    assert.equal(records.find((a) => Number(a.toConversationId) === workerId).worktreePath, wtPath);
    assert.equal(records.find((a) => Number(a.toConversationId) === scoutId).worktreePath ?? null, null);

    const timeline = await http("GET", `/api/conversations/${fanoutParentId}/asks`);
    assert.equal(timeline.status, 200, JSON.stringify(timeline.body));
    assert.deepEqual(timeline.body.asks.map((a) => [a.kind, a.status, a.role, a.toConversationId]).sort(), [
      ["spawn", "answered", "scout", scoutId],
      ["spawn", "answered", "worker", workerId],
    ]);
    assert.equal(timeline.body.asks.find((a) => a.toConversationId === workerId).worktreePath, wtPath);
    assert.ok(timeline.body.asks.every((a) => typeof a.childSubmissionId === "number" && a.fromConversationId === fanoutParentId));
    const childTimeline = await http("GET", `/api/conversations/${workerId}/asks`);
    assert.equal(childTimeline.body.asks.length, 1, "子会话自己的时间线也能看到这条 spawn 记录");
    noFactoryErrors("2");
  });

  await section("3. 护栏：maxSpawnsPerConv 配额（原子占用）与 maxSpawnDepth 深度限制", async () => {
    // 真正的竞态：配额 = 1 时同一轮并行发出两个 spawn，只能有一个占用成功
    releaseFanout();
    loadedCfg.peer.maxSpawnsPerConv = 1;
    const race = await call("foreman_run", { env: "env_a", task: "FANOUT with quota 1", waitSec: 120 });
    assert.equal(race.status, "done", JSON.stringify(race));
    assert.equal(childrenOf(race.conversationId).length, 1, "配额为 1 时并行两个 spawn 只能成功一个");
    const raceRecords = (await spawnRecords()).filter((a) => Number(a.fromConversationId) === race.conversationId);
    assert.equal(raceRecords.length, 1, "落败的 spawn 不留占位记录");
    assert.match(race.answer, /^COLLECTED \d+:(done|running)/, "胜出的那个子会话仍被正常汇总");
    // 同一父会话再派发一次同样被拒（配额按会话累计，而不是按轮）
    const raceAgain = await call("foreman_send", { conversationId: race.conversationId, text: "SPAWN_ONCE again", waitSec: 60 });
    assert.match(raceAgain.answer, /isError=true: [^]*spawn 次数上限 \(1\)/);
    loadedCfg.peer.maxSpawnsPerConv = 2;

    // 配额 = 2：fan-out 已用满，第 3 次 spawn 被干净拒绝，且不新增账本记录
    const before = (await spawnRecords()).length;
    const again = await call("foreman_send", { conversationId: fanoutParentId, text: "SPAWN_ONCE one more", waitSec: 60 });
    assert.equal(again.status, "done", JSON.stringify(again));
    assert.match(again.answer, /isError=true: [^]*spawn 次数上限 \(2\)/);
    assert.equal((await spawnRecords()).length, before, "被配额拒绝的 spawn 不得留下占位记录");
    assert.equal(childrenOf(fanoutParentId).length, 2, "被拒绝的 spawn 不得创建子会话");
    // 被拒绝的调用也不计入新的一轮 consultations
    assert.equal(again.consultations.length, 0);

    // 深度 = 1：子会话再调用 spawn 被拒绝
    const deep = await call("foreman_run", { env: "env_a", task: "SPAWN_DEPTH go one level", waitSec: 120 });
    assert.equal(deep.status, "done", JSON.stringify(deep));
    assert.match(deep.answer, /isError=true: [^]*派发深度上限 \(maxSpawnDepth=1\)/);
    const grand = childrenOf(deep.conversationId);
    assert.equal(grand.length, 1);
    assert.equal(grand[0].spawnDepth, 1);
    assert.equal(childrenOf(grand[0].conversationId).length, 0, "孙会话不得被创建");
    assert.ok(!(await spawnRecords()).some((a) => Number(a.fromConversationId) === grand[0].conversationId), "深度拒绝发生在占用配额之前");

    // peer.allowAgentTool=false → 直接禁用
    loadedCfg.peer.allowAgentTool = false;
    const disabled = await call("foreman_send", { conversationId: deep.conversationId, text: "SPAWN_DEPTH disabled?", waitSec: 60 });
    assert.match(disabled.answer, /isError=true: peer\.allowAgentTool=false 已禁用子会话派发/);
    loadedCfg.peer.allowAgentTool = true;
    noFactoryErrors("3");
  });

  await section("4. collect_spawn 超时返回 running（带 liveSummary）→ 子会话结束后再次汇总为 answered", async () => {
    const slow = await call("foreman_run", { env: "env_a", task: "SLOW wait for the slow child", waitSec: 120 });
    assert.equal(slow.status, "done", JSON.stringify(slow));
    assert.match(slow.answer, /^COLLECTED /);
    const [slowChild] = childrenOf(slow.conversationId);
    assert.ok(slowChild, "应派生 1 个子会话");
    assert.equal(slowChild.title, "slow child", "spawn 的 title 参数应生效");
    assert.match(slow.answer, new RegExp(`${slowChild.conversationId}:running\\(turn=`), "超时后应回传 running 与 liveSummary");
    assert.ok(!slow.answer.includes("SLOW_OK"), "子会话尚未放行，不应有答案");

    let rec = (await spawnRecords()).find((a) => Number(a.toConversationId) === slowChild.conversationId);
    assert.equal(rec.status, "waiting", "超时不改变账本状态");

    // 只能汇总「由当前会话派发」的子会话
    foreignTarget = slowChild.conversationId;
    const foreign = await call("foreman_run", { env: "env_a", task: "COLLECT_FOREIGN not mine", waitSec: 60 });
    assert.match(foreign.answer, new RegExp(`${slowChild.conversationId}:error<找不到由当前会话派发的子会话>`));
    assert.equal(childrenOf(foreign.conversationId).length, 0);

    releaseSlow();
    const childSub = await harness.submission(Number(rec.childSubmissionId), CONTEXT);
    await childSub.wait(CONTEXT);
    const recollected = await call("foreman_send", { conversationId: slow.conversationId, text: "RECOLLECT please", waitSec: 60 });
    assert.equal(recollected.status, "done", JSON.stringify(recollected));
    assert.match(recollected.answer, new RegExp(`${slowChild.conversationId}:done\\(SLOW_OK finished after release\\)`));
    rec = (await spawnRecords()).find((a) => Number(a.toConversationId) === slowChild.conversationId);
    assert.equal(rec.status, "answered");
    assert.match(rec.answer, /SLOW_OK/);
    noFactoryErrors("4");
  });

  await section("5. 删除 / 归档子会话清理其 worktree", async () => {
    const wtPath = index.get(workerId).worktreePath;
    assert.ok(existsSync(wtPath), "前置：worker 的 worktree 仍存在");
    const wtReal = realpathSync(wtPath);
    const res = await http("DELETE", `/api/conversations/${workerId}`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(existsSync(wtPath), false, "删除子会话后 worktree 目录应被移除");
    assert.ok(!git(repo, "worktree", "list").includes(wtReal));
    assert.ok(!git(repo, "branch", "--list", "foreman/c*").includes(`foreman/c${workerId}`), "worktree 分支应被删除");
    assert.equal(index.get(workerId), undefined);
    // 父会话的汇总结果与账本保留，便于回看
    const timeline = await http("GET", `/api/conversations/${fanoutParentId}/asks`);
    assert.equal(timeline.body.asks.filter((a) => a.kind === "spawn").length, 2);
    noFactoryErrors("5");
  });

  // ── 6. MCP Resources & App Card ─────────────────────────────────────────
  await section("6. MCP：工具 _meta.ui.resourceUri、conversation-card（无 innerHTML）、conversation/{id}/live", async () => {
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    for (const name of ["foreman_run", "foreman_send", "foreman_wait"]) {
      assert.equal(byName[name]?._meta?.ui?.resourceUri, "ui://foreman/conversation-card", `${name} 应声明 MCP App resourceUri`);
    }
    assert.ok(byName.foreman_run.inputSchema.properties.role, "foreman_run 的 inputSchema 应包含 role");
    assert.deepEqual(byName.foreman_run.inputSchema.properties.role.enum, [...VALID_ROLES]);
    assert.equal(byName.foreman_abort._meta, undefined, "不渲染卡片的工具不带 _meta.ui");

    // 卡片资源
    const card = await client.readResource({ uri: "ui://foreman/conversation-card" });
    const page = card.contents[0];
    assert.equal(page.mimeType, "text/html;profile=mcp-app");
    assert.equal(page.uri, "ui://foreman/conversation-card");
    assert.ok(page.text.includes("ui/initialize") && page.text.includes("ui/notifications/initialized"));
    assert.ok(page.text.includes("ui/notifications/tool-result"), "应监听宿主推送的工具结果");
    assert.ok(page.text.includes("window.parent.postMessage"), "走标准 postMessage JSON-RPC 桥");
    assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(page.text), "不得用 HTML 字符串拼接渲染工具返回值");
    assert.ok(page.text.includes("createElement") && page.text.includes("textContent"), "一律用 createElement + textContent");

    // 用最小 DOM 桩执行卡片脚本：带标签的工具字符串只作为文本出现，javascript: 链接被丢弃
    class Node {
      constructor(tag) {
        this.tag = tag; this.children = []; this.dataset = {}; this.firstChild = null; this.lastChild = null;
        const classes = new Set();
        this.classList = {
          values: classes,
          add: (...c) => { c.forEach((x) => classes.add(x)); },
          remove: (...c) => { c.forEach((x) => classes.delete(x)); },
        };
      }
      appendChild(c) { this.children.push(c); this.firstChild = this.children[0]; this.lastChild = c; return c; }
      prepend(c) { this.children.unshift(c); this.firstChild = c; }
      removeChild(c) { this.children = this.children.filter((x) => x !== c); this.firstChild = this.children[0] ?? null; this.lastChild = this.children.at(-1) ?? null; return c; }
      get textContent() { return this._t === undefined ? this.children.map((c) => c.textContent).join("") : this._t; }
      set textContent(v) { this._t = String(v); }
    }
    const cardRoot = new Node("main");
    const htmlRoot = new Node("html");
    const listeners = {};
    // 宿主窗口（与卡片自身的 window 不同 → 卡片会发起 ui/initialize）
    const posted = [];
    const hostWindow = { postMessage: (m) => posted.push(m) };
    const windowStub = { location: { hash: "" }, addEventListener: (t, f) => { listeners[t] = f; } };
    windowStub.parent = hostWindow;
    const realDocument = globalThis.document;
    const realWindow = globalThis.window;
    globalThis.document = { documentElement: htmlRoot, createElement: (t) => new Node(t), getElementById: () => cardRoot };
    globalThis.window = windowStub;
    try {
      const script = /<script>([\s\S]*?)<\/script>/.exec(page.text)[1];
      new Function(script)();
      assert.ok(posted.some((m) => m.method === "ui/initialize"), "加载后应发送 ui/initialize");
      listeners.message({ source: hostWindow, data: { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2026-01-26", hostContext: { theme: "dark" } } } });
      assert.ok(posted.some((m) => m.method === "ui/notifications/initialized"), "收到 initialize 响应后应发 initialized");
      assert.ok(htmlRoot.classList.values.has("theme-dark"), "应按宿主 host-context-changed / initialize 的主题切换深色配色");
      const payload = {
        status: "needs_decision", conversationId: fanoutParentId, mode: "execute", role: "reviewer",
        url: "javascript:alert(1)",
        decision: { target: "user", question: "Drop <img src=x onerror=alert(1)> table?", options: ["<b>yes</b>", "no"] },
        consultations: [{ kind: "teacher", who: "codex", status: "answered", question: "<script>q</script>", answer: "<i>a</i>" }],
      };
      listeners.message({
        source: hostWindow,
        data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: payload } },
      });
      const dump = (n) => n.children.map((c) => `${c.tag}:${c.textContent}`).join("\n") + "\n" + n.children.map(dump).join("");
      const text = dump(cardRoot);
      assert.ok(text.includes("Drop <img src=x onerror=alert(1)> table?"), "标签应作为纯文本呈现");
      assert.ok(text.includes("<script>q</script>"));
      assert.equal(cardRoot.children.flatMap(function walk(n) { return n.tag === "a" || n.href ? [n] : n.children.flatMap(walk); }).length, 0, "javascript: 链接必须被丢弃");
      // 非 JSON 的纯文本结果也能显示
      listeners.message({ source: hostWindow, data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { content: [{ type: "text", text: "plain answer <b>x</b>" }] } } });
      assert.ok(dump(cardRoot).includes("plain answer <b>x</b>"));
    } finally {
      globalThis.document = realDocument;
      globalThis.window = realWindow;
    }

    // 会话实况资源
    const live = await client.readResource({ uri: `foreman://conversation/${fanoutParentId}/live` });
    const doc = JSON.parse(live.contents[0].uri ? live.contents[0].text : "{}");
    assert.equal(live.contents[0].mimeType, "application/json");
    assert.equal(live.contents[0].uri, `foreman://conversation/${fanoutParentId}/live`);
    assert.equal(doc.conversationId, fanoutParentId);
    for (const key of ["meta", "sessionState", "live", "recentEntries", "asks", "children"]) {
      assert.ok(key in doc, `实况快照应包含 ${key}`);
    }
    assert.equal(doc.meta.parentConversationId, undefined);
    assert.equal(doc.sessionState.mode, "execute");
    assert.ok(Array.isArray(doc.recentEntries) && doc.recentEntries.length > 0, "应带最近条目");
    assert.ok(doc.asks.some((a) => a.kind === "spawn" && a.status === "answered"), "asks 应包含 spawn 记录");
    const childIds = doc.children.map((c) => c.conversationId).sort((a, b) => a - b);
    assert.deepEqual(childIds, [scoutId].sort((a, b) => a - b), "children 只列出仍登记在册的子会话（worker 已删除）");
    const childLive = JSON.parse((await client.readResource({ uri: `foreman://conversation/${scoutId}/live` })).contents[0].text);
    assert.deepEqual(childLive.children, []);
    assert.equal(childLive.meta.parentConversationId, fanoutParentId);
    assert.equal(childLive.meta.spawnDepth, 1);
    await assert.rejects(client.readResource({ uri: "foreman://conversation/999999/live" }), /不存在/);
  });
} finally {
  releaseFanout();
  releaseSlow();
  await client.close().catch(() => {});
}

try {
  await svc.close();
  await harness.close(CONTEXT);
  await envs.closeAll();
} catch (e) {
  console.error(`清理失败: ${e?.message ?? e}`);
}
rmSync(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n❌ test/mcp-p2.mjs: ${failures} 项失败`);
  process.exit(1);
}
console.log("✅ test/mcp-p2.mjs 全部通过");
