#!/usr/bin/env node
/**
 * 单元测试与回归测试（无网络 / 无 loopback 监听依赖，可在沙箱内稳定运行）。
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createJiti } from "jiti";

import { assertVersionLockstep } from "../src/bootstrap.mjs";
import {
  BUNDLED_PROVIDER_PACKAGES,
  discoverExtensionEntries,
  loadInstalledPiExtensions,
} from "../src/providers.mjs";
import { computeChainDepth, resolvePeerTarget, wouldCycle } from "../src/intercom.mjs";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-foreman-unit-")));

try {
  // ── 1. 版本锁步仅校验 5 个核心 @earendil-works 包（不再依赖 pi-coding-agent）──
  const lockstep = assertVersionLockstep();
  assert.equal(lockstep.ok, true, `版本锁步应通过: ${JSON.stringify(lockstep.found)}`);
  assert.equal(lockstep.found.length, 5);
  assert.equal(
    lockstep.found.some((f) => f.pkg === "@earendil-works/pi-coding-agent"),
    false,
    "不应再把 @earendil-works/pi-coding-agent 作为运行时锁步依赖",
  );

  // ── 2. discoverExtensionEntries：内置 pi-cannbot + 显式 providerExtensions（不扫描 ~/.pi/agent）──
  const agentDir = join(tmpRoot, "agent");
  const cwd = join(tmpRoot, "project");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });

  const autoExt = join(agentDir, "extensions", "auto-ext.js");
  const localExt = join(agentDir, "local-ext.mjs");
  const projectAutoExt = join(cwd, ".pi", "extensions", "untrusted.js");
  const projectLocalExt = join(cwd, "project-local.mjs");
  const relProviderExt = join(cwd, "custom", "rel-provider.mjs");
  mkdirSync(join(cwd, "custom"), { recursive: true });

  for (const f of [autoExt, localExt, projectAutoExt, projectLocalExt, relProviderExt]) {
    writeFileSync(f, "export default function () {}\n", "utf8");
  }

  writeFileSync(
    join(agentDir, "settings.json"),
    "{ invalid json that should be ignored",
    "utf8",
  );
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ extensions: ["../project-local.mjs"] }),
    "utf8",
  );

  const emptyAgentDir = join(tmpRoot, "empty-agent");
  mkdirSync(emptyAgentDir, { recursive: true });
  const discovered = await discoverExtensionEntries(
    { providerExtensions: ["./custom/rel-provider.mjs", "./missing-ext.mjs"] },
    { cwd, agentDir },
  );
  const byLabel = new Map(discovered.entries.map((e) => [e.entry, e.label]));
  assert.ok(
    discovered.entries.some((e) => e.label === BUNDLED_PROVIDER_PACKAGES[0]),
    "应默认发现内置绑定的 pi-cannbot",
  );
  assert.equal(byLabel.has(autoExt), false, "不应再自动发现 ~/.pi/agent/extensions");
  assert.equal(byLabel.has(localExt), false, "不应再读取 settings.json 本地扩展");
  assert.equal(byLabel.has(projectAutoExt), false, "不应加载项目目录自动扩展");
  assert.equal(byLabel.has(projectLocalExt), false, "不应加载项目 settings 扩展");
  assert.equal(byLabel.get(relProviderExt), "rel-provider.mjs", "providerExtensions 应基于传入 cwd 解析");
  assert.ok(
    discovered.errors.some((e) => e.includes("./missing-ext.mjs")),
    "缺失的 providerExtensions 应记录到 errors",
  );
  assert.equal(
    discovered.errors.some((e) => e.includes("settings.json")),
    false,
    "不读取 settings.json，也不会被损坏的 settings.json 阻断",
  );

  // ── 3. loadInstalledPiExtensions：加载内置 pi-cannbot + Proxy API shim + 静音噪音 ──
  const fullExtFile = join(cwd, "custom", "full-pi-ext.mjs");
  writeFileSync(
    fullExtFile,
    `import { isModelType } from "@earendil-works/pi-ai";
    import { openAICompletionsApi } from "@earendil-works/pi-ai/compat";
    export default function (pi) {
      console.warn("[noisy-ext] test warning");
      if (typeof isModelType !== "function" || typeof openAICompletionsApi !== "function") {
        throw new Error("missing pi-ai runtime exports");
      }
      pi.registerMcpServer("demo-mcp", { command: "echo" });
      pi.registerVirtualModel({ id: "v1", provider: "demo" });
      pi.getSettings();
      pi.registerProvider("pi-view-mock", {
        name: "Pi View Mock",
        baseUrl: "http://127.0.0.1:9998/v1",
        api: "openai-completions",
        getModels: () => [{
          id: "m1", name: "M1", api: "openai-completions", provider: "pi-view-mock",
          baseUrl: "http://127.0.0.1:9998/v1", reasoning: false, input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 16000, maxTokens: 2048,
        }],
      });
    }\n`,
    "utf8",
  );
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const models = createModels();
  const prevDebug = process.env.PI_FOREMAN_DEBUG;
  delete process.env.PI_FOREMAN_DEBUG;
  const capturedWarns = [];
  const origWarn = console.warn;
  console.warn = (...a) => capturedWarns.push(a.join(" "));
  let loadedExt;
  try {
    loadedExt = await loadInstalledPiExtensions(
      models,
      { providerExtensions: [fullExtFile] },
      { cwd, agentDir: emptyAgentDir },
    );
  } finally {
    console.warn = origWarn;
    if (prevDebug !== undefined) process.env.PI_FOREMAN_DEBUG = prevDebug;
  }
  assert.deepEqual(loadedExt.errors, [], `加载 pi-cannbot 与显式扩展不应报错: ${loadedExt.errors.join("; ")}`);
  assert.ok(models.getProvider("cannbot"), "应直接从内置依赖加载 pi-cannbot 并注册 cannbot provider");
  assert.ok(models.getProvider("pi-view-mock"), "应成功注册显式 Provider 扩展");
  assert.equal(capturedWarns.length, 0, "未开启 PI_FOREMAN_DEBUG 时应屏蔽扩展控制台噪音");

  // ── 5. 多路扇入防环 & 限深 ───────────────────────────────────────────────
  const fanInAsks = [
    { fromConversationId: 1, toConversationId: 3, status: "waiting" }, // A -> C
    { fromConversationId: 2, toConversationId: 3, status: "waiting" }, // B -> C
    { fromConversationId: 4, toConversationId: 2, status: "waiting" }, // D -> B
  ];
  assert.equal(wouldCycle(fanInAsks, 3, 2), true, "多路扇入时 C -> B 应判环");
  assert.equal(wouldCycle(fanInAsks, 3, 1), true, "多路扇入时 C -> A 应判环");
  assert.equal(wouldCycle(fanInAsks, 3, 4), true, "间接上游 C -> D 应判环");
  assert.equal(wouldCycle(fanInAsks, 3, 5), false, "无关节点 C -> E 不应误判环");
  assert.equal(computeChainDepth(fanInAsks, 3), 2, "应取所有分支中最长上游深度 D -> B -> C = 2");

  // ── 6. 前端 mentions.ts 渐进消歧 ─────────────────────────────────────────
  const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
  const mentions = await jiti.import(resolve("web/src/chat/mentions.ts"));
  const { expandMentions, formatMentionToken, mentionableSessions, resolveMention } = mentions;

  const mentionable = mentionableSessions([
    { conversationId: 1, env: "local", title: "self", named: true },
    { conversationId: 2, env: "local", title: "当前会话能调用pi-web-access吗?" },
    { conversationId: 3, env: "local", title: "auto-only", named: false },
    { conversationId: 4, env: "local", title: "db", named: true, cwd: "/work/app" },
  ], 1);
  assert.deepEqual(mentionable.map((m) => m.conversationId), [4], "未 /name 显式命名的会话不应出现在 @ 列表");

  const sessions = [
    { conversationId: 10, env: "local", title: "db", cwd: "/work/app" },
    { conversationId: 11, env: "local", title: "dev", cwd: "/work/frontend" },
    { conversationId: 12, env: "local", title: "dev", cwd: "/work/backend" },
    { conversationId: 13, env: "staging", title: "dev", cwd: "/srv/api" },
    { conversationId: 14, env: "staging", title: "ops", cwd: "/srv/ops" },
    { conversationId: 15, env: "prod", title: "ops", cwd: "/srv/ops" },
    { conversationId: 16, env: "local", title: "why?", cwd: "/work/app" },
  ];

  assert.equal(formatMentionToken(sessions[0], sessions), "@db");
  assert.equal(formatMentionToken(sessions[4], sessions), "@staging/ops");
  assert.equal(formatMentionToken(sessions[1], sessions), "@dev#11");
  assert.equal(formatMentionToken(sessions[2], sessions), "@dev#12");
  assert.equal(formatMentionToken(sessions[3], sessions), "@staging/dev");

  assert.equal(resolveMention("db", sessions).target?.conversationId, 10);
  assert.equal(resolveMention("staging/ops", sessions).target?.conversationId, 14);
  assert.equal(resolveMention("staging/dev", sessions).target?.conversationId, 13);
  assert.equal(resolveMention("dev#11", sessions).target?.conversationId, 11);
  assert.equal(resolveMention("dev#12", sessions).target?.conversationId, 12);
  assert.equal(resolveMention("#12", sessions).target?.conversationId, 12);

  const mismatched = resolveMention("other#12", sessions);
  assert.equal(mismatched.ok, false);
  assert.match(mismatched.error, /@dev#12/);

  const ambiguousSameEnv = resolveMention("local/dev", sessions);
  assert.equal(ambiguousSameEnv.ok, false);
  assert.match(ambiguousSameEnv.error, /@dev#11 \(frontend\)/);
  assert.match(ambiguousSameEnv.error, /@dev#12 \(backend\)/);

  const expanded = expandMentions("@dev#12 看下接口", sessions);
  assert.equal(expanded.ok, true);
  assert.equal(expanded.targets[0].conversationId, 12);
  assert.match(expanded.text, /会话 #12/);

  const expandedPunct = expandMentions("@db,请检查", sessions);
  assert.equal(expandedPunct.ok, true);
  assert.equal(expandedPunct.targets[0].conversationId, 10);

  const expandedTitlePunct = expandMentions("@why? 看看", sessions);
  assert.equal(expandedTitlePunct.ok, true);
  assert.equal(expandedTitlePunct.targets[0].conversationId, 16);

  // ── 7. resolvePeerTarget 统一寻址解析（#id / title / env/title / env）─────────
  const fakeCfg = {
    environments: {
      local: { host: "local", runtime: "host", cwd: "/work/app" },
      staging: { host: "local", runtime: "host", cwd: "/srv/api" },
      empty_remote: { host: "local", runtime: "host", cwd: "/srv/empty" },
    },
  };
  const fakeIndex = {
    all: () => [
      { conversationId: 10, env: "local", title: "notebook", cwd: "/work/app", createdAt: 100 },
      { conversationId: 11, env: "local", title: "dev", cwd: "/work/frontend", createdAt: 101 },
      { conversationId: 12, env: "staging", title: "dev", cwd: "/srv/api", createdAt: 102 },
    ],
    forEnv: (e) => fakeIndex.all().filter((c) => c.env === e),
    get: (id) => fakeIndex.all().find((c) => c.conversationId === id),
  };
  assert.equal(resolvePeerTarget({ to: "#10", fromConversationId: 11, fromEnv: "local", cfg: fakeCfg, index: fakeIndex }).conversationId, 10);
  assert.equal(resolvePeerTarget({ to: "notebook", fromConversationId: 11, fromEnv: "local", cfg: fakeCfg, index: fakeIndex }).conversationId, 10);
  assert.equal(resolvePeerTarget({ to: "staging/dev", fromConversationId: 11, fromEnv: "local", cfg: fakeCfg, index: fakeIndex }).conversationId, 12);
  const dupTitle = resolvePeerTarget({ to: "dev", fromConversationId: 10, fromEnv: "local", cfg: fakeCfg, index: fakeIndex });
  assert.equal(dupTitle.ok, false);
  assert.equal(dupTitle.candidates.length, 2);
  const crossEmpty = resolvePeerTarget({ to: "empty_remote", fromConversationId: 10, fromEnv: "local", cfg: fakeCfg, index: fakeIndex });
  assert.equal(crossEmpty.ok, true);
  assert.equal(crossEmpty.needsCreate, true);
  const selfIdTarget = resolvePeerTarget({ to: "#10", fromConversationId: 10, fromEnv: "local", cfg: fakeCfg, index: fakeIndex });
  assert.equal(selfIdTarget.ok, false);

  console.log("unit-regressions.mjs passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
