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
  detectPiRuntimeSkew,
  discoverExtensionEntries,
  loadInstalledPiExtensions,
} from "../src/providers.mjs";
import { computeChainDepth, wouldCycle } from "../src/tasks/peer-tools.mjs";

const tmpRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-foreman-unit-")));

try {
  // ── 1. 版本锁步包含 pi-coding-agent ────────────────────────────────────────
  const lockstep = assertVersionLockstep();
  assert.equal(lockstep.ok, true, `版本锁步应通过: ${JSON.stringify(lockstep.found)}`);
  assert.ok(
    lockstep.found.some((f) => f.pkg === "@earendil-works/pi-coding-agent" && !f.missing),
    "应校验 @earendil-works/pi-coding-agent 版本锁步",
  );

  // ── 2. discoverExtensionEntries 隔离测试 ──────────────────────────────────
  const agentDir = join(tmpRoot, "agent");
  const cwd = join(tmpRoot, "project");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(join(cwd, ".pi", "extensions"), { recursive: true });

  const autoExt = join(agentDir, "extensions", "auto-ext.js");
  const disabledExt = join(agentDir, "extensions", "disabled.js");
  const localExt = join(agentDir, "local-ext.mjs");
  const projectAutoExt = join(cwd, ".pi", "extensions", "untrusted.js");
  const projectLocalExt = join(cwd, "project-local.mjs");
  const relProviderExt = join(cwd, "custom", "rel-provider.mjs");
  mkdirSync(join(cwd, "custom"), { recursive: true });

  for (const f of [autoExt, disabledExt, localExt, projectAutoExt, projectLocalExt, relProviderExt]) {
    writeFileSync(f, "export default function () {}\n", "utf8");
  }

  writeFileSync(
    join(agentDir, "settings.json"),
    JSON.stringify({
      extensions: ["./local-ext.mjs", "-extensions/disabled.js"],
    }),
    "utf8",
  );
  // 未信任项目目录不应被发现
  writeFileSync(
    join(cwd, ".pi", "settings.json"),
    JSON.stringify({ extensions: ["../project-local.mjs"] }),
    "utf8",
  );

  const discovered = await discoverExtensionEntries(
    { providerExtensions: ["./custom/rel-provider.mjs", "./missing-ext.mjs"] },
    { cwd, agentDir },
  );
  const byLabel = new Map(discovered.entries.map((e) => [e.entry, e.label]));
  assert.equal(byLabel.get(autoExt), "extensions/auto-ext.js");
  assert.equal(byLabel.get(localExt), "local-ext.mjs", "settings.json 本地扩展 label 不应退化为 'local'");
  assert.equal(byLabel.has(disabledExt), false, "应遵守 -extensions/disabled.js 禁用覆盖");
  assert.equal(byLabel.has(projectAutoExt), false, "非交互场景不应加载未信任项目目录自动扩展");
  assert.equal(byLabel.has(projectLocalExt), false, "非交互场景不应加载未信任项目 settings 扩展");
  assert.equal(byLabel.get(relProviderExt), "rel-provider.mjs", "providerExtensions 应基于传入 cwd 解析");
  assert.ok(
    discovered.errors.some((e) => e.includes("./missing-ext.mjs")),
    "缺失的 providerExtensions 应记录到 errors",
  );

  // 损坏的 settings.json 应产出告警而不是静默吞掉
  const badAgentDir = join(tmpRoot, "bad-agent");
  mkdirSync(badAgentDir, { recursive: true });
  writeFileSync(join(badAgentDir, "settings.json"), "{ invalid json", "utf8");
  const badDiscovered = await discoverExtensionEntries({}, { cwd, agentDir: badAgentDir });
  assert.ok(
    badDiscovered.errors.some((e) => e.includes("settings.json")),
    "损坏的 settings.json 应通过 settings.drainErrors() 上报告警",
  );

  // ── 3. loadInstalledPiExtensions: pi-ai-extension-view + Proxy API shim + 静音噪音 ──
  const fullExtFile = join(cwd, "custom", "full-pi-ext.mjs");
  writeFileSync(
    fullExtFile,
    `import { Type, StringEnum } from "@earendil-works/pi-ai";
    export default function (pi) {
      console.warn("[noisy-ext] test warning");
      const schema = Type.Object({ mode: StringEnum(["fast", "deep"]) });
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
      if (!schema) throw new Error("missing schema");
    }\n`,
    "utf8",
  );
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const models = createModels();
  const emptyAgentDir = join(tmpRoot, "empty-agent");
  mkdirSync(emptyAgentDir, { recursive: true });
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
  assert.deepEqual(loadedExt.errors, [], `加载完整 Pi 扩展不应报错: ${loadedExt.errors.join("; ")}`);
  assert.ok(models.getProvider("pi-view-mock"), "应成功注册 Provider");
  assert.equal(capturedWarns.length, 0, "未开启 PI_FOREMAN_DEBUG 时应屏蔽扩展控制台噪音");

  // ── 4. detectPiRuntimeSkew ───────────────────────────────────────────────
  const absentSkew = detectPiRuntimeSkew(emptyAgentDir);
  assert.equal(absentSkew.installed, null);
  assert.ok(absentSkew.bundled, "应读取内置 pi-coding-agent 版本");
  assert.equal(absentSkew.skewed, false);

  const curAgentDir = join(tmpRoot, "skew-cur");
  mkdirSync(join(curAgentDir, "install", "releases", "99.0.0"), { recursive: true });
  mkdirSync(join(curAgentDir, "install", "releases", absentSkew.bundled), { recursive: true });
  writeFileSync(join(curAgentDir, "install", "current-version"), `${absentSkew.bundled}\n`, "utf8");
  const matchSkew = detectPiRuntimeSkew(curAgentDir);
  assert.equal(matchSkew.installed, absentSkew.bundled, "应优先读取 install/current-version");
  assert.equal(matchSkew.skewed, false);

  const preAgentDir = join(tmpRoot, "skew-pre");
  mkdirSync(join(preAgentDir, "install", "releases", "1.6.1-rc.1"), { recursive: true });
  mkdirSync(join(preAgentDir, "install", "releases", "1.6.0"), { recursive: true });
  const preSkew = detectPiRuntimeSkew(preAgentDir);
  assert.equal(preSkew.installed, "1.6.1-rc.1");
  assert.equal(preSkew.skewed, true);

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

  console.log("unit-regressions.mjs passed");
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}
