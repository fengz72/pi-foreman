#!/usr/bin/env node
/**
 * test/intercom.mjs
 * 会话间通信（intercom）端到端测试（零外网依赖）：
 *   1. intercom(action="roster") 与 GET /api/intercom/roster 实时在线状态
 *   2. intercom(action="send", delivery="followUp") 非阻塞派发 + foreman.intercom 自定义条目投影
 *   3. intercom(action="send", delivery="silent") 零唤醒写入上下文 + 下次发言可见
 *   4. intercom(action="send", delivery="steer") 空闲拒绝（target_idle）+ 运行中纠偏
 *   5. intercom(action="ask") 阻塞问答 + inbox 查询 + 防环（A→B→A）+ 限深（maxDepth）
 *   6. intercom(action="cancel") & POST /api/intercom/cancel 撤回排队消息
 *   7. WS asks:<convId> 实时推送
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

const dir = mkdtempSync(join(tmpdir(), "pi-foreman-intercom-"));
const dirA = join(dir, "work-a");
const dirB = join(dir, "work-b");
mkdirSync(dirA, { recursive: true });
mkdirSync(dirB, { recursive: true });

process.env.PI_FOREMAN_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "pi-agent");

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const { loadConfig, saveConfig } = await import("../src/config.mjs");
const { buildModels } = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, createEnvConversation, openFleet } = await import("../src/harness.mjs");
const { startServer } = await import("../src/server.mjs");
const { AsksDoc } = await import("../src/docs.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(pred, { timeoutMs = 15_000, intervalMs = 40, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await pred();
    if (val) return val;
    await sleep(intervalMs);
  }
  throw new Error(`waitUntil timeout (${timeoutMs}ms): ${label}`);
}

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

const cfg = {
  version: 2,
  ssh: { program: null, configFile: null },
  proxy: { http: null, https: null, noProxy: null },
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providerExtensions: [],
  peer: { allowAgentTool: true, maxDepth: 2 },
  harness: { settings: null },
  hosts: { local: { type: "local" } },
  environments: {
    env_a: { host: "local", runtime: "host", cwd: dirA, description: "Alpha env" },
    env_b: { host: "local", runtime: "host", cwd: dirB, description: "Beta env" },
  },
};
saveConfig(cfg, dir);
const loadedCfg = loadConfig(dir);

const { models, faux } = await buildModels(loadedCfg, { fauxOnly: true });
loadedCfg.defaultModel = { provider: "faux", modelId: faux.models[0].id };

const textOfMsg = (m) => {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
  }
  return "";
};

const extractMyConvId = (sys) => {
  const m = /Your current session is #(\d+)/.exec(sys);
  return m ? Number(m[1]) : null;
};

let rosterTargetId = null;
let sendFollowTargetId = null;
let silentTargetId = null;
let idleSteerTargetId = null;
let busyGate = null;
let convCallCounts = new Map();
let transcriptSnapshots = new Map();

// Cycle & maxDepth hooks
let cycleConvA = null;
let cycleConvB = null;
let depthConvB = null;
let depthConvC = null;
let depthConvD = null;

const factoryFn = async (transcript) => {
  faux.appendResponses([factoryFn]);
  const msgs = transcript.messages ?? [];
  const sys = [
    transcript.systemPrompt ?? "",
    ...msgs.filter((m) => m.role === "system").map((m) => Object.values(m.sections ?? {}).filter(Boolean).join("\n")),
  ].join("\n");
  const myId = extractMyConvId(sys);
  if (myId !== null) {
    convCallCounts.set(myId, (convCallCounts.get(myId) ?? 0) + 1);
    transcriptSnapshots.set(myId, msgs);
  }

  const nonSys = msgs.filter((m) => m.role !== "system");
  const last = nonSys[nonSys.length - 1];
  const lastText = textOfMsg(last);
  const lastUser = [...nonSys].reverse().find((m) => m.role === "user");
  const lastUserText = textOfMsg(lastUser);

  // 1. Roster
  if (last?.role === "user" && lastText.includes("DO_ROSTER")) {
    return fauxAssistantMessage([fauxToolCall("intercom", { action: "roster" })], { stopReason: "toolUse" });
  }
  if (last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("DO_ROSTER")) {
    return fauxAssistantMessage(`ROSTER_OK:${lastText}`);
  }

  // 2. followUp send
  if (last?.role === "user" && lastText.includes("DO_SEND_FOLLOWUP")) {
    return fauxAssistantMessage([
      fauxToolCall("intercom", { action: "send", to: `#${sendFollowTargetId}`, message: "ASYNC_TASK_FOR_YOU", delivery: "followUp" }),
    ], { stopReason: "toolUse" });
  }
  if (last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("DO_SEND_FOLLOWUP")) {
    return fauxAssistantMessage(`SEND_FOLLOWUP_ACK:${lastText}`);
  }
  if (last?.role === "user" && lastText.includes("ASYNC_TASK_FOR_YOU")) {
    return fauxAssistantMessage("ASYNC_TASK_EXECUTED");
  }

  // 3. silent send
  if (last?.role === "user" && lastText.includes("DO_SEND_SILENT")) {
    return fauxAssistantMessage([
      fauxToolCall("intercom", { action: "send", to: `#${silentTargetId}`, message: "SILENT_CONTEXT_FACT_991", delivery: "silent" }),
    ], { stopReason: "toolUse" });
  }
  if (last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("DO_SEND_SILENT")) {
    return fauxAssistantMessage(`SEND_SILENT_ACK:${lastText}`);
  }
  if (last?.role === "user" && lastText.includes("CHECK_CONTEXT_AFTER_SILENT")) {
    const sawNote = msgs.some((m) => textOfMsg(m).includes("SILENT_CONTEXT_FACT_991"));
    return fauxAssistantMessage(`SAW_SILENT_NOTE=${sawNote}`);
  }

  // 4. steer on idle fails
  if (last?.role === "user" && lastText.includes("DO_STEER_IDLE")) {
    return fauxAssistantMessage([
      fauxToolCall("intercom", { action: "send", to: `#${idleSteerTargetId}`, message: "STEER_SHOULD_FAIL", delivery: "steer" }),
    ], { stopReason: "toolUse" });
  }
  if (last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("DO_STEER_IDLE")) {
    return fauxAssistantMessage(`STEER_IDLE_RES:err=${last.isError === true}:${lastText}`);
  }

  // 4b. Gated busy conversation (for steer & cancel & roster live state)
  if (last?.role === "user" && lastText.includes("HOLD_BUSY") && busyGate) {
    await busyGate.promise;
    return fauxAssistantMessage("BUSY_RUN_FINISHED");
  }
  if (last?.role === "user" && lastText.includes("MID_RUN_STEER_TEXT")) {
    return fauxAssistantMessage("HANDLED_MID_RUN_STEER");
  }

  // 5. Cycle detection A -> B -> A
  if (myId === cycleConvA && last?.role === "user" && lastText.includes("START_CYCLE")) {
    return fauxAssistantMessage([fauxToolCall("intercom", { action: "ask", to: `#${cycleConvB}`, message: "CYCLE_STEP_1" })], { stopReason: "toolUse" });
  }
  if (myId === cycleConvB && last?.role === "user" && lastText.includes("CYCLE_STEP_1")) {
    return fauxAssistantMessage([fauxToolCall("intercom", { action: "ask", to: `#${cycleConvA}`, message: "CYCLE_BACK_TO_A" })], { stopReason: "toolUse" });
  }
  if (myId === cycleConvB && last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("CYCLE_STEP_1")) {
    return fauxAssistantMessage(`B_AFTER_CYCLE_ERR:${last.isError === true}:${lastText}`);
  }
  if (myId === cycleConvA && last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("START_CYCLE")) {
    return fauxAssistantMessage(`A_CYCLE_DONE:${lastText}`);
  }

  // 5b. Depth limit A -> B -> C -> D (maxDepth=2 triggers at C asking D)
  if (myId === cycleConvA && last?.role === "user" && lastText.includes("START_DEPTH")) {
    return fauxAssistantMessage([fauxToolCall("intercom", { action: "ask", to: `#${depthConvB}`, message: "DEPTH_1" })], { stopReason: "toolUse" });
  }
  if (myId === depthConvB && last?.role === "user" && lastText.includes("DEPTH_1")) {
    return fauxAssistantMessage([fauxToolCall("intercom", { action: "ask", to: `#${depthConvC}`, message: "DEPTH_2" })], { stopReason: "toolUse" });
  }
  if (myId === depthConvC && last?.role === "user" && lastText.includes("DEPTH_2")) {
    return fauxAssistantMessage([fauxToolCall("intercom", { action: "ask", to: `#${depthConvD}`, message: "DEPTH_3_BLOCKED" })], { stopReason: "toolUse" });
  }
  if (myId === depthConvC && last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("DEPTH_2")) {
    return fauxAssistantMessage(`C_DEPTH_ERR:${last.isError === true}:${lastText}`);
  }
  if (myId === depthConvB && last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("DEPTH_1")) {
    return fauxAssistantMessage(`B_DEPTH_DONE:${lastText}`);
  }
  if (myId === cycleConvA && last?.role === "toolResult" && last.toolName === "intercom" && lastUserText.includes("START_DEPTH")) {
    return fauxAssistantMessage(`A_DEPTH_DONE:${lastText}`);
  }

  return fauxAssistantMessage(`ECHO:${lastText.slice(0, 60)}`);
};

faux.setResponses([factoryFn]);

const envs = new EnvManager(loadedCfg, dir);
const { harness, index, hostMcp } = await openFleet({ cfg: loadedCfg, dir, envs, models, enableHostMcp: false });
const svc = await startServer({
  cfg: loadedCfg, dir, envs, harness, index, models, hostMcp,
  authToken: "intercom-test-token",
  host: "127.0.0.1",
  port: 0,
});
const { origin } = svc;

async function api(method, path, body) {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

const ws = new WebSocket(`${origin.replace("http", "ws")}/api/ws`);
const wsEvents = [];
ws.on("message", (raw) => {
  try { wsEvents.push(JSON.parse(String(raw))); } catch { /* ignore */ }
});
await new Promise((resolve, reject) => {
  ws.once("open", resolve);
  ws.once("error", reject);
});

