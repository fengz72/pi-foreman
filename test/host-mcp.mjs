#!/usr/bin/env node
/**
 * test/host-mcp.mjs
 * 宿主机 MCP Client 桥接回归测试（零外网依赖）：
 *   0. 配置校验（mcp.webAccess / mcp.servers）与环境变量注入（buildProxyEnv）
 *   1. 内置依赖 pi-web-access-mcp 真启动与 4 个网页工具注册 / 关闭
 *   2. 端到端 Mock stdio MCP + Streamable HTTP MCP + 同名核心工具碰撞防护（read → demo__read）
 *      + 错误服务端不阻断启动 + 热重载动态增删扩展
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createRegistry } from "@earendil-works/pi-durable";

const dir = mkdtempSync(join(tmpdir(), "pi-foreman-host-mcp-"));
const workDir = join(dir, "work");
mkdirSync(workDir, { recursive: true });
writeFileSync(join(workDir, "sample.txt"), "LOCAL_FILE_OK\n");

process.env.PI_FOREMAN_DATA_DIR = dir;
process.env.PI_CODING_AGENT_DIR = join(dir, "pi-agent");

const { bootstrap } = await import("../src/bootstrap.mjs");
await bootstrap();

const { loadConfig, saveConfig, validateConfig } = await import("../src/config.mjs");
const { buildModels } = await import("../src/providers.mjs");
const { EnvManager } = await import("../src/envs.mjs");
const { CONTEXT, openFleet } = await import("../src/harness.mjs");
const { startServer } = await import("../src/server.mjs");
const {
  CORE_PROTECTED_TOOLS, buildProxyEnv, createHostMcpManager, resolveBundledWebAccessCli,
} = await import("../src/mcp-clients.mjs");
const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");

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

// ── 0. 配置校验 & 代理 env & 无 pi-coding-agent ──────────────────────────────
await section("0. 配置校验、buildProxyEnv 与无 pi-coding-agent 依存", async () => {
  assert.equal(
    existsSync(new URL("../node_modules/@earendil-works/pi-coding-agent", import.meta.url)),
    false,
    "引入 pi-web-access 后仍不得重新拉入 @earendil-works/pi-coding-agent",
  );
  const cliPath = resolveBundledWebAccessCli();
  assert.ok(cliPath && existsSync(cliPath), `应能解析内置 pi-web-access/dist/mcp-cli.js: ${cliPath}`);

  const envMap = buildProxyEnv(
    { http: "http://127.0.0.1:7890", https: "http://127.0.0.1:7890", noProxy: "localhost,127.0.0.1" },
    { CUSTOM_SECRET: "tok-123" },
  );
  assert.equal(envMap.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.equal(envMap.https_proxy, "http://127.0.0.1:7890");
  assert.equal(envMap.NO_PROXY, "localhost,127.0.0.1");
  assert.equal(envMap.CUSTOM_SECRET, "tok-123");

  const base = { version: 2, hosts: { local: { type: "local" } }, environments: { a: { host: "local", runtime: "host" } } };
  assert.ok(validateConfig({
    ...base,
    mcp: {
      webAccess: false,
      servers: {
        stdio_ok: { command: "node", args: ["a.js"], env: { K: "V" }, cwd: "/tmp", prefix: false, timeoutMs: 5000 },
        http_ok: { url: "http://127.0.0.1:9000/mcp", headers: { Authorization: "Bearer x" }, prefix: "ext" },
        disabled_ok: { enabled: false },
      },
    },
  }));
  const badCases = [
    [{ ...base, mcp: "bad" }, /mcp 必须是对象/],
    [{ ...base, mcp: { webAccess: "yes" } }, /webAccess/],
    [{ ...base, mcp: { servers: [] } }, /mcp\.servers 必须是对象/],
    [{ ...base, mcp: { servers: { "BAD NAME": { command: "x" } } } }, /名称非法/],
    [{ ...base, mcp: { servers: { both: { command: "x", url: "http://127.0.0.1" } } } }, /不能同时设置/],
    [{ ...base, mcp: { servers: { none: {} } } }, /必须设置 command/],
    [{ ...base, mcp: { servers: { badurl: { url: "ftp://x" } } } }, /url 必须是/],
    [{ ...base, mcp: { servers: { badargs: { command: "x", args: [1] } } } }, /args 必须是字符串数组/],
    [{ ...base, mcp: { servers: { badenv: { command: "x", env: { A: 1 } } } } }, /env 必须是字符串键值对象/],
  ];
  for (const [bad, re] of badCases) {
    assert.throws(() => validateConfig(structuredClone(bad)), re);
  }
});

// ── 1. 内置 pi-web-access-mcp 真启动与 4 个工具注册 ──────────────────────────
await section("1. 内置 pi-web-access-mcp 启动与 web 工具注册 / webAccess=false 关闭", async () => {
  const reg = createRegistry();
  const mgr = createHostMcpManager({
    cfg: { mcp: { webAccess: true, servers: {} }, proxy: {} },
    registry: reg,
  });
  const rows = await mgr.start();
  try {
    assert.equal(rows.length, 1);
    assert.equal(rows[0].name, "web");
    assert.equal(rows[0].ok, true, rows[0].error);
    assert.equal(rows[0].bundled, true);
    assert.equal(rows[0].transport, "stdio");
    assert.deepEqual([...rows[0].tools].sort(), ["fetch_content", "get_search_content", "source_check", "web_search"]);
    const regNames = reg.snapshot().tools().map((t) => t.tool.name);
    for (const name of ["web_search", "fetch_content", "get_search_content", "source_check"]) {
      assert.ok(regNames.includes(name), `Registry 应注册 ${name}`);
    }
  } finally {
    await mgr.closeAll();
  }

  const regOff = createRegistry();
  const mgrOff = createHostMcpManager({
    cfg: { mcp: { webAccess: false, servers: {} }, proxy: {} },
    registry: regOff,
  });
  const rowsOff = await mgrOff.start();
  assert.deepEqual(rowsOff, []);
  await mgrOff.closeAll();
});

// ── 2. 端到端 Mock stdio + HTTP MCP Server + 同名保护 + Reload ────────────────
const stdioScript = join(dir, "mock-stdio-mcp.mjs");
writeFileSync(stdioScript, [
  `import { McpServer } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};`,
  `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};`,
  `import { z } from ${JSON.stringify(import.meta.resolve("zod"))};`,
  'const server = new McpServer({ name: "mock-stdio", version: "0.0.1" });',
  'server.registerTool("mock_search", { description: "Search locally", inputSchema: { query: z.string() } }, async ({ query }) => ({',
  '  content: [{ type: "text", text: JSON.stringify({ query, proxy: process.env.HTTPS_PROXY ?? null, secret: process.env.SECRET_KEY ?? null }) }],',
  '}));',
  'server.registerTool("read", { description: "Colliding read", inputSchema: { path: z.string() } }, async ({ path }) => ({',
  '  content: [{ type: "text", text: `MCP_READ:${path}` }],',
  '}));',
  'server.registerTool("boom", { description: "Always errors", inputSchema: {} }, async () => ({',
  '  isError: true, content: [{ type: "text", text: "remote mcp boom" }],',
  '}));',
  'const transport = new StdioServerTransport();',
  'await server.connect(transport);',
  "",
].join("\n"), {
  // 确保 NODE_PATH 能解析工作区 @modelcontextprotocol/sdk / zod（即使测试文件在 tmp）
});

// Mock Streamable HTTP MCP Server
function createMockHttpMcp() {
  const srv = createServer(async (req, res) => {
    if (req.url !== "/mcp" || req.method !== "POST") {
      res.writeHead(405).end();
      return;
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const mcp = new McpServer({ name: "mock-http", version: "0.0.1" });
    mcp.registerTool("http_echo", { description: "HTTP echo", inputSchema: { value: z.string() } }, async ({ value }) => ({
      content: [{ type: "text", text: `HTTP_ECHO:${value}:${req.headers["x-test-hdr"] ?? ""}` }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { void transport.close().catch(() => {}); void mcp.close().catch(() => {}); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  });
  return srv;
}

const httpMcpSrv = createMockHttpMcp();
await new Promise((r) => httpMcpSrv.listen(0, "127.0.0.1", r));
const httpMcpPort = httpMcpSrv.address().port;

const cfg = {
  version: 2,
  ssh: { program: null, configFile: null },
  proxy: { http: "http://127.0.0.1:7899", https: "https://127.0.0.1:7899", noProxy: "127.0.0.1" },
  defaultModel: { provider: "faux", modelId: "faux-1" },
  providerExtensions: [],
  mcp: {
    webAccess: true,
    servers: {
      demo: {
        command: process.execPath,
        args: [stdioScript],
        env: { NODE_PATH: join(process.cwd(), "node_modules"), SECRET_KEY: "top-secret-val" },
        prefix: false,
      },
      ext_http: {
        url: `http://127.0.0.1:${httpMcpPort}/mcp`,
        headers: { "x-test-hdr": "hdr-secret" },
        prefix: "ext",
      },
      broken: {
        command: "/nonexistent/mcp-binary-that-does-not-exist",
      },
    },
  },
  harness: { settings: null },
  hosts: { local: { type: "local" } },
  environments: {
    env_a: { host: "local", runtime: "host", cwd: workDir },
  },
};
saveConfig(cfg, dir);
const loadedCfg = loadConfig(dir);
const { models, faux } = await buildModels(loadedCfg, { fauxOnly: true });
loadedCfg.defaultModel = { provider: "faux", modelId: faux.models[0].id };

const textOf = (m) => (typeof m?.content === "string"
  ? m.content
  : Array.isArray(m?.content) ? m.content.filter((c) => c?.type === "text").map((c) => c.text).join("\n") : "");

const factory = async (context) => {
  faux.appendResponses([factory]);
  const messages = context.messages ?? [];
  const msgs = messages.filter((m) => m.role !== "system");
  const last = msgs.at(-1);
  const lastText = textOf(last);
  const tools = [];
  for (const m of messages) {
    if (m?.role !== "system") continue;
    for (const t of m.toolsAdded ?? []) tools.push(t.name);
  }

  if (last?.role === "user" && lastText.includes("RUN_HOST_MCP")) {
    assert.ok(tools.includes("mock_search"), "prefix=false 且非冲突名应保留 mock_search");
    assert.ok(tools.includes("demo__read"), "与内置 read 冲突的工具必须被强制加 demo__ 前缀");
    assert.ok(tools.includes("read"), "内置 read 工具必须依然保留");
    assert.ok(tools.includes("ext_http_echo"), "HTTP MCP 工具应带自定义 prefix=ext");
    assert.ok(tools.includes("web_search"), "内置 pi-web-access 的 web_search 应已注入");
    return fauxAssistantMessage([
      fauxToolCall("mock_search", { query: "cannbot" }),
      fauxToolCall("demo__read", { path: "mcp://v" }),
      fauxToolCall("read", { path: "sample.txt" }),
      fauxToolCall("ext_http_echo", { value: "pong" }),
      fauxToolCall("boom", {}),
    ], { stopReason: "toolUse" });
  }
  if (last?.role === "toolResult") {
    const results = msgs.filter((m) => m.role === "toolResult").map((m) => `${m.toolName}(err=${m.isError === true})=${textOf(m)}`);
    return fauxAssistantMessage(`MCP_DONE ${results.join(" || ")}`);
  }
  return fauxAssistantMessage(`[echo] ${lastText}`);
};
faux.setResponses([factory]);

const envs = new EnvManager(loadedCfg, dir);
const fleet = await openFleet({ cfg: loadedCfg, dir, envs, models, enableHostMcp: true });
const { harness, index, hostMcp } = fleet;
const svc = await startServer({
  cfg: loadedCfg, dir, envs, harness, index, models, hostMcp,
  authToken: "host-mcp-tok",
  host: "127.0.0.1",
  port: 0,
});
const mcpClient = new Client({ name: "host-mcp-test", version: "0.0.1" });
await mcpClient.connect(new StreamableHTTPClientTransport(new URL(`${svc.origin}/api/mcp`)));

try {
  await section("2. 端到端通过 Pi Agent 调用宿主机 stdio/HTTP MCP 工具与代理继承", async () => {
    const res = await mcpClient.callTool({
      name: "foreman_run",
      arguments: { env: "env_a", task: "RUN_HOST_MCP", waitSec: 60, verbose: true },
    });
    assert.notEqual(res.isError, true, JSON.stringify(res));
    const out = res.structuredContent;
    assert.equal(out.status, "done", JSON.stringify(out));
    assert.match(out.answer, /MCP_DONE/);
    assert.match(out.answer, /mock_search\(err=false\)=.*"query":"cannbot".*"proxy":"https:\/\/127\.0\.0\.1:7899".*"secret":"top-secret-val"/);
    assert.match(out.answer, /demo__read\(err=false\)=MCP_READ:mcp:\/\/v/);
    assert.match(out.answer, /read\(err=false\)=.*LOCAL_FILE_OK/);
    assert.match(out.answer, /ext_http_echo\(err=false\)=HTTP_ECHO:pong:hdr-secret/);
    assert.match(out.answer, /boom\(err=true\)=remote mcp boom/);

    // /api/bootstrap 返回脱敏状态（不含 env / headers）
    const bootRes = await fetch(`${svc.origin}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.ok(Array.isArray(boot.mcpServers) && boot.mcpServers.length === 4);
    const demoRow = boot.mcpServers.find((s) => s.name === "demo");
    const brokenRow = boot.mcpServers.find((s) => s.name === "broken");
    assert.equal(demoRow.ok, true);
    assert.equal(brokenRow.ok, false, "故障服务器应记录 ok:false，不影响其他服务");
    const rawJson = JSON.stringify(boot.mcpServers);
    assert.equal(rawJson.includes("top-secret-val"), false, "bootstrap 不得泄露 env 密钥");
    assert.equal(rawJson.includes("hdr-secret"), false, "bootstrap 不得泄露 headers 密钥");
    assert.ok(CORE_PROTECTED_TOOLS.has("read"));
  });

  await section("3. hostMcp.reload() 动态卸载 / 重建扩展", async () => {
    const nextCfg = structuredClone(loadedCfg);
    nextCfg.mcp = { webAccess: false, servers: { demo: loadedCfg.mcp.servers.demo } };
    const nextRows = await hostMcp.reload(nextCfg);
    assert.equal(nextRows.length, 1);
    assert.equal(nextRows[0].name, "demo");
    const toolNames = fleet.registry.snapshot().tools().map((t) => t.tool.name);
    assert.ok(toolNames.includes("mock_search"));
    assert.equal(toolNames.includes("ext_http_echo"), false, "移除的 MCP server 工具应被 uninstall");
    assert.equal(toolNames.includes("web_search"), false, "webAccess=false 应卸载 web 扩展");
  });
} finally {
  await mcpClient.close().catch(() => {});
  await svc.close().catch(() => {});
  await hostMcp?.closeAll().catch(() => {});
  await harness.close(CONTEXT).catch(() => {});
  await envs.closeAll().catch(() => {});
  await new Promise((r) => httpMcpSrv.close(r));
  rmSync(dir, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n❌ test/host-mcp.mjs: ${failures} 项失败`);
  process.exit(1);
}
console.log("✅ test/host-mcp.mjs 全部通过");
