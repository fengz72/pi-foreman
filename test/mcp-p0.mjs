#!/usr/bin/env node
/**
 * test/mcp-p0.mjs
 * P0 闭环回归（零外网依赖）：
 *   1. 纯函数鉴权断言（checkHttpAuth / checkWsAuth / Host / Origin / Bearer）
 *   2. 真实 HTTP + MCP SDK 客户端端到端：Host/Origin 403、GET 405、7 个工具全部可用
 *   3. `foreman mcp` stdio 代理子进程：stdout 纯净单行 JSON-RPC
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const dir = mkdtempSync(join(tmpdir(), "pi-foreman-p0-"));
const dirA = join(dir, "work-a");
const repoDir = join(dir, "repo");
mkdirSync(join(dirA, "sub"), { recursive: true });
mkdirSync(repoDir, { recursive: true });

process.env.PI_FOREMAN_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "pi-agent");

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const { saveConfig, loadConfig } = await import("../src/config.mjs");
const { buildModels } = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, openFleet } = await import("../src/harness.mjs");
const { startServer, isLoopbackAddress, isLoopbackHostHeader, isLoopbackOriginHeader, checkHttpAuth, checkWsAuth } = await import("../src/server.mjs");
const { FOREMAN_MCP_TOOLS } = await import("../src/mcp.mjs");
const { fauxAssistantMessage } = await import("@earendil-works/pi-ai/providers/faux");

const TOKEN = "p0-token-123";

async function waitUntil(fn, { timeoutMs = 15_000, intervalMs = 50, label = "condition" } = {}) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时 (${timeoutMs}ms): ${label}`);
}
let failures = 0;
/** 放行 faux 慢任务（由 factory 在 SLOW_TASK 上设置） */
let slowRelease = null;
async function section(name, fn) {
  try {
    await fn();
    console.log(`✅ ${name}`);
  } catch (e) {
    failures++;
    console.error(`❌ ${name}\n${e?.stack ?? e}`);
  } finally {
    // 失败时也要放行可能挂起的 faux 慢任务，避免 harness.close() 等待
    slowRelease?.();
    slowRelease = null;
  }
}

let svc;
let harness;
let envs;