const modelRef = { provider: "faux", modelId: faux.models[0].id };
const cA = await createEnvConversation(harness, index, { env: "env_a", cwd: dirA, model: modelRef, title: "alpha", named: true });
const cB = await createEnvConversation(harness, index, { env: "env_b", cwd: dirB, model: modelRef, title: "notebook", named: true });
const cSilent = await createEnvConversation(harness, index, { env: "env_b", cwd: dirB, model: modelRef, title: "silent-notes", named: true });
const cC = await createEnvConversation(harness, index, { env: "env_a", cwd: dirA, model: modelRef, title: "charlie", named: true });
const cD = await createEnvConversation(harness, index, { env: "env_b", cwd: dirB, model: modelRef, title: "delta", named: true });

const idA = Number(cA.id);
const idB = Number(cB.id);
const idSilent = Number(cSilent.id);
rosterTargetId = idB;
sendFollowTargetId = idB;
silentTargetId = idSilent;
idleSteerTargetId = idB;
cycleConvA = idA;
cycleConvB = idB;
depthConvB = idB;
depthConvC = Number(cC.id);
depthConvD = Number(cD.id);

ws.send(JSON.stringify({ type: "sub", channel: `asks:${idA}` }));

try {
  await section("1. intercom(action='roster') 与 GET /api/intercom/roster 实时在线状态", async () => {
    await api("POST", `/api/conversations/${idA}/messages`, { content: "DO_ROSTER" });
    const doneA = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idA}/entries`);
      return r.json.entries.find((e) => e.kind === "assistant" && (e.text ?? "").includes("ROSTER_OK:"));
    }, { label: "roster response in A" });
    const parsed = JSON.parse(doneA.text.slice(doneA.text.indexOf("{")));
    assert.ok(Array.isArray(parsed.sessions) && parsed.sessions.length >= 5);
    const selfRow = parsed.sessions.find((s) => s.conversationId === idA);
    assert.equal(selfRow.isSelf, true);
    const bRow = parsed.sessions.find((s) => s.conversationId === idB);
    assert.equal(bRow.title, "notebook");
    assert.equal(bRow.state, "idle");

    const httpRoster = await api("GET", `/api/intercom/roster?selfId=${idA}`);
    assert.equal(httpRoster.status, 200);
    assert.equal(httpRoster.json.ok, true);
    assert.ok(httpRoster.json.sessions.some((s) => s.conversationId === idB));
  });

  await section("2. intercom(action='send', delivery='followUp') 非阻塞派发与自定义条目投影", async () => {
    await api("POST", `/api/conversations/${idA}/messages`, { content: "DO_SEND_FOLLOWUP" });
    await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idA}/entries`);
      return r.json.entries.some((e) => e.kind === "assistant" && (e.text ?? "").includes("SEND_FOLLOWUP_ACK:"));
    }, { label: "sender A gets non-blocking ack" });

    const bExecuted = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idB}/entries`);
      return r.json.entries.some((e) => e.kind === "assistant" && (e.text ?? "").includes("ASYNC_TASK_EXECUTED"));
    }, { label: "target B executed followUp" });
    assert.ok(bExecuted);

    const rB = await api("GET", `/api/conversations/${idB}/entries`);
    const intercomEntry = rB.json.entries.find((e) => e.kind === "intercom" && e.data?.mode === "followUp");
    assert.ok(intercomEntry, "目标会话应写入 foreman.intercom 自定义条目并投影为 kind='intercom'");
    assert.equal(intercomEntry.data.fromConversationId, idA);
    assert.equal(intercomEntry.data.body, "ASYNC_TASK_FOR_YOU");
  });

  await section("3. intercom(action='send', delivery='silent') 零唤醒写入且下轮可见", async () => {
    const callsBefore = convCallCounts.get(idSilent) ?? 0;
    assert.equal(callsBefore, 0);

    await api("POST", `/api/conversations/${idA}/messages`, { content: "DO_SEND_SILENT" });
    await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idA}/entries`);
      return r.json.entries.some((e) => e.kind === "assistant" && (e.text ?? "").includes("SEND_SILENT_ACK:"));
    }, { label: "sender A gets silent ack" });

    const noteEntry = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idSilent}/entries`);
      return r.json.entries.find((e) => e.kind === "intercom" && e.data?.mode === "silent");
    }, { label: "silent note written to target transcript" });
    assert.equal(noteEntry.rawKind, "foreman.intercom.note");
    assert.equal(noteEntry.data.body, "SILENT_CONTEXT_FACT_991");

    await sleep(150);
    assert.equal(convCallCounts.get(idSilent) ?? 0, 0, "silent 投递不得唤醒空闲目标或消耗模型请求");

    // 下一轮人类向 cSilent 提问时，模型上下文里能看见刚才静默写入的笔记
    await api("POST", `/api/conversations/${idSilent}/messages`, { content: "CHECK_CONTEXT_AFTER_SILENT" });
    const silentCheck = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idSilent}/entries`);
      return r.json.entries.find((e) => e.kind === "assistant" && (e.text ?? "").includes("SAW_SILENT_NOTE="));
    }, { label: "silent note visible on next turn" });
    assert.equal(silentCheck.text, "SAW_SILENT_NOTE=true");
  });

  await section("4. intercom(action='send', delivery='steer') 空闲拒绝 + 运行中纠偏", async () => {
    await api("POST", `/api/conversations/${idA}/messages`, { content: "DO_STEER_IDLE" });
    const idleRes = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idA}/entries`);
      return r.json.entries.find((e) => e.kind === "assistant" && (e.text ?? "").includes("STEER_IDLE_RES:"));
    }, { label: "steer on idle rejected" });
    assert.match(idleRes.text, /err=true/);
    assert.match(idleRes.text, /空闲/);

    // 构造运行中的目标会话 B（通过 gate 挂住其 LLM 调用）
    let release;
    busyGate = { promise: new Promise((r) => { release = r; }) };
    await api("POST", `/api/conversations/${idB}/messages`, { content: "HOLD_BUSY" });
    await waitUntil(async () => {
      const r = await api("GET", "/api/intercom/roster");
      return r.json.sessions.find((s) => s.conversationId === idB)?.state !== "idle";
    }, { label: "target B becomes running" });

    const steerRes = await api("POST", "/api/intercom/send", {
      fromConversationId: idA,
      to: `#${idB}`,
      message: "MID_RUN_STEER_TEXT",
      delivery: "steer",
    });
    assert.equal(steerRes.status, 200);
    assert.equal(steerRes.json.ok, true);
    assert.equal(steerRes.json.delivery, "steer");

    // 释放当前生成轮，steer 消息应在本次 run 内被放置并回应
    release();
    busyGate = null;
    await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idB}/entries`);
      return r.json.entries.some((e) => e.kind === "assistant" && (e.text ?? "").includes("HANDLED_MID_RUN_STEER"));
    }, { label: "steered message processed mid-run" });
  });

  await section("5. intercom(action='ask') 防环检测（A→B→A）与深度上限（maxDepth=2）", async () => {
    await api("POST", `/api/conversations/${idA}/messages`, { content: "START_CYCLE" });
    const cycleRes = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idA}/entries`);
      return r.json.entries.find((e) => e.kind === "assistant" && (e.text ?? "").includes("A_CYCLE_DONE:"));
    }, { label: "cycle detection A->B->A" });
    assert.match(cycleRes.text, /B_AFTER_CYCLE_ERR:true/);
    assert.match(cycleRes.text, /调用环路/);

    await api("POST", `/api/conversations/${idA}/messages`, { content: "START_DEPTH" });
    const depthRes = await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idA}/entries`);
      return r.json.entries.find((e) => e.kind === "assistant" && (e.text ?? "").includes("A_DEPTH_DONE:"));
    }, { label: "maxDepth enforcement A->B->C->D" });
    assert.match(depthRes.text, /C_DEPTH_ERR:true/);
    assert.match(depthRes.text, /深度上限 \(2\)/);
  });

  await section("6. POST /api/intercom/cancel 撤回排队消息 + WS asks:<id> 实时推送", async () => {
    let release;
    busyGate = { promise: new Promise((r) => { release = r; }) };
    await api("POST", `/api/conversations/${idB}/messages`, { content: "HOLD_BUSY" });
    await waitUntil(async () => {
      const r = await api("GET", "/api/intercom/roster");
      return r.json.sessions.find((s) => s.conversationId === idB)?.state !== "idle";
    }, { label: "target B busy before queueing followUp" });

    const queuedSend = await api("POST", "/api/intercom/send", {
      fromConversationId: idA,
      to: `#${idB}`,
      message: "SHOULD_BE_CANCELLED_QUEUED_MSG",
      delivery: "followUp",
    });
    assert.equal(queuedSend.status, 200);
    assert.equal(queuedSend.json.status, "queued");
    const msgId = queuedSend.json.messageId;

    const cancelRes = await api("POST", "/api/intercom/cancel", { messageId: msgId });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.ok, true);
    assert.equal(cancelRes.json.outcome, "aborted");

    release();
    busyGate = null;

    await waitUntil(async () => {
      const r = await api("GET", `/api/conversations/${idB}/entries`);
      return r.json.entries.some((e) => e.kind === "assistant" && (e.text ?? "").includes("BUSY_RUN_FINISHED"));
    }, { label: "target B finishes busy run after cancel" });
    await sleep(120);

    const bEntries = await api("GET", `/api/conversations/${idB}/entries`);
    assert.equal(
      bEntries.json.entries.some((e) => (e.text ?? "").includes("SHOULD_BE_CANCELLED_QUEUED_MSG")),
      false,
      "被撤回的排队消息不得进入对端上下文",
    );

    const asksSnap = await harness.snapshot(AsksDoc, CONTEXT);
    assert.equal(asksSnap.items[msgId].status, "cancelled");

    // 校验 WS asks:<idA> 实时收到过 cancelled 状态推送
    const wsCancelled = await waitUntil(
      () => wsEvents.some((ev) => ev.channel === `asks:${idA}` && ev.data?.asks?.some((a) => a.id === msgId && a.status === "cancelled")),
      { label: "WS asks channel live push cancelled" },
    );
    assert.ok(wsCancelled);
  });
} finally {
  ws.close();
  await svc.close().catch(() => {});
  await harness.close(CONTEXT).catch(() => {});
  await envs.closeAll().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n❌ test/intercom.mjs: ${failures} 项失败`);
  process.exit(1);
}
console.log("✅ test/intercom.mjs 全部通过");
