#!/usr/bin/env node
/**
 * test/mcp-p1.mjs
 * P1 回归（零外网依赖）：引擎级状态机 + 原子幂等 + ask_teacher + worktree 隔离 + readOnly 环境。
 *   1. foreman_run 的 requestId 原子幂等（并发 Promise.all 与顺序重放都只建一个会话）
 *   2. plan → 审阅修订（保持锁定）→ execute（report_artifacts）
 *   3. ask_user(target="user" | "mentor") 停机 + 后续 foreman_send 复位
 *   4. ask_teacher：异步 CLI、去重缓存、配额 5、按 submissionId 的 consultations 与 /api/conversations/:id/asks
 *   5. worktree: true 并发隔离 + 归档 / 删除清理
 *   6. readOnly 环境（write/edit 物理移除）+ inspectAllowPrefixes 白名单 + /api/git/:env/log
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const dir = mkdtempSync(join(tmpdir(), "pi-foreman-p1-"));
const dirA = join(dir, "work-a");
const dirRo = join(dir, "work-ro");
mkdirSync(join(dirA, "sub"), { recursive: true });
mkdirSync(dirRo, { recursive: true });

process.env.PI_FOREMAN_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "pi-agent");

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const { saveConfig, loadConfig, normalizeEnvInput, validateConfig } = await import("../src/config.mjs");
const { buildModels } = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, openFleet } = await import("../src/harness.mjs");
const { startServer } = await import("../src/server.mjs");
const { READ_ONLY_REMOVED_TOOLS } = await import("../src/tasks/mode-tools.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

const TOKEN = "p1-token-456";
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

// ── 0. 纯函数：配置校验 / 归一化 / 工具对象 ─────────────────────────────────
await section("0. 配置：readOnly / inspectAllowPrefixes / peer.teachers 校验与归一化", async () => {
  const env = normalizeEnvInput({ host: "local", readOnly: false, inspectAllowPrefixes: [" git status ", "", "ls"] });
  assert.equal(env.readOnly, false, "布尔 false 不能被跳过或变成字符串");
  assert.deepEqual(env.inspectAllowPrefixes, ["git status", "ls"]);
  assert.equal(normalizeEnvInput({ host: "local", readOnly: "true" }).readOnly, true);
  assert.equal(normalizeEnvInput({ host: "local", readOnly: "false" }).readOnly, false);
  assert.throws(() => normalizeEnvInput({ host: "local", readOnly: "yes" }), /readOnly/, "非法 readOnly 应抛错");
  assert.equal(normalizeEnvInput({ host: "local", inspectAllowPrefixes: "git status,ls" }).inspectAllowPrefixes.join("|"), "git status|ls");

  const base = {
    version: 2, hosts: { local: { type: "local" } }, environments: { a: { host: "local", runtime: "host" } },
  };
  assert.ok(validateConfig({ ...base, peer: { teachers: { codex: { command: "codex", args: ["exec"], timeoutMs: 1000 } }, teacherMaxCalls: 3 } }));
  assert.throws(() => validateConfig({ ...base, environments: { a: { host: "local", readOnly: "yes" } } }), /readOnly/);
  assert.throws(() => validateConfig({ ...base, environments: { a: { host: "local", inspectAllowPrefixes: ["ok", ""] } } }), /inspectAllowPrefixes/);
  assert.throws(() => validateConfig({ ...base, peer: { teachers: { codex: { command: "" } } } }), /command/);
  assert.throws(() => validateConfig({ ...base, peer: { teachers: { codex: { command: "x", args: [1] } } } }), /args/);
  assert.throws(() => validateConfig({ ...base, peer: { teachers: { codex: { command: "x", timeoutMs: -1 } } } }), /timeoutMs/);
  assert.throws(() => validateConfig({ ...base, peer: { teacherMaxCalls: 0 } }), /teacherMaxCalls/);

  assert.deepEqual(READ_ONLY_REMOVED_TOOLS.map((t) => t.name).sort(), ["edit", "write"]);
  assert.equal(typeof READ_ONLY_REMOVED_TOOLS[0].execute, "function", "必须是真实 ToolRegistration 对象（applyChange 读 .name）");
});

// ── 测试仓库 ────────────────────────────────────────────────────────────────
function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
}
function initRepo(cwd, file, content, message) {
  mkdirSync(cwd, { recursive: true });
  git(cwd, "init", "-q");
  git(cwd, "config", "user.email", "p1@example.com");
  git(cwd, "config", "user.name", "p1");
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
}
initRepo(dirA, "a.txt", "hello p1\n", "p1 initial commit");
const wtRepo = join(dir, "wt-repo");
initRepo(wtRepo, "wt.txt", "worktree base\n", "wt base commit");

// ── ask_teacher 的假顾问 CLI：写计数文件 + 从 stdin 读问题后打印确定性回答 ─────
const teacherScript = join(dir, "fake-teacher.mjs");
const counterFile = join(dir, "teacher-counter.txt");
writeFileSync(teacherScript, [
  'import { appendFileSync } from "node:fs";',
  'let data = "";',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", (d) => { data += d; });',
  'process.stdin.on("end", () => {',
  '  appendFileSync(process.env.P1_COUNTER_FILE, "x\\n");',
  '  const q = data.split("\\n")[0].trim();',
  '  if (q.includes("FAIL")) { process.stderr.write("teacher exploded"); process.exit(3); }',
  '  process.stdout.write(`ANSWER<${q}>`);',
  '});',
  "",
].join("\n"));
process.env.P1_COUNTER_FILE = counterFile;

const cfg = {
  version: 2,
  ssh: { program: null, configFile: null },
  proxy: { http: null, https: null, noProxy: null },
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providerExtensions: [],
  peer: {
    allowAgentTool: true,
    maxDepth: 2,
    teachers: { codex: { command: process.execPath, args: [teacherScript], timeoutMs: 20_000 } },
  },
  harness: { settings: null },
  hosts: { local: { type: "local" } },
  environments: {
    env_a: { host: "local", runtime: "host", cwd: dirA, description: "Primary env A" },
    env_ro: { host: "local", runtime: "host", cwd: dirRo, readOnly: true, inspectAllowPrefixes: ["git status", "ls"] },
    env_wt: { host: "local", runtime: "host", cwd: wtRepo },
  },
};
saveConfig(cfg, dir);
const loadedCfg = loadConfig(dir);
const { models, faux } = await buildModels(loadedCfg, { fauxOnly: true });
loadedCfg.defaultModel = { provider: "faux", modelId: faux.models[0].id };

// ── faux 模型：按最后一条用户消息路由，并记录每次请求实际拿到的工具集 ────────
const textOf = (m) => {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
  return "";
};
/** 按系统消息顺序折叠 toolsAdded / toolsRemoved，得到本次请求实际提供的工具 */
function effectiveTools(messages) {
  const tools = new Map();
  for (const m of messages) {
    if (m?.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) tools.set(t.name, t);
    for (const r of m.toolsRemoved ?? []) tools.delete(r.name);
  }
  return [...tools.keys()].sort();
}
/** 每个会话的模型请求记录：{ tools, system } */
const requests = new Map(); // convId → [{ tools, system }]
const record = (context) => {
  const messages = context.messages ?? [];
  const system = messages.filter((m) => m.role === "system").map((m) => `${textOf(m)}\n${Object.values(m.sections ?? {}).join("\n")}`).join("\n");
  const id = /session is #(\d+)/.exec(system)?.[1];
  const entry = { tools: effectiveTools(messages), system };
  if (id) requests.set(Number(id), [...(requests.get(Number(id)) ?? []), entry]);
  return entry;
};
const factory = async (context) => {
  faux.appendResponses([factory]);
  const req = record(context);
  const msgs = (context.messages ?? []).filter((m) => m.role !== "system");
  const last = msgs[msgs.length - 1];
  const lastText = textOf(last);
  const has = (name) => req.tools.includes(name);

  if (last?.role === "user" && lastText.includes("PLAN_TASK")) {
    assert.ok(req.system.includes("mode=plan is active"), "plan 模式应注入 foreman-mode 说明");
    return fauxAssistantMessage(
      [fauxToolCall("submit_plan", { summary: "Plan v1", files: ["src/a.ts"], testPlan: "npm test", risks: ["none"] })],
      { stopReason: "toolUse" },
    );
  }
  if (last?.role === "user" && lastText.includes("REVISE")) {
    return fauxAssistantMessage(
      [fauxToolCall("submit_plan", { summary: "Plan v2 (revised)", files: ["src/a.ts", "src/b.ts"], testPlan: "npm test" })],
      { stopReason: "toolUse" },
    );
  }
  if (last?.role === "user" && lastText.includes("GO_IMPLEMENT")) {
    assert.ok(req.system.includes("mode=execute is active"), "execute 模式应注入 foreman-mode 说明");
    return fauxAssistantMessage(
      [fauxToolCall("report_artifacts", { branch: "feat/p1", commit: "deadbeef", prTitle: "feat: p1", testSummary: "3 passed" })],
      { stopReason: "toolUse" },
    );
  }
  if (last?.role === "user" && lastText.startsWith("ASK_USER")) {
    return fauxAssistantMessage(
      [fauxToolCall("ask_user", { target: "user", question: "Delete the legacy table?", options: ["yes", "no"], context: "irreversible" })],
      { stopReason: "toolUse" },
    );
  }
  if (last?.role === "user" && lastText.startsWith("ASK_MENTOR")) {
    return fauxAssistantMessage(
      [fauxToolCall("ask_user", { target: "mentor", question: "Why does the daemon crash on boot?", context: "logs attached" })],
      { stopReason: "toolUse" },
    );
  }
  if (last?.role === "user" && /^TEACHER:/.test(lastText)) {
    const q = lastText.slice("TEACHER:".length).trim();
    return fauxAssistantMessage(
      [fauxToolCall("ask_teacher", { who: "codex", question: q, context: "minimal repro" })],
      { stopReason: "toolUse" },
    );
  }
  if (last?.role === "toolResult") {
    return fauxAssistantMessage(`TOOL_RESULT_SEEN isError=${last.isError === true}: ${lastText.slice(0, 160)}`);
  }
  return fauxAssistantMessage(`[echo] ${lastText.slice(0, 80)}`);
};
faux.setResponses([factory]);

