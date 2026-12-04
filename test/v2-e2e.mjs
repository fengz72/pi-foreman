#!/usr/bin/env node
/**
 * test/v2-e2e.mjs
 * 端到端回归测试（零外网依赖）：
 *   1. Pi 扩展自动发现（临时第三方扩展 + LoginSessionManager）
 *   2. v1 → v2 配置自动迁移与 Host 去重
 *   3. Local 执行、fs 列表、exec、/cd cwd 持久化、会话改名与条目分页
 *   4. 单连接 WebSocket 多路复用（envs/models/conv:<id>）
 *   5. Agent 自主 intercom(action="ask") parked tool 精确投递、防空新会话与自定义条目投影
 *   5b. 默认标题的会话首条消息自动起名
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const dir = mkdtempSync(join(tmpdir(), "pi-gw-v2-"));
const dirA = join(dir, "work-a");
const dirB = join(dir, "work-b");
const dirSub = join(dirA, "sub");
const localSkillsDir = join(dir, "local-skills");
mkdirSync(dirSub, { recursive: true });
mkdirSync(dirB, { recursive: true });
mkdirSync(join(localSkillsDir, "local-helper", "scripts"), { recursive: true });
writeFileSync(
  join(localSkillsDir, "local-helper", "SKILL.md"),
  "---\nname: local-helper\ndescription: Local personal troubleshooting skill\n---\n\nAlways run scripts/run.sh first.\n",
  "utf8",
);
writeFileSync(join(localSkillsDir, "local-helper", "scripts", "run.sh"), "#!/bin/sh\necho ok\n", "utf8");

process.env.PI_FOREMAN_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "pi-agent");
process.env.PI_FOREMAN_SKILLS_DIR = localSkillsDir;

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const { migrateV1ToV2, saveConfig, loadConfig } = await import("../src/config.mjs");
const {
  buildModels, discoverExtensionEntries, LoginSessionManager, reloadProviders,
} = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, openFleet, createEnvConversation } = await import("../src/harness.mjs");
const { AsksDoc } = await import("../src/docs.mjs");
const { startServer } = await import("../src/server.mjs");
const {
  fauxAssistantMessage, fauxToolCall,
} = await import("@earendil-works/pi-ai/providers/faux");

async function waitUntil(fn, { timeoutMs = 15_000, intervalMs = 50, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}`);
}

let svc;
let harness;
let envs;

try {
  // ── 1. 验证 v1 → v2 配置迁移（合并重复 SSH 主机 + 迁移 defaultModel） ────
  const migrated = migrateV1ToV2({
    version: 1,
    model: { provider: "openai", modelId: "gpt-4o" },
    environments: {
      web: { type: "ssh", host: "10.1.2.3", user: "ops", port: 2222, cwd: "/srv" },
      worker: { type: "ssh", host: "10.1.2.3", user: "ops", port: 2222, container: "w1", cwd: "/app" },
      local: { type: "local", cwd: "/tmp" },
    },
  });
  assert.equal(migrated.version, 2);
  assert.deepEqual(migrated.defaultModel, { provider: "openai", modelId: "gpt-4o" });
  assert.equal(migrated.environments.web.host, migrated.environments.worker.host, "相同 SSH 主机应复用同一 host");
  assert.equal(migrated.environments.worker.runtime, "docker");
  assert.equal(migrated.environments.local.host, "local");

  // ── 2. Pi 扩展自动发现（临时模拟扩展 + 交互登录） ────────────────────────
  const { entries: autoDiscovered } = await discoverExtensionEntries({});
  assert.ok(Array.isArray(autoDiscovered));

  const mockExtFile = join(dir, "mock-ext.mjs");
  writeFileSync(
    mockExtFile,
    `const mockModels = [
      {
        id: "mock-1",
        name: "Mock Model 1",
        api: "openai-completions",
        provider: "mock-ext",
        baseUrl: "http://127.0.0.1:9999/v1",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 32000,
        maxTokens: 4096,
      },
    ];
    export default function (pi) {
      pi.registerProvider("mock-ext", {
        name: "Mock Custom Provider",
        baseUrl: "http://127.0.0.1:9999/v1",
        api: "openai-completions",
        auth: {
          apiKey: {
            name: "Mock API Key",
            async login(ui) {
              ui.notify({ type: "info", message: "请输入模拟凭据" });
              const key = await ui.prompt({ type: "secret", message: "Mock Key" });
              return { type: "api_key", key: key || "sk-mock" };
            },
            async resolve({ credential }) {
              if (!credential?.key) return undefined;
              return { auth: { apiKey: credential.key }, source: "credential" };
            },
          },
        },
        getModels: () => mockModels,
        models: mockModels,
      });
    }\n`,
    "utf8",
  );

  // Write v2 config
  const cfg = {
    version: 2,
    ssh: { program: null, configFile: null },
    proxy: { http: null, https: null, noProxy: null },
    defaultModel: { provider: "faux", modelId: "faux-1" },
    providerExtensions: [mockExtFile],
    peer: { allowAgentTool: true, maxDepth: 2 },
    harness: { settings: null },
    hosts: { local: { type: "local" } },
    environments: {
      env_a: { host: "local", runtime: "host", cwd: dirA, description: "Primary test env A" },
      env_b: { host: "local", runtime: "host", cwd: dirB, description: "Secondary test env B" },
    },
  };
  saveConfig(cfg, dir);
  const loadedCfg = loadConfig(dir);

  const built = await buildModels(loadedCfg, { fauxOnly: true });
  const { models, faux, extensionProviders, discoveredExtensions } = built;
  assert.ok(models.getProvider("mock-ext"), "应通过 providerExtensions 自动加载 mock-ext");
  assert.ok(discoveredExtensions.some((d) => d.label.includes("mock-ext")));

  // 测试交互登录状态机（prompt -> reply -> done）
  const loginMgr = new LoginSessionManager(models);
  const loginStart = loginMgr.start("mock-ext", "api_key");
  await waitUntil(() => loginMgr.getState(loginStart.loginId)?.pendingPrompt, { label: "login prompt" });
  loginMgr.reply(loginStart.loginId, "sk-test-token");
  await waitUntil(() => loginMgr.getState(loginStart.loginId)?.status === "done", { label: "login done" });
  const credCheck = await models.checkAuth("mock-ext");
  assert.ok(credCheck, "模拟登录后应成功写入凭据");

  // 确认热重载扩展也不报错
  const reloaded = await reloadProviders(models, loadedCfg);
  assert.ok(reloaded.extensionProviders.has("mock-ext"));

  // 设置确定性 faux 响应工厂，按上下文智能分支
  const textOfMsg = (m) => {
    if (!m) return "";
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
    }
    return "";
  };

  let enableAskPeerScenario = false;
  let enableSameEnvNoOtherScenario = false;
  let enableSameEnvAskScenario = false;
  let enableReadSkillScenario = false;
  let askPeerTargetConvId = null;
  let askPeerSameEnvTargetConvId = null;

  const factoryFn = async (transcript) => {
    // 每次调用后自动重新追加自身，确保后续轮次不耗尽
    faux.appendResponses([factoryFn]);
    const msgs = transcript.messages ?? [];
    const sys = [
      transcript.systemPrompt ?? "",
      ...msgs.filter((m) => m.role === "system").map((m) => Object.values(m.sections ?? {}).filter(Boolean).join("\n")),
    ].join("\n");
    const isEnvA = sys.includes('in environment "env_a"');
    const isEnvB = sys.includes('in environment "env_b"');
    const nonSys = msgs.filter((m) => m.role !== "system");
    const last = nonSys[nonSys.length - 1];
    const lastText = textOfMsg(last);

    if (enableReadSkillScenario && last?.role === "user" && lastText.includes("USE_READ_SKILL")) {
      const hasAgents = sys.includes("WORKSPACE_AGENTS_RULE_XYZ");
      const hasRemoteSkill = sys.includes("remote-check");
      const hasLocalSkill = sys.includes("local-helper");
      return fauxAssistantMessage(
        [fauxToolCall("read_skill", { name: "local-helper" })],
        { stopReason: "toolUse" },
      );
    }
    if (enableReadSkillScenario && last?.role === "toolResult") {
      const hasAgents = sys.includes("WORKSPACE_AGENTS_RULE_XYZ");
      const hasRemoteSkill = sys.includes("remote-check");
      return fauxAssistantMessage(
        `SKILL_LOADED agents=${hasAgents} remote=${hasRemoteSkill} body=${lastText.includes("Always run scripts/run.sh first")}`,
      );
    }

    if (enableAskPeerScenario && isEnvA && last?.role === "user" && lastText.includes("USE_ASK_PEER")) {
      return fauxAssistantMessage(
        [fauxToolCall("intercom", { action: "ask", to: `#${askPeerTargetConvId}`, message: "PING_FROM_A" })],
        { stopReason: "toolUse" },
      );
    }
    if (enableAskPeerScenario && isEnvA && last?.role === "toolResult") {
      return fauxAssistantMessage(`A_RESUMED_WITH: ${lastText}`);
    }
    if (enableAskPeerScenario && isEnvB && lastText.includes("PING_FROM_A")) {
      return fauxAssistantMessage("PONG_FROM_B");
    }
    // 同环境但只有当前一个会话：只传 env 名不应新建空白会话，而是直接报错
    if (enableSameEnvNoOtherScenario && isEnvA && last?.role === "user" && lastText.includes("USE_ASK_PEER_SAME_ENV_NONE")) {
      return fauxAssistantMessage(
        [fauxToolCall("intercom", { action: "ask", to: "env_a", message: "SHOULD_FAIL_NO_OTHER" })],
        { stopReason: "toolUse" },
      );
    }
    if (enableSameEnvNoOtherScenario && isEnvA && last?.role === "toolResult") {
      return fauxAssistantMessage(`SAME_ENV_NONE_ERR: ${lastText}`);
    }
    // 同环境两会话互问：发起方（收到 USE_ASK_PEER_SAME_ENV）与对端（收到 PING_SAME_ENV）都在 env_a
    if (enableSameEnvAskScenario && isEnvA && last?.role === "user" && lastText.includes("USE_ASK_PEER_SAME_ENV")) {
      return fauxAssistantMessage(
        [fauxToolCall("intercom", { action: "ask", to: `#${askPeerSameEnvTargetConvId}`, message: "PING_SAME_ENV" })],
        { stopReason: "toolUse" },
      );
    }
    if (enableSameEnvAskScenario && isEnvA && last?.role === "user" && lastText.includes("PING_SAME_ENV")) {
      return fauxAssistantMessage("PONG_FROM_A2");
    }
    if (enableSameEnvAskScenario && isEnvA && last?.role === "toolResult") {
      return fauxAssistantMessage(`A_SAME_RESUMED_WITH: ${lastText}`);
    }

    const who = isEnvA ? "env_a" : isEnvB ? "env_b" : "unknown";
    return fauxAssistantMessage(`[${who}] echo: ${lastText.slice(0, 80)}`);
  };
  faux.setResponses([factoryFn]);
  loadedCfg.defaultModel = { provider: "faux", modelId: faux.models[0].id };

  envs = new EnvManager(loadedCfg, dir);
  let svcRef = null;
  const fleet = await openFleet({
    cfg: loadedCfg,
    dir,
    envs,
    models,
  });
  harness = fleet.harness;
  const index = fleet.index;

  svc = await startServer({
    cfg: loadedCfg,
    dir,
    envs,
    harness,
    index,
    models,
    extensionProviders,
    createConversationFn: (_deps, opts) => createEnvConversation(harness, index, opts),
    host: "127.0.0.1",
    port: 0,
  });
  svcRef = svc;

  const api = async (method, path, body) => {
    const res = await fetch(`${svc.origin}${path}`, {
      method,
      headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  };

  // ── 3. 本地环境探针、文件列表、命令执行、/cd cwd 持久化 & 会话管理 ────────
  const probeA = await api("POST", "/api/environments/env_a/probe");
  assert.equal(probeA.status, 200);
  assert.equal(probeA.json.ok, true);

  const fsList = await api("GET", `/api/fs/env_a/list?path=${encodeURIComponent(dirA)}`);
  assert.equal(fsList.status, 200);
  assert.ok(fsList.json.entries.some((e) => e.name === "sub" && e.isDir));

  const createdA = await api("POST", "/api/conversations", { env: "env_a", title: "会话 A" });
  assert.equal(createdA.status, 200);
  const convA = createdA.json.conversationId;

  const execRes = await api("POST", `/api/conversations/${convA}/exec`, { command: "pwd" });
  assert.equal(execRes.status, 200);
  assert.equal(execRes.json.ok, true);
  assert.ok(execRes.json.output.includes("work-a"));

  // 测试 /cd cwd 同步持久化到 ConvMetaDoc
  const cdRes = await api("POST", `/api/conversations/${convA}/configure`, { cwd: dirSub });
  assert.equal(cdRes.status, 200);
  assert.equal(index.get(convA).cwd, dirSub, "/cd 后索引里的 cwd 必须同步更新");

  const renameRes = await api("PATCH", `/api/conversations/${convA}`, { title: "主会话 A" });
  assert.equal(renameRes.status, 200);
  assert.equal(index.get(convA).title, "主会话 A");

  // ── 4. 单连接 WebSocket 多路复用验证（含订阅 envs 自动探测推送）────────────
  const ws = new WebSocket(svc.origin.replace(/^http/, "ws") + "/api/ws");
  const wsMsgs = [];
  await new Promise((resolve, reject) => {
    ws.once("open", () => {
      for (const ch of ["envs", "models", `conv:${convA}`]) {
        ws.send(JSON.stringify({ type: "sub", channel: ch }));
      }
    });
    ws.on("message", (buf) => {
      wsMsgs.push(JSON.parse(String(buf)));
      const seen = new Set(wsMsgs.filter((m) => m.type === "event").map((m) => m.channel));
      if (seen.has("envs") && seen.has(`conv:${convA}`)) {
        resolve();
      }
    });
    ws.once("error", reject);
  });

  // 未显式调 /api/environments/env_b/probe 时，订阅 envs 频道应自动探测并推回 env_b 在线状态
  await waitUntil(
    () => wsMsgs.some(
      (m) => m.channel === "envs" && m.data?.envs?.some((e) => e.name === "env_b" && e.ok),
    ),
    { label: "auto-probe env_b on ws subscribe" },
  );

  // 发送一轮消息并检查单 WS 收到实时对话快照
  await api("POST", `/api/conversations/${convA}/messages`, { content: "hello-ws" });
  await waitUntil(
    () =>
      wsMsgs.some(
        (m) =>
          m.channel === `conv:${convA}` &&
          m.data?.entries?.some((e) => e.kind === "assistant" && (e.text ?? "").includes("echo: hello-ws")),
      ),
    { label: "WS conv snapshot update" },
  );

  // ── 5. Agent 自主调用 ask_peer（按会话 id 精确投递）挂起与唤醒 ──────────────
  const convB = await createEnvConversation(harness, index, {
    env: "env_b", cwd: dirB, model: { provider: "faux", modelId: faux.models[0].id }, title: "B",
  });
  askPeerTargetConvId = Number(convB.id);
  enableAskPeerScenario = true;
  await api("POST", `/api/conversations/${convA}/messages`, { content: "USE_ASK_PEER" });

  await waitUntil(
    () =>
      wsMsgs.some(
        (m) =>
          m.channel === `conv:${convA}` &&
          m.data?.entries?.some(
            (e) => e.kind === "assistant" && (e.text ?? "").includes("A_RESUMED_WITH:") && (e.text ?? "").includes("PONG_FROM_B"),
          ),
      ),
    { timeoutMs: 20_000, label: "ask_peer park & wake" },
  );
  const asksSnap = await waitUntil(async () => {
    const snap = await harness.snapshot(AsksDoc, CONTEXT);
    return Object.values(snap?.items ?? {}).find((a) => a.source === "agent-tool" && a.status === "answered") ?? null;
  }, { label: "ask_peer recorded in AsksDoc" });
  // targetEnv 未传，由会话所属环境推导
  assert.equal(asksSnap.kind, "intercom");
  assert.equal(asksSnap.deliveryMode, "ask");
  assert.equal(asksSnap.toEnv, "env_b");
  assert.equal(asksSnap.toConversationId, Number(convB.id));
  assert.ok(asksSnap.answer.includes("PONG_FROM_B"));
  const convBEntries = await api("GET", `/api/conversations/${convB.id}/entries`);
  assert.ok(convBEntries.json.entries.some((e) => e.kind === "intercom" && e.data?.mode === "ask" && e.data?.fromConversationId === convA));
  enableAskPeerScenario = false;

  // ── 5b. 同环境不同会话互问（按会话粒度，不按环境拦截）────────────────────
  const { askPeerSync } = await import("../src/intercom.mjs");
  const selfAsk = await askPeerSync(
    { harness, index, cfg: loadedCfg, models, ctx: CONTEXT },
    { fromConversationId: Number(convA), to: `#${convA}`, message: "self?" },
  );
  assert.equal(selfAsk.ok, false, "不能向自己所在会话提问");
  assert.match(selfAsk.error, /自己/);

  // 此时 env_a 只有 convA 一条会话：只传 targetEnv 必须直接报错，不能自动新建空白会话
  const countBefore = index.forEnv("env_a").length;
  assert.equal(countBefore, 1);
  enableSameEnvNoOtherScenario = true;
  await api("POST", `/api/conversations/${convA}/messages`, { content: "USE_ASK_PEER_SAME_ENV_NONE" });
  await waitUntil(
    () =>
      wsMsgs.some(
        (m) =>
          m.channel === `conv:${convA}` &&
          m.data?.entries?.some(
            (e) => e.kind === "assistant" && (e.text ?? "").includes("SAME_ENV_NONE_ERR:") && (e.text ?? "").includes("没有其他会话"),
          ),
      ),
    { timeoutMs: 20_000, label: "same-env ask_peer without other session fails cleanly" },
  );
  assert.equal(index.forEnv("env_a").length, 1, "同环境无其他会话时不得静默新建会话");
  enableSameEnvNoOtherScenario = false;

  const convA2 = await createEnvConversation(harness, index, {
    env: "env_a", cwd: dirA, model: { provider: "faux", modelId: faux.models[0].id }, title: "A2",
  });
  askPeerSameEnvTargetConvId = Number(convA2.id);
  enableSameEnvAskScenario = true;
  await api("POST", `/api/conversations/${convA}/messages`, { content: "USE_ASK_PEER_SAME_ENV" });
  await waitUntil(
    () =>
      wsMsgs.some(
        (m) =>
        m.channel === `conv:${convA}` &&
          m.data?.entries?.some(
            (e) => e.kind === "assistant" && (e.text ?? "").includes("A_SAME_RESUMED_WITH:") && (e.text ?? "").includes("PONG_FROM_A2"),
          ),
      ),
    { timeoutMs: 20_000, label: "same-env ask_peer park & wake" },
  );
  const sameEnvAsk = await waitUntil(async () => {
    const snap = await harness.snapshot(AsksDoc, CONTEXT);
    return Object.values(snap?.items ?? {}).find((a) => a.status === "answered" && a.toConversationId === Number(convA2.id)) ?? null;
  }, { label: "same-env ask recorded in AsksDoc" });
  assert.equal(sameEnvAsk.fromEnv, "env_a");
  assert.equal(sameEnvAsk.toEnv, "env_a");
  assert.equal(sameEnvAsk.fromConversationId, Number(convA));
  enableSameEnvAskScenario = false;

  // ── 6. 条目分页拉取 ──────────────────────────────────────────────────────
  const convSnap = await waitUntil(() => {
    const hit = wsMsgs.filter((m) => m.channel === `conv:${convA}`).pop();
    return hit?.data?.entries?.length >= 3 ? hit.data : null;
  }, { label: "convA entries accumulated" });
  const latestId = convSnap.entries[convSnap.entries.length - 1].id;
  const olderRes = await api("GET", `/api/conversations/${convA}/entries?before=${latestId - 1}&limit=2`);
  assert.equal(olderRes.status, 200);
  assert.equal(olderRes.json.ok, true);
  assert.ok(olderRes.json.entries.length >= 1 && olderRes.json.entries.length <= 2);

  // ── 7. 默认标题的会话：首条消息自动起名，之后不再改 ─────────────────────────
  const convC = await createEnvConversation(harness, index, {
    env: "env_a", cwd: dirA, model: { provider: "faux", modelId: faux.models[0].id },
  });
  const convCId = Number(convC.id);
  assert.equal(index.get(convCId).title, `env_a:${dirA}`, "默认标题应为 env:cwd");
  const titled = await api("POST", `/api/conversations/${convCId}/messages`, { content: "检查 redis 的 maxmemory 配置\n第二行不进标题" });
  assert.equal(titled.status, 202);
  assert.equal(titled.json.title, "检查 redis 的 maxmemory 配置");
  assert.equal(index.get(convCId).title, "检查 redis 的 maxmemory 配置");
  const again = await api("POST", `/api/conversations/${convCId}/messages`, { content: "第二条消息不应再改标题" });
  assert.equal(again.json.title, undefined, "已有标题的会话不再自动起名");
  assert.equal(index.get(convCId).title, "检查 redis 的 maxmemory 配置");

  // ── 8. 三级目录管理：目录级模型继承 + 远端 AGENTS/Skills 发现 + read_skill + 推送安装 ──
  const wsDir = join(dir, "work-ws");
  mkdirSync(join(wsDir, ".agents", "skills", "remote-check"), { recursive: true });
  writeFileSync(join(wsDir, "AGENTS.md"), "Project rule: WORKSPACE_AGENTS_RULE_XYZ\n", "utf8");
  writeFileSync(
    join(wsDir, ".agents", "skills", "remote-check", "SKILL.md"),
    "---\nname: remote-check\ndescription: Remote directory verification playbook\n---\n\nCheck remote status.\n",
    "utf8",
  );

  const wsSave = await api("POST", "/api/environments/env_a/workspaces", {
    cwd: wsDir,
    name: "核心服务",
    model: { provider: "faux", modelId: faux.models[0].id },
    thinkingLevel: "high",
    skills: ["local-helper"],
  });
  assert.equal(wsSave.status, 200);
  assert.ok(wsSave.json.workspaces.some((w) => w.cwd === wsDir && w.thinkingLevel === "high"));

  const createdWsDir = join(dir, "created-ws", "nested");
  assert.equal(existsSync(createdWsDir), false);
  const wsCreateDir = await api("POST", "/api/environments/env_a/workspaces", {
    cwd: createdWsDir,
    name: "新建目录",
    createIfMissing: true,
  });
  assert.equal(wsCreateDir.status, 200);
  assert.equal(existsSync(createdWsDir), true, "createIfMissing=true 应在环境内自动创建嵌套目录");
  assert.ok(wsCreateDir.json.workspaces.some((w) => w.cwd === wsDir));
  assert.ok(wsCreateDir.json.workspaces.some((w) => w.cwd === createdWsDir && w.name === "新建目录"));
  const wsDelCreated = await api("DELETE", `/api/environments/env_a/workspaces?cwd=${encodeURIComponent(createdWsDir)}`);
  assert.equal(wsDelCreated.status, 200);
  assert.equal(wsDelCreated.json.workspaces.some((w) => w.cwd === createdWsDir), false);

  const wsSkillsRes = await api("GET", `/api/environments/env_a/workspace-skills?cwd=${encodeURIComponent(wsDir)}&refresh=1`);
  assert.equal(wsSkillsRes.status, 200);
  assert.ok(wsSkillsRes.json.agentsMd.includes("WORKSPACE_AGENTS_RULE_XYZ"));
  assert.ok(wsSkillsRes.json.remoteSkills.some((s) => s.name === "remote-check"));
  assert.ok(wsSkillsRes.json.localSkills.some((s) => s.name === "local-helper" && s.hasScripts));

  const wsConvCreate = await api("POST", "/api/conversations", { env: "env_a", cwd: wsDir, title: "目录级会话" });
  assert.equal(wsConvCreate.status, 200);
  const wsConvId = wsConvCreate.json.conversationId;
  ws.send(JSON.stringify({ type: "sub", channel: `conv:${wsConvId}` }));

  await waitUntil(
    () => wsMsgs.some((m) => m.channel === `conv:${wsConvId}` && m.data?.agent?.thinkingLevel === "high"),
    { label: "workspace thinkingLevel inherited" },
  );

  enableReadSkillScenario = true;
  await api("POST", `/api/conversations/${wsConvId}/messages`, { content: "USE_READ_SKILL" });
  await waitUntil(
    () => wsMsgs.some(
      (m) => m.channel === `conv:${wsConvId}` && m.data?.entries?.some(
        (e) => e.kind === "assistant" && (e.text ?? "").includes("SKILL_LOADED agents=true remote=true body=true"),
      ),
    ),
    { timeoutMs: 15_000, label: "workspace AGENTS.md + remote skill + read_skill tool" },
  );
  enableReadSkillScenario = false;

  // 一键将本地个人 Skill 推送安装到目标目录 .agents/skills/ 并校验 scripts/ 同步过去
  const pushSkillRes = await api("POST", "/api/environments/env_a/workspace-skills/install", {
    cwd: wsDir,
    name: "local-helper",
    fromLocal: "local-helper",
  });
  assert.equal(pushSkillRes.status, 200);
  assert.ok(pushSkillRes.json.path.endsWith("/.agents/skills/local-helper/SKILL.md"));
  const pushedList = await api("GET", `/api/fs/env_a/list?path=${encodeURIComponent(join(wsDir, ".agents", "skills", "local-helper", "scripts"))}`);
  assert.equal(pushedList.status, 200);
  assert.ok(pushedList.json.entries.some((e) => e.name === "run.sh"));

  ws.close();
  console.log("✅ test/v2-e2e.mjs 全部 8 项端到端验证通过");
} finally {
  if (svc) await svc.close();
  if (harness) await harness.close(CONTEXT);
  if (envs) await envs.closeAll();
  rmSync(dir, { recursive: true, force: true });
}
