/**
 * 宿主机侧 MCP Client 桥接（§方式 2）：
 *   - 在 foreman serve 所在的 Mac / 宿主机拉起或连接 MCP Server（stdio / Streamable HTTP），
 *     继承宿主机代理（cfg.proxy）与 CA 证书，把远端工具注册进 pi-durable Registry；
 *   - 默认内置绑定依赖 `pi-web-access`（其独立 `dist/mcp-cli.js` 不依赖 pi-coding-agent / 原生 pi CLI），
 *     默认开启 web_search / fetch_content / get_search_content / source_check（可通过 cfg.mcp.webAccess = false 关闭）；
 *   - 支持用户通过 cfg.mcp.servers 挂载任意其他 stdio / HTTP MCP Server，支持 /api/reload 热重载。
 */
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { truncate } from "./projection.mjs";

const require = createRequire(import.meta.url);

const CONNECT_TIMEOUT_MS = 15_000;
const CALL_TIMEOUT_MS = 120_000;
const CLOSE_TIMEOUT_MS = 2_500;
const STDERR_LINE_LIMIT = 400;

/** 绝不允许被外部 MCP 工具无前缀覆盖的核心工具名（原生工具 + foreman 状态机 / 协作工具） */
export const CORE_PROTECTED_TOOLS = Object.freeze(new Set([
  "read",
  "write",
  "edit",
  "bash",
  "powershell",
  "read_skill",
  "submit_plan",
  "ask_user",
  "report_artifacts",
  "ask_teacher",
  "list_envs",
  "ask_peer",
  "spawn",
  "collect_spawn",
]));

/** 解析本项目直接依赖的 `pi-web-access/dist/mcp-cli.js` 绝对路径；未安装时返回 null */
export function resolveBundledWebAccessCli() {
  try {
    const pkgPath = require.resolve("pi-web-access/package.json");
    const cliPath = join(dirname(pkgPath), "dist", "mcp-cli.js");
    return existsSync(cliPath) ? cliPath : null;
  } catch {
    return null;
  }
}

/**
 * 为 stdio 子进程构造环境变量：继承当前进程环境（含 CA 兜底），叠加 cfg.proxy 与单服务器 env。
 * 只保留字符串键值，避免 spawn 参数里混入 undefined / 非字符串。
 */
export function buildProxyEnv(proxyCfg = {}, extraEnv = {}) {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") out[k] = v;
  }
  if (proxyCfg?.http) {
    out.http_proxy = proxyCfg.http;
    out.HTTP_PROXY = proxyCfg.http;
  }
  if (proxyCfg?.https) {
    out.https_proxy = proxyCfg.https;
    out.HTTPS_PROXY = proxyCfg.https;
  }
  if (proxyCfg?.noProxy) {
    out.no_proxy = proxyCfg.noProxy;
    out.NO_PROXY = proxyCfg.noProxy;
  }
  if (extraEnv && typeof extraEnv === "object") {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (v !== undefined && v !== null) out[String(k)] = String(v);
    }
  }
  return out;
}

/** 把 MCP Server 的 inputSchema 规范成 pi-ai/validateToolArguments 接受的 JSON Schema */
function normalizeToolParameters(rawSchema) {
  const cloned = rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)
    ? structuredClone(rawSchema)
    : {};
  if (!cloned.type) cloned.type = "object";
  if (cloned.type === "object" && (!cloned.properties || typeof cloned.properties !== "object")) {
    cloned.properties = {};
  }
  delete cloned.$schema;
  return cloned;
}

/** 将 MCP CallToolResult.content[] 转成 pi-durable ToolExecutionResult.output */
function convertMcpContent(content) {
  if (!Array.isArray(content) || content.length === 0) return [];
  const out = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      out.push({ type: "text", text: block.text });
    } else if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
      out.push({ type: "image", data: block.data, mimeType: block.mimeType });
    } else {
      out.push({ type: "text", text: JSON.stringify(block) });
    }
  }
  return out;
}

function describe(e) {
  return String(e?.message ?? e);
}

function combineSignals(contextSignal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!contextSignal) return timeoutSignal;
  return AbortSignal.any([contextSignal, timeoutSignal]);
}

async function closeQuietly(client, transport) {
  const timer = new Promise((r) => {
    const t = setTimeout(r, CLOSE_TIMEOUT_MS);
    t.unref?.();
  });
  await Promise.race([
    Promise.allSettled([
      client?.close?.().catch(() => {}),
      transport?.close?.().catch(() => {}),
    ]),
    timer,
  ]);
}