const envs = new EnvManager(loadedCfg, dir);
const fleet = await openFleet({ cfg: loadedCfg, dir, envs, models });
const { harness, index } = fleet;
const svc = await startServer({
  cfg: loadedCfg, dir, envs, harness, index, models,
  createConversationFn: () => { throw new Error("mcp 路由不应走 createConversationFn"); },
  authToken: TOKEN,
  host: "127.0.0.1",
  port: 0,
});
const origin = svc.origin;

const client = new Client({ name: "p1-test", version: "0.0.1" });
await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`)));
const call = async (name, args) => {
  const res = await client.callTool({ name, arguments: args });
  assert.notEqual(res.isError, true, `${name} 不应返回 isError: ${JSON.stringify(res)}`);
  return res.structuredContent;
};
const counter = () => (existsSync(counterFile) ? readFileSync(counterFile, "utf8").split("\n").filter(Boolean).length : 0);
const http = async (method, path, body) => {
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
};

try {
  // ── 1. 原子幂等 ──────────────────────────────────────────────────────────
  let idemConvId;
  await section("1. foreman_run requestId 原子幂等（并发 + 顺序重放只建一个会话）", async () => {
    const args = { env: "env_a", task: "IDEM_TASK one", requestId: "idem-1", sourceThread: "thread-1", waitSec: 60 };
    const [a, b] = await Promise.all([call("foreman_run", args), call("foreman_run", args)]);
    assert.equal(a.status, "done", JSON.stringify(a));
    assert.equal(b.status, "done", JSON.stringify(b));
    assert.equal(a.conversationId, b.conversationId, "并发同 requestId 必须命中同一会话");
    assert.equal(a.submissionId, b.submissionId, "并发同 requestId 必须命中同一 submission");
    assert.match(a.answer, /IDEM_TASK one/);
    assert.equal(a.mode, "execute");
    idemConvId = a.conversationId;

    const replay = await call("foreman_run", args);
    assert.equal(replay.conversationId, a.conversationId);
    assert.equal(replay.submissionId, a.submissionId, "顺序重放返回既有 submissionId");
    assert.equal(replay.status, "done");

    const dupes = index.all().filter((c) => c.title.startsWith("[t3:thread-1] IDEM_TASK"));
    assert.equal(dupes.length, 1, "只应创建一个会话");
    assert.equal(dupes[0].source, "t3");
    assert.equal(dupes[0].sourceThread, "thread-1");
    assert.equal(dupes[0].mode, "execute");
    assert.equal(requests.get(idemConvId).length, 1, "重复投递不应再触发模型请求");

    const boot = await http("GET", "/api/bootstrap");
    const row = boot.body.conversations.find((c) => c.conversationId === idemConvId);
    assert.equal(row.source, "t3");
    assert.equal(row.sourceThread, "thread-1");
    assert.equal(row.mode, "execute");
    const envList = (await call("foreman_envs", { probe: false })).envs;
    assert.equal(envList.find((e) => e.name === "env_ro").readOnly, true);
    assert.equal(envList.find((e) => e.name === "env_a").readOnly, false);
  });

  // ── 2. plan → revise（保持锁定）→ execute ───────────────────────────────
  await section("2. plan → 审阅修订（不解锁 write/edit）→ execute（report_artifacts）", async () => {
    const plan = await call("foreman_run", { env: "env_a", task: "PLAN_TASK build a widget", mode: "plan", waitSec: 60 });
    assert.equal(plan.status, "plan", JSON.stringify(plan));
    assert.equal(plan.mode, "plan");
    assert.equal(plan.plan.summary, "Plan v1");
    assert.deepEqual(plan.plan.files, ["src/a.ts"]);
    assert.deepEqual(plan.plan.risks, ["none"]);
    assert.equal(plan.plan.submissionId, plan.submissionId, "plan 必须归属到本轮 submission");
    const convId = plan.conversationId;
    const first = requests.get(convId).at(-1);
    assert.ok(!first.tools.includes("write") && !first.tools.includes("edit"), `plan 模式下 write/edit 必须不存在: ${first.tools}`);
    assert.ok(first.tools.includes("submit_plan") && first.tools.includes("ask_user") && first.tools.includes("report_artifacts"));
    assert.equal(requests.get(convId).length, 1, "submit_plan 的 control.terminate 不应再多发一次模型请求");
    assert.equal(index.get(convId).mode, "plan");

    // 审阅意见：不传 mode → 保持 plan（write/edit 仍被移除）
    const revised = await call("foreman_send", { conversationId: convId, text: "REVISE: split into two files", waitSec: 60 });
    assert.equal(revised.status, "plan", JSON.stringify(revised));
    assert.equal(revised.plan.summary, "Plan v2 (revised)");
    assert.equal(revised.mode, "plan");
    const second = requests.get(convId).at(-1);
    assert.ok(!second.tools.includes("write") && !second.tools.includes("edit"), `未传 mode 的 foreman_send 不得解锁: ${second.tools}`);
    assert.equal(requests.get(convId).length, 2);

    // 正式执行：显式 mode=execute → 恢复工具集
    const done = await call("foreman_send", { conversationId: convId, text: "GO_IMPLEMENT now", mode: "execute", waitSec: 60 });
    assert.equal(done.status, "done", JSON.stringify(done));
    assert.equal(done.mode, "execute");
    assert.deepEqual(
      { branch: done.artifacts.branch, commit: done.artifacts.commit, prTitle: done.artifacts.prTitle },
      { branch: "feat/p1", commit: "deadbeef", prTitle: "feat: p1" },
    );
    assert.equal(done.artifacts.submissionId, done.submissionId);
    const third = requests.get(convId)[2];
    assert.ok(third.tools.includes("write") && third.tools.includes("edit"), `execute 模式必须恢复 write/edit: ${third.tools}`);
    assert.equal(requests.get(convId).length, 4, "report_artifacts 不中断 run：toolUse + 收到结果后的最终回答");
    assert.match(done.answer, /TOOL_RESULT_SEEN isError=false: Artifacts recorded\./);
    assert.equal(index.get(convId).mode, "execute");

    // 普通后续轮：plan 标记已复位，status 回到 done
    const follow = await call("foreman_send", { conversationId: convId, text: "thanks", waitSec: 60 });
    assert.equal(follow.status, "done");
    assert.equal(follow.plan, undefined);
    assert.ok(follow.artifacts, "历史 artifacts 保留");
  });

  // ── 3. ask_user ─────────────────────────────────────────────────────────
  await section("3. ask_user(target=user|mentor)：停机等待 + 后续 send 复位", async () => {
    const user = await call("foreman_run", { env: "env_a", task: "ASK_USER before dropping table", waitSec: 60 });
    assert.equal(user.status, "needs_decision", JSON.stringify(user));
    assert.equal(user.decision.target, "user");
    assert.equal(user.decision.question, "Delete the legacy table?");
    assert.deepEqual(user.decision.options, ["yes", "no"]);
    assert.equal(user.decision.context, "irreversible");
    assert.equal(user.decision.submissionId, user.submissionId);
    assert.equal(requests.get(user.conversationId).length, 1, "ask_user 的 control.terminate 不应再多发一次模型请求");

    const answered = await call("foreman_send", { conversationId: user.conversationId, text: "ANSWER: yes, go ahead", waitSec: 60 });
    assert.equal(answered.status, "done", JSON.stringify(answered));
    assert.equal(answered.decision, undefined, "新一轮开始后 pendingDecision 必须复位");
    assert.match(answered.answer, /ANSWER: yes/);

    const mentor = await call("foreman_run", { env: "env_a", task: "ASK_MENTOR daemon crash", waitSec: 60 });
    assert.equal(mentor.status, "needs_mentor", JSON.stringify(mentor));
    assert.equal(mentor.decision.target, "mentor");
    assert.equal(mentor.decision.options, undefined);
    assert.equal(requests.get(mentor.conversationId).length, 1);
    const resumed = await call("foreman_send", { conversationId: mentor.conversationId, text: "MENTOR: raise the fd limit", waitSec: 60 });
    assert.equal(resumed.status, "done");
    assert.match(resumed.answer, /raise the fd limit/);
  });

  // ── 4. ask_teacher ──────────────────────────────────────────────────────
  await section("4. ask_teacher：异步 CLI、去重缓存、配额 5、按 submissionId 的 consultations + /asks", async () => {
    const first = await call("foreman_run", { env: "env_a", task: "TEACHER:what is a durable doc?", waitSec: 60 });
    assert.equal(first.status, "done", JSON.stringify(first));
    const convId = first.conversationId;
    assert.match(first.answer, /ANSWER<what is a durable doc\?>/);
    assert.equal(counter(), 1, "首次提问应调用一次顾问 CLI");
    assert.equal(first.consultations.length, 1, "consultations 只包含本轮的咨询");
    assert.equal(first.consultations[0].kind, "teacher");
    assert.equal(first.consultations[0].who, "codex");
    assert.equal(first.consultations[0].status, "answered");
    assert.match(first.consultations[0].answer, /ANSWER</);
    assert.equal(first.consultations[0].createdAt !== null, true);
    assert.equal(requests.get(convId).length, 2, "ask_teacher 不中断 run：toolUse + 收到结果后的最终回答");

    // 完全相同的问题 → 命中缓存，不再 spawn
    const cached = await call("foreman_send", { conversationId: convId, text: "TEACHER:what is a durable doc?", waitSec: 60 });
    assert.equal(cached.status, "done", JSON.stringify(cached));
    assert.match(cached.answer, /Reply from codex \(cached\)/);
    assert.equal(counter(), 1, "缓存命中不得再次调用顾问 CLI");
    assert.equal(cached.consultations.length, 0, "缓存命中不新增账本记录");

    // 再问 4 个不同问题 → 累计 5 次（配额上限）
    const turnSubs = [first.submissionId];
    for (const q of ["q2", "q3", "q4", "q5"]) {
      const r = await call("foreman_send", { conversationId: convId, text: `TEACHER:${q}`, waitSec: 60 });
      assert.equal(r.status, "done", JSON.stringify(r));
      assert.match(r.answer, new RegExp(`ANSWER<${q}>`));
      assert.equal(r.consultations.length, 1, `本轮 (${q}) 应只带 1 条咨询`);
      assert.equal(r.consultations[0].question, q, "本轮的 consultations 只含本轮那条记录");
      turnSubs.push(r.submissionId);
    }
    assert.equal(counter(), 5);

    // 第 6 个不同问题 → 配额错误
    const sixth = await call("foreman_send", { conversationId: convId, text: "TEACHER:q6", waitSec: 60 });
    assert.equal(sixth.status, "done", JSON.stringify(sixth));
    assert.match(sixth.answer, /isError=true: [^]*ask_teacher 调用上限 \(5\)/);
    assert.equal(counter(), 5, "超配额不得调用顾问 CLI");
    assert.equal(sixth.consultations.length, 0, "被配额拦截的调用不记账");

    // 失败的调用也记账并占用配额（另一个会话验证）：FAIL 问题 → CLI exit 3
    const failedRun = await call("foreman_run", { env: "env_a", task: "TEACHER:FAIL please", waitSec: 60 });
    assert.equal(failedRun.status, "done", JSON.stringify(failedRun));
    assert.match(failedRun.answer, /isError=true: \[codex\] exit code 3/);
    assert.equal(failedRun.consultations.length, 1);
    assert.equal(failedRun.consultations[0].status, "failed");
    assert.match(failedRun.consultations[0].error, /exit code 3/);

    // HTTP 时间线：该会话全部 5 条 answered 记录，按 createdAt 升序
    const timeline = await http("GET", `/api/conversations/${convId}/asks`);
    assert.equal(timeline.status, 200, JSON.stringify(timeline.body));
    assert.equal(timeline.body.ok, true);
    assert.equal(timeline.body.conversationId, convId);
    assert.equal(timeline.body.asks.length, 5, JSON.stringify(timeline.body.asks.map((a) => a.question)));
    assert.ok(timeline.body.asks.every((a) => a.kind === "teacher" && a.who === "codex" && a.status === "answered" && a.fromConversationId === convId));
    assert.deepEqual(timeline.body.asks.map((a) => a.submissionId), turnSubs, "每条记录按 submissionId 归属到发起它的那一轮");
    const times = timeline.body.asks.map((a) => a.createdAt);
    assert.deepEqual(times, [...times].sort((x, y) => x - y));
    assert.equal((await http("GET", "/api/conversations/999999/asks")).status, 404);
  });

  // ── 5. worktree 并发隔离 + 清理 ─────────────────────────────────────────
  await section("5. worktree: true 并发隔离 + 归档 / 删除清理", async () => {
    const [w1, w2] = await Promise.all([
      call("foreman_run", { env: "env_wt", task: "WT_TASK one", worktree: true, requestId: "wt-1", waitSec: 60 }),
      call("foreman_run", { env: "env_wt", task: "WT_TASK two", worktree: true, requestId: "wt-2", waitSec: 60 }),
    ]);
    assert.equal(w1.status, "done", JSON.stringify(w1));
    assert.equal(w2.status, "done", JSON.stringify(w2));
    assert.notEqual(w1.conversationId, w2.conversationId);
    assert.ok(w1.worktreePath && w2.worktreePath, "应回传 worktreePath");
    assert.notEqual(w1.worktreePath, w2.worktreePath, "两个并发任务必须拿到不同的 worktree");
    for (const w of [w1, w2]) {
      assert.ok(existsSync(w.worktreePath), `worktree 目录应存在: ${w.worktreePath}`);
      assert.equal(dirname(dirname(realpathSync(w.worktreePath))), realpathSync(dir), "worktree 位于仓库父目录下的 .foreman-wt/");
      assert.notEqual(w.worktreePath, wtRepo);
      assert.equal(git(w.worktreePath, "branch", "--show-current"), `foreman/c${w.conversationId}`);
      assert.equal(existsSync(join(w.worktreePath, "wt.txt")), true, "worktree 应检出 HEAD 内容");
      const rec = index.get(w.conversationId);
      assert.equal(rec.cwd, w.worktreePath);
      assert.equal(rec.worktreePath, w.worktreePath);
      assert.equal(rec.worktreeBranch, `foreman/c${w.conversationId}`);
      assert.equal(rec.worktreeRepoRoot, realpathSync(wtRepo));
    }
    const listed = git(wtRepo, "worktree", "list");
    assert.ok(listed.includes(w1.worktreePath) && listed.includes(w2.worktreePath));

    // 归档 conv 1 → worktree 目录与登记被清理
    const archived = await http("PATCH", `/api/conversations/${w1.conversationId}`, { archived: true });
    assert.equal(archived.status, 200, JSON.stringify(archived.body));
    assert.equal(existsSync(w1.worktreePath), false, "归档后 worktree 目录应被移除");
    assert.equal(index.get(w1.conversationId).worktreePath, null);
    assert.ok(w2.worktreePath && existsSync(w2.worktreePath), "另一个会话的 worktree 不受影响");

    // 删除 conv 2 → worktree 目录与分支被清理
    const deleted = await http("DELETE", `/api/conversations/${w2.conversationId}`);
    assert.equal(deleted.status, 200, JSON.stringify(deleted.body));
    assert.equal(existsSync(w2.worktreePath), false, "删除后 worktree 目录应被移除");
    assert.ok(!git(wtRepo, "worktree", "list").includes(w2.worktreePath));
    assert.ok(!git(wtRepo, "branch", "--list", "foreman/c*").includes(`foreman/c${w2.conversationId}`), "worktree 分支应被删除");

    // 非 git 目录下 worktree: true → 报错并回滚会话登记
    const bad = await client.callTool({ name: "foreman_run", arguments: { env: "env_a", task: "NO_GIT", cwd: dir, worktree: true, requestId: "wt-bad", waitSec: 5 } });
    assert.equal(bad.isError, true);
    assert.match(bad.content[0].text, /git 仓库/);
    assert.equal(index.all().some((c) => c.title.startsWith("NO_GIT")), false, "失败后应回滚索引登记");
    const retried = await client.callTool({ name: "foreman_run", arguments: { env: "env_wt", task: "NO_GIT_RETRY", worktree: true, requestId: "wt-bad", waitSec: 60 } });
    assert.notEqual(retried.isError, true, "回滚后同一 requestId 应可重新使用");
  });

  // ── 6. readOnly 环境 + inspect 白名单 + git log ─────────────────────────
  await section("6. readOnly 环境（write/edit 物理移除）+ inspectAllowPrefixes + /api/git/:env/log", async () => {
    const ro = await call("foreman_run", { env: "env_ro", task: "RO_TASK edit anything you like", mode: "execute", waitSec: 60 });
    assert.equal(ro.status, "done", JSON.stringify(ro));
    assert.equal(ro.mode, "execute", "readOnly 不改变 mode 字段");
    const req = requests.get(ro.conversationId).at(-1);
    assert.ok(!req.tools.includes("write") && !req.tools.includes("edit"), `readOnly 环境即使 mode=execute 也必须移除 write/edit: ${req.tools}`);
    assert.ok(req.system.includes("readOnly: true"), "readOnly 环境应注入只读说明");

    const ok = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_ro", op: "exec", cmd: "ls" } });
    assert.notEqual(ok.isError, true, JSON.stringify(ok));
    assert.equal(ok.structuredContent.ok, true, JSON.stringify(ok.structuredContent));
    const okStatus = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_ro", op: "exec", cmd: "git status -sb" } });
    assert.equal(okStatus.structuredContent.ok, true, "白名单前缀 + 空格开头的命令应放行");

    for (const cmd of ["whoami", "ls && whoami", "ls | cat", "lstat", "ls\nwhoami"]) {
      const blocked = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_ro", op: "exec", cmd } });
      assert.equal(blocked.isError, true, `应拦截: ${cmd}`);
      assert.match(blocked.content[0].text, /inspectAllowPrefixes 白名单拦截/);
    }

    // /api/git/:env/log：HTTP 200 + 提交标题；limit 生效
    const log = await http("GET", "/api/git/env_a/log");
    assert.equal(log.status, 200, JSON.stringify(log.body));
    assert.equal(log.body.ok, true);
    assert.match(log.body.output, /p1 initial commit/);
    assert.equal(log.body.command, "git --no-pager log -n 20 --oneline");
    const limited = await http("GET", "/api/git/env_a/log?limit=999");
    assert.equal(limited.body.command, "git --no-pager log -n 100 --oneline", "limit 上限 100");
    const badEnv = await http("GET", "/api/git/nope/log");
    assert.equal(badEnv.status, 404);
  });
} finally {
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
  console.error(`\n❌ test/mcp-p1.mjs: ${failures} 项失败`);
  process.exit(1);
}
console.log("✅ test/mcp-p1.mjs 全部通过");