// ── 1. 纯函数鉴权断言 ───────────────────────────────────────────────────────
await section("1. 纯函数鉴权", async () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("10.0.0.5"), false);
  assert.equal(isLoopbackAddress(""), false);

  assert.equal(isLoopbackHostHeader("127.0.0.1:8788"), true);
  assert.equal(isLoopbackHostHeader("localhost:8788"), true);
  assert.equal(isLoopbackHostHeader("[::1]:8788"), true);
  assert.equal(isLoopbackHostHeader("[::1]"), true);
  assert.equal(isLoopbackHostHeader("evil.example.com"), false);
  assert.equal(isLoopbackHostHeader("evil.example.com:8788"), false);
  assert.equal(isLoopbackHostHeader("not a host"), false);

  assert.equal(isLoopbackOriginHeader(undefined), true);
  assert.equal(isLoopbackOriginHeader(""), true);
  assert.equal(isLoopbackOriginHeader("http://127.0.0.1:8788"), true);
  assert.equal(isLoopbackOriginHeader("http://localhost:3000"), true);
  assert.equal(isLoopbackOriginHeader("http://evil.example.com"), false);
  assert.equal(isLoopbackOriginHeader("::bad::"), false);

  const mkReq = ({ remote = "127.0.0.1", headers = {} } = {}) => ({ headers, socket: { remoteAddress: remote } });
  const good = { authorization: `Bearer ${TOKEN}` };
  const lower = { authorization: `bearer ${TOKEN}  ` };

  // loopback 放行 /api/bootstrap
  assert.deepEqual(checkHttpAuth(mkReq(), "/api/bootstrap", TOKEN), { ok: true, local: true, bearer: false });
  // 非 loopback 无 token → 401
  const anon = checkHttpAuth(mkReq({ remote: "10.0.0.5" }), "/api/bootstrap", TOKEN);
  assert.equal(anon.ok, false);
  assert.equal(anon.status, 401);
  // 非 loopback 带正确 Bearer 放行
  assert.deepEqual(checkHttpAuth(mkReq({ remote: "10.0.0.5", headers: good }), "/api/bootstrap", TOKEN), { ok: true, local: false, bearer: true });
  assert.equal(checkHttpAuth(mkReq({ remote: "10.0.0.5", headers: lower }), "/api/bootstrap", TOKEN).bearer, true);
  // 错误 token / 未配置 token 均不放行远程
  assert.equal(checkHttpAuth(mkReq({ remote: "10.0.0.5", headers: { authorization: "Bearer wrong" } }), "/api/bootstrap", TOKEN).status, 401);
  assert.equal(checkHttpAuth(mkReq({ remote: "10.0.0.5", headers: { authorization: `Bearer ${TOKEN}` } }), "/api/bootstrap", "").status, 401);
  // 非 /api/ 静态路径不拦截
  assert.equal(checkHttpAuth(mkReq({ remote: "10.0.0.5" }), "/", TOKEN).ok, true);

  // loopback 访问 /api/mcp：恶意 Origin / 非本机 Host → 403
  const evilOrigin = checkHttpAuth(mkReq({ headers: { host: "127.0.0.1:8788", origin: "http://evil.example.com" } }), "/api/mcp", TOKEN);
  assert.equal(evilOrigin.status, 403);
  const evilHost = checkHttpAuth(mkReq({ headers: { host: "evil.example.com" } }), "/api/mcp", TOKEN);
  assert.equal(evilHost.status, 403);
  assert.equal(evilHost.error, "拒绝非法 Host/Origin 访问 /api/mcp");
  // 带有效 Bearer 时允许访问（Host/Origin 不再限制）
  assert.equal(checkHttpAuth(mkReq({ headers: { host: "evil.example.com", origin: "http://evil.example.com", ...good } }), "/api/mcp", TOKEN).ok, true);
  // 正常 loopback 访问 /api/mcp 放行
  assert.equal(checkHttpAuth(mkReq({ headers: { host: "127.0.0.1:8788" } }), "/api/mcp", TOKEN).ok, true);

  // checkWsAuth
  const wsUrl = (token) => new URL(`http://127.0.0.1:8788/api/ws${token ? `?token=${encodeURIComponent(token)}` : ""}`);
  assert.equal(checkWsAuth(mkReq(), wsUrl(), TOKEN).ok, true);
  const wsAnon = checkWsAuth(mkReq({ remote: "10.0.0.5" }), wsUrl(), TOKEN);
  assert.equal(wsAnon.ok, false);
  assert.equal(wsAnon.status, 401);
  assert.equal(checkWsAuth(mkReq({ remote: "10.0.0.5", headers: good }), wsUrl(), TOKEN).ok, true);
  assert.equal(checkWsAuth(mkReq({ remote: "10.0.0.5" }), wsUrl(TOKEN), TOKEN).ok, true);
  assert.equal(checkWsAuth(mkReq({ remote: "10.0.0.5" }), wsUrl("wrong"), TOKEN).status, 401);
  const wsEvilOrigin = checkWsAuth(mkReq({ headers: { origin: "http://evil.example.com" } }), wsUrl(), TOKEN);
  assert.equal(wsEvilOrigin.ok, false);
  assert.equal(wsEvilOrigin.status, 403);
  assert.equal(checkWsAuth(mkReq({ headers: { origin: "http://localhost:5173" } }), wsUrl(), TOKEN).ok, true);
});

// ── 启动真实服务（faux 模型）────────────────────────────────────────────────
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
    env_a: { host: "local", runtime: "host", cwd: dirA, description: "Primary test env A" },
    env_b: { host: "local", runtime: "host", cwd: dir, description: "Secondary test env B" },
  },
};
saveConfig(cfg, dir);
const loadedCfg = loadConfig(dir);
const built = await buildModels(loadedCfg, { fauxOnly: true });
const { models, faux } = built;
loadedCfg.defaultModel = { provider: "faux", modelId: faux.models[0].id };

const textOf = (m) => {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) return m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n");
  return "";
};
const slowMode = { on: false };
const factory = async (transcript) => {
  faux.appendResponses([factory]);
  const msgs = (transcript.messages ?? []).filter((m) => m.role !== "system");
  const last = msgs[msgs.length - 1];
  const lastText = textOf(last);
  if (slowMode.on && last?.role === "user" && lastText.includes("SLOW_TASK")) {
    await new Promise((r) => { slowRelease = r; });
  }
  return fauxAssistantMessage(`[env_a] echo: ${lastText.slice(0, 80)}`);
};
faux.setResponses([factory]);