function resolvedServerSpecs(cfg) {
  const mcpCfg = cfg?.mcp ?? {};
  const configured = mcpCfg.servers && typeof mcpCfg.servers === "object" ? mcpCfg.servers : {};
  const specs = new Map();

  for (const [name, spec] of Object.entries(configured)) {
    if (!spec || typeof spec !== "object" || spec.enabled === false) continue;
    specs.set(name, { ...spec, bundled: false });
  }

  // 内置 pi-web-access 默认挂为 "web"（prefix: false），除非显式禁用或用户自己定义了 web
  if (mcpCfg.webAccess !== false && !("web" in configured)) {
    const cliPath = resolveBundledWebAccessCli();
    if (cliPath) {
      specs.set("web", {
        command: process.execPath,
        args: [cliPath],
        prefix: false,
        bundled: true,
      });
    }
  }
  return specs;
}

function chooseToolName(serverName, rawName, spec, usedNames) {
  let candidate;
  if (spec.prefix === false) {
    candidate = CORE_PROTECTED_TOOLS.has(rawName) || usedNames.has(rawName)
      ? `${serverName}__${rawName}`
      : rawName;
  } else if (typeof spec.prefix === "string" && spec.prefix.trim()) {
    candidate = `${spec.prefix.trim()}_${rawName}`;
  } else {
    candidate = `${serverName}__${rawName}`;
  }
  while (usedNames.has(candidate)) {
    candidate = `${candidate}_mcp`;
  }
  usedNames.add(candidate);
  return candidate;
}

function createTransportFor(serverName, spec, cfg, stderrBuf) {
  if (spec.url) {
    const opts = spec.headers && typeof spec.headers === "object"
      ? { requestInit: { headers: { ...spec.headers } } }
      : undefined;
    return { kind: "http", transport: new StreamableHTTPClientTransport(new URL(spec.url), opts) };
  }
  const transport = new StdioClientTransport({
    command: spec.command,
    args: Array.isArray(spec.args) ? spec.args.map(String) : [],
    env: buildProxyEnv(cfg?.proxy, spec.env),
    ...(spec.cwd ? { cwd: spec.cwd } : {}),
    stderr: "pipe",
  });
  transport.stderr?.on("data", (chunk) => {
    const line = String(chunk).trimEnd();
    if (!line) return;
    stderrBuf.push(truncate(line, STDERR_LINE_LIMIT));
    if (stderrBuf.length > 8) stderrBuf.shift();
    if (process.env.PI_FOREMAN_DEBUG) console.error(`[host-mcp:${serverName}] ${line}`);
  });
  return { kind: "stdio", transport };
}

/**
 * 创建宿主机 MCP Client 管理器。
 * - start(): 并发连接所有启用的 MCP Server 并往 registry 安装工具扩展；单个 server 失败不阻断整体启动；
 * - reload(nextCfg): 替换配置、卸载旧扩展、关闭旧连接并重新连接；
 * - closeAll(): 优雅关闭全部 stdio 子进程与 HTTP 连接；
 * - status(): 返回脱敏后的只读状态列表（不含 env / headers 等敏感配置）。
 */