envs = new EnvManager(loadedCfg, dir);
const fleet = await openFleet({ cfg: loadedCfg, dir, envs, models });
harness = fleet.harness;
svc = await startServer({
  cfg: loadedCfg, dir, envs, harness, index: fleet.index, models,
  createConversationFn: () => { throw new Error("mcp 路由不应走 createConversationFn"); },
  authToken: TOKEN,
  host: "127.0.0.1",
  port: 0,
});
const origin = svc.origin;

// ── 2a. 原生 HTTP 边界 ──────────────────────────────────────────────────────
await section("2a. HTTP 边界：Origin/Host 403、GET 405、错误 Bearer", async () => {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } };
  const post = (headers = {}) => fetch(`${origin}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify(init),
  });

  const evil = await post({ Origin: "http://evil.example.com" });
  assert.equal(evil.status, 403);
  assert.match((await evil.json()).error, /Host\/Origin/);

  // 非本机 Host（原生 http.request 可自定义 Host 头）→ 403
  const hostStatus = await new Promise((resolve, reject) => {
    const req = httpRequest(`${origin}/api/mcp`, { method: "POST", headers: { Host: "evil.example.com", "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(JSON.stringify(init));
  });
  assert.equal(hostStatus, 403);

  // 带 token 则 Host/Origin 不受限
  const withTok = await post({ Origin: "http://evil.example.com", Authorization: `Bearer ${TOKEN}` });
  assert.equal(withTok.status, 200);

  // GET → 405 JSON-RPC error
  const get = await fetch(`${origin}/api/mcp`);
  assert.equal(get.status, 405);
  const getBody = await get.json();
  assert.equal(getBody.jsonrpc, "2.0");
  assert.equal(getBody.error.code, -32000);

  // 带 token 的 GET 仍是 405
  const getTok = await fetch(`${origin}/api/mcp`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal(getTok.status, 405);

  // 错误 Bearer（本机）仍因 loopback 放行；非本机语义在纯函数测试里覆盖
  const badTok = await post({ Authorization: "Bearer wrong-token" });
  assert.equal(badTok.status, 200);
});

// ── 2b. MCP SDK 客户端端到端 ─────────────────────────────────────────────────
await section("2b. MCP SDK 客户端：7 个工具端到端", async () => {
  const client = new Client({ name: "p0-test", version: "0.0.1" });
  const transport = new StreamableHTTPClientTransport(new URL(`${origin}/api/mcp`));
  await client.connect(transport);

  try {
    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name).sort();
    assert.deepEqual(names, [...FOREMAN_MCP_TOOLS].sort());

    // foreman_envs：env_a 在线
    const envsRes = await client.callTool({ name: "foreman_envs", arguments: { probe: true } });
    assert.notEqual(envsRes.isError, true, JSON.stringify(envsRes));
    const envList = envsRes.structuredContent.envs;
    assert.ok(Array.isArray(envList) && envList.length === 2, JSON.stringify(envList));
    const envA = envList.find((e) => e.name === "env_a");
    assert.equal(envA.status.ok, true, JSON.stringify(envA));
    assert.equal(envA.cwd, dirA);
    assert.equal(envA.description, "Primary test env A");

    // foreman_run：requestId + sourceThread → done，标题带 [t3:...]
    const run = await client.callTool({
      name: "foreman_run",
      arguments: { env: "env_a", task: "P0 hello run\nsecond line", requestId: "p0-run-1", sourceThread: "thread-7", waitSec: 30 },
    });
    assert.notEqual(run.isError, true, JSON.stringify(run));
    assert.equal(run.structuredContent.status, "done", JSON.stringify(run.structuredContent));
    assert.match(run.structuredContent.answer, /P0 hello run/);
    assert.match(run.structuredContent.url, new RegExp(`^${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\?conv=\\d+$`));
    const rec = fleet.index.get(run.structuredContent.conversationId);
    assert.ok(rec, "会话应登记到索引");
    assert.equal(rec.title, "[t3:thread-7] P0 hello run");
    assert.equal(rec.named, true);
    assert.deepEqual(run.structuredContent.consultations, []);

    // 同一 requestId 重复提交不应报错（幂等由 pi-durable 保证）
    const dup = await client.callTool({ name: "foreman_run", arguments: { env: "env_a", task: "dup", waitSec: 30 } });
    assert.equal(dup.structuredContent.status, "done");

    // foreman_run({ waitSec: 2 }) 超时 → running（含 liveSummary + progress 通知），再 foreman_wait 拿到完整 answer
    const progress = [];
    slowMode.on = true;
    slowRelease = null;
    const running = await client.callTool({
      name: "foreman_run",
      arguments: { env: "env_a", task: "SLOW_TASK p0", waitSec: 2 },
    }, undefined, {
      // 带 progressToken：settle 期间通过 notifications/progress 回传 liveSummary
      onprogress: (p) => progress.push(p),
      progressToken: 1,
    });
    slowMode.on = false;
    assert.equal(running.structuredContent.status, "running", JSON.stringify(running.structuredContent));
    assert.match(String(running.structuredContent.liveSummary), /turn=\d+/);
    assert.ok(progress.length >= 1, "应收到至少一条 progress 通知");
    assert.ok(progress.every((p) => typeof p.progress === "number" && typeof p.message === "string"), JSON.stringify(progress));
    await waitUntil(() => typeof slowRelease === "function", { label: "faux 停在 SLOW_TASK" });
    slowRelease();
    slowRelease = null;
    const final = await client.callTool({
      name: "foreman_wait",
      arguments: { conversationId: running.structuredContent.conversationId, submissionId: running.structuredContent.submissionId, waitSec: 30 },
    });
    assert.equal(final.structuredContent.status, "done", JSON.stringify(final.structuredContent));
    assert.match(final.structuredContent.answer, /SLOW_TASK p0/);

    // foreman_send：同一会话继续对话
    const sent = await client.callTool({ name: "foreman_send", arguments: { conversationId: run.structuredContent.conversationId, text: "follow-up from MCP", waitSec: 30 } });
    assert.equal(sent.structuredContent.status, "done", JSON.stringify(sent.structuredContent));
    assert.equal(sent.structuredContent.conversationId, run.structuredContent.conversationId);
    assert.match(sent.structuredContent.answer, /follow-up from MCP/);

    // foreman_read：行范围 + listOnly
    const sample = join(dirA, "lines.txt");
    writeFileSync(sample, Array.from({ length: 12 }, (_, i) => `L${i + 1}`).join("\n") + "\n");
    const read = await client.callTool({ name: "foreman_read", arguments: { env: "env_a", path: sample, startLine: 3, maxLines: 4 } });
    assert.equal(read.isError, undefined, JSON.stringify(read));
    assert.deepEqual(read.structuredContent.lines, ["L3", "L4", "L5", "L6"]);
    assert.equal(read.structuredContent.truncated, true, "只读到第 6 行，后面还有内容 → truncated");
    const readAll = await client.callTool({ name: "foreman_read", arguments: { env: "env_a", path: sample, startLine: 1, maxLines: 20 } });
    assert.equal(readAll.structuredContent.lines.length, 12);
    assert.equal(readAll.structuredContent.truncated, false);
    const readTail = await client.callTool({ name: "foreman_read", arguments: { env: "env_a", path: sample, startLine: 11 } });
    assert.deepEqual(readTail.structuredContent.lines, ["L11", "L12"]);
    const list = await client.callTool({ name: "foreman_read", arguments: { env: "env_a", path: dirA, listOnly: true } });
    assert.ok(list.structuredContent.entries.some((e) => e.name === "lines.txt" && !e.isDir));
    assert.ok(list.structuredContent.entries.some((e) => e.name === "sub" && e.isDir));
    const badEnv = await client.callTool({ name: "foreman_read", arguments: { env: "nope", path: "/x" } });
    assert.equal(badEnv.isError, true);
    assert.match(badEnv.content[0].text, /未知环境/);

    // foreman_inspect：exec / status / log
    const exec = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_a", op: "exec", cmd: "echo INSPECT_OK", cwd: dirA } });
    assert.equal(exec.structuredContent.ok, true, JSON.stringify(exec.structuredContent));
    assert.match(exec.structuredContent.output, /INSPECT_OK/);
    assert.equal(exec.structuredContent.exitCode, 0);
    const missingCmd = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_a", op: "exec" } });
    assert.equal(missingCmd.isError, true);

    execFileSync("git", ["init", "-q", repoDir]);
    execFileSync("git", ["-C", repoDir, "config", "user.email", "p0@example.com"]);
    execFileSync("git", ["-C", repoDir, "config", "user.name", "p0"]);
    writeFileSync(join(repoDir, "a.txt"), "hello\n");
    execFileSync("git", ["-C", repoDir, "add", "a.txt"]);
    execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "p0 initial commit"]);
    writeFileSync(join(repoDir, "a.txt"), "hello changed\n");
    const status = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_a", op: "status", cwd: repoDir } });
    assert.equal(status.structuredContent.ok, true, JSON.stringify(status.structuredContent));
    assert.match(status.structuredContent.output, /## /);
    assert.match(status.structuredContent.output, /M a.txt/);
    const log = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_a", op: "log", cwd: repoDir } });
    assert.match(log.structuredContent.output, /p0 initial commit/);
    const diff = await client.callTool({ name: "foreman_inspect", arguments: { env: "env_a", op: "diff", cwd: repoDir, mode: "numstat" } });
    assert.match(diff.structuredContent.output, /a\.txt/);

    // foreman_abort
    const abort = await client.callTool({ name: "foreman_abort", arguments: { conversationId: run.structuredContent.conversationId } });
    assert.deepEqual(abort.structuredContent, { ok: true, conversationId: run.structuredContent.conversationId });
    const abortMissing = await client.callTool({ name: "foreman_abort", arguments: { conversationId: 999999 } });
    assert.equal(abortMissing.isError, true);

    // 未知工具 → isError 结果（非崩溃）
    const unknown = await client.callTool({ name: "foreman_nope", arguments: {} });
    assert.equal(unknown.isError, true);
  } finally {
    await client.close().catch(() => {});
  }
});

// ── 3. foreman mcp stdio 代理子进程 ─────────────────────────────────────────
await section("3. foreman mcp stdio 代理子进程", async () => {
  const runProxy = async (env) => {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/cli.mjs", "mcp", "--url", origin], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "stdio-test", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "foreman_envs", arguments: { probe: true } } });
    child.stdin.end();
    const exitCode = await new Promise((resolve, reject) => {
      child.once("close", resolve);
      child.once("error", reject);
    });
    return { exitCode, stdout, stderr };
  };

  // 无 token（loopback）
  const r1 = await runProxy({});
  assert.equal(r1.exitCode, 0, `stderr: ${r1.stderr}`);
  const frames1 = r1.stdout.split("\n").filter(Boolean);
  assert.ok(frames1.length >= 3, `stdout 帧数异常: ${JSON.stringify(r1.stdout)}`);
  for (const line of frames1) {
    const obj = JSON.parse(line);
    assert.equal(obj.jsonrpc, "2.0", `stdout 被污染: ${line}`);
  }
  const byId = Object.fromEntries(frames1.map((l) => [JSON.parse(l).id, JSON.parse(l)]));
  assert.equal(byId[1].result.protocolVersion, "2025-06-18");
  assert.ok(byId[1].result.serverInfo);
  const names = byId[2].result.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [...FOREMAN_MCP_TOOLS].sort());
  const envsCall = byId[3].result.structuredContent ?? byId[3].result;
  assert.ok(Array.isArray(envsCall.envs), JSON.stringify(envsCall));
  assert.ok(envsCall.envs.some((e) => e.name === "env_a" && e.status?.ok === true), JSON.stringify(envsCall));

  // 带 FOREMAN_TOKEN
  const r2 = await runProxy({ FOREMAN_TOKEN: TOKEN });
  assert.equal(r2.exitCode, 0, `stderr: ${r2.stderr}`);
  const frames2 = r2.stdout.split("\n").filter(Boolean);
  assert.ok(frames2.length >= 3);
  for (const line of frames2) assert.equal(JSON.parse(line).jsonrpc, "2.0", `stdout 被污染: ${line}`);
  const list2 = frames2.map((l) => JSON.parse(l)).find((m) => m.id === 2);
  assert.deepEqual(list2.result.tools.map((t) => t.name).sort(), [...FOREMAN_MCP_TOOLS].sort());
  const call2 = frames2.map((l) => JSON.parse(l)).find((m) => m.id === 3);
  assert.ok(call2.result.structuredContent.envs.some((e) => e.name === "env_b"));
});

try {
  if (svc) await svc.close();
  if (harness) await harness.close(CONTEXT);
  if (envs) await envs.closeAll();
} catch (e) {
  console.error(`清理失败: ${e?.message ?? e}`);
}
rmSync(dir, { recursive: true, force: true });
if (failures > 0) {
  console.error(`\n❌ test/mcp-p0.mjs: ${failures} 项失败`);
  process.exit(1);
}
console.log("✅ test/mcp-p0.mjs 全部通过");