export function createHostMcpManager({ cfg, registry }) {
  let currentCfg = cfg;
  /** @type {Map<string, object>} serverName -> entry */
  const entries = new Map();
  let closing = false;

  async function connectServer(serverName, spec) {
    const stderrBuf = [];
    const { kind, transport } = createTransportFor(serverName, spec, currentCfg, stderrBuf);
    const client = new Client({ name: "pi-foreman-host", version: "0.1.2" });
    const connectSignal = AbortSignal.timeout(spec.timeoutMs ? Math.min(spec.timeoutMs, 30_000) : CONNECT_TIMEOUT_MS);

    try {
      await client.connect(transport, { signal: connectSignal });
      const listed = await client.listTools(undefined, { signal: connectSignal });
      return {
        ok: true,
        kind,
        client,
        transport,
        rawTools: Array.isArray(listed?.tools) ? listed.tools : [],
        stderrBuf,
      };
    } catch (err) {
      await closeQuietly(client, transport);
      const tail = stderrBuf.length ? ` (${stderrBuf.join(" | ")})` : "";
      throw new Error(`${describe(err)}${tail}`);
    }
  }

  function makeBridgedTool(entry, rawTool, exposedName) {
    const rawName = rawTool.name;
    const prefixNote = `[Host MCP: ${entry.name}${entry.spec.bundled ? " (built-in)" : ""}] `;
    const description = rawTool.description
      ? `${prefixNote}${rawTool.description}`
      : `${prefixNote}Call MCP tool "${rawName}"`;
    const parameters = normalizeToolParameters(rawTool.inputSchema);

    return defineTool({
      name: exposedName,
      description,
      parameters,
      replay: "unsafe",
      execute: async (args, _api, context) => {
        if (closing) {
          return { isError: true, output: [{ type: "text", text: `MCP server "${entry.name}" 正在关闭` }] };
        }
        const timeoutMs = entry.spec.timeoutMs ?? CALL_TIMEOUT_MS;
        const invokeOnce = () => {
          const signal = combineSignals(context?.abortSignal, timeoutMs);
          return entry.client.callTool({ name: rawName, arguments: args ?? {} }, undefined, { signal, timeout: timeoutMs });
        };

        let res;
        try {
          res = await invokeOnce();
        } catch (err) {
          if (context?.abortSignal?.aborted || closing) {
            return { isError: true, output: [{ type: "text", text: `[host-mcp:${entry.name}] 已中止: ${describe(err)}` }] };
          }
          // 若底层 stdio 子进程意外退出或连接断开，透明重连一次再重试
          try {
            entry.reconnectPromise ??= (async () => {
              await closeQuietly(entry.client, entry.transport);
              const fresh = await connectServer(entry.name, entry.spec);
              entry.client = fresh.client;
              entry.transport = fresh.transport;
            })().finally(() => {
              entry.reconnectPromise = null;
            });
            await entry.reconnectPromise;
            res = await invokeOnce();
          } catch (retryErr) {
            return {
              isError: true,
              output: [{ type: "text", text: `[host-mcp:${entry.name}/${rawName}] 调用失败: ${describe(retryErr)}` }],
            };
          }
        }

        const blocks = convertMcpContent(res?.content);
        if (blocks.length === 0 && res?.structuredContent !== undefined) {
          blocks.push({ type: "text", text: JSON.stringify(res.structuredContent) });
        }
        return {
          output: blocks.length ? blocks : [{ type: "text", text: "(MCP tool returned empty output)" }],
          ...(res?.isError ? { isError: true } : {}),
        };
      },
    });
  }

  async function syncAll() {
    closing = false;
    const specs = resolvedServerSpecs(currentCfg);
    const usedNames = new Set(CORE_PROTECTED_TOOLS);

    // 1. 清理不再启用或需要重建的旧连接
    for (const [name, old] of [...entries.entries()]) {
      if (old.extension && registry) {
        try { registry.uninstall(old.extension); } catch { /* ignore */ }
      }
      await closeQuietly(old.client, old.transport);
      entries.delete(name);
    }

    if (specs.size === 0) return status();

    // 2. 并发连接所有启用的 MCP Server
    const jobs = [...specs.entries()].map(async ([name, spec]) => {
      try {
        const connected = await connectServer(name, spec);
        return { name, spec, ...connected };
      } catch (err) {
        return {
          name,
          spec,
          ok: false,
          kind: spec.url ? "http" : "stdio",
          error: describe(err),
        };
      }
    });

    const results = await Promise.all(jobs);
    for (const r of results) {
      if (!r.ok) {
        entries.set(r.name, {
          name: r.name,
          spec: r.spec,
          ok: false,
          transportKind: r.kind,
          tools: [],
          error: r.error,
          client: null,
          transport: null,
          extension: null,
        });
        continue;
      }

      const entry = {
        name: r.name,
        spec: r.spec,
        ok: true,
        transportKind: r.kind,
        client: r.client,
        transport: r.transport,
        tools: [],
        extension: null,
        reconnectPromise: null,
      };
      const bridged = [];
      for (const rawTool of r.rawTools) {
        if (!rawTool?.name) continue;
        const exposedName = chooseToolName(r.name, rawTool.name, r.spec, usedNames);
        entry.tools.push(exposedName);
        bridged.push(makeBridgedTool(entry, rawTool, exposedName));
      }
      if (bridged.length > 0 && registry) {
        entry.extension = defineExtension({
          name: `foreman-mcp:${r.name}`,
          tools: bridged,
        });
        registry.install(entry.extension);
      }
      entries.set(r.name, entry);
    }
    return status();
  }

  function status() {
    return [...entries.values()].map((e) => ({
      name: e.name,
      ok: Boolean(e.ok),
      transport: e.transportKind,
      bundled: Boolean(e.spec?.bundled),
      toolCount: e.tools.length,
      tools: [...e.tools],
      ...(e.error ? { error: e.error } : {}),
    }));
  }

  async function closeAll() {
    closing = true;
    const all = [...entries.values()];
    entries.clear();
    await Promise.allSettled(all.map(async (e) => {
      if (e.extension && registry) {
        try { registry.uninstall(e.extension); } catch { /* ignore */ }
      }
      await closeQuietly(e.client, e.transport);
    }));
  }

  return {
    start: () => syncAll(),
    reload: async (nextCfg) => {
      currentCfg = nextCfg;
      return await syncAll();
    },
    closeAll,
    status,
  };
}
