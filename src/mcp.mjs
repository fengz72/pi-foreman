/**
 * 无状态 MCP（Model Context Protocol）Server —— 让上层 T3 Code / 任意 MCP 客户端
 * 以「单向、安全、短阻塞」方式驱动 pi-foreman 在各环境执行任务并回传精简状态。
 *
 * 🔴 约束：
 *   - 每个 HTTP 请求 new 一个 McpServer + StreamableHTTPServerTransport（无会话状态），
 *     绝不调用 openFleet / 创建第二个 Harness；只复用 startServer 传入的 harness。
 *   - 本文件不解析 pi-durable / pi-ai 原始记录形状，一律经 projection.mjs 的 DTO 读取。
 *   - 阻塞等待默认 45s；超时返回 status:"running"，由 foreman_wait 续等。
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { CONTEXT, createEnvConversation } from "./harness.mjs";
import { resolveDefaultModel } from "./providers.mjs";
import { getEnvWorkspaces, resolveWorkspaceFor } from "./config.mjs";
import { AsksDoc } from "./docs.mjs";
import {
  entryToText, projectExec, projectFileInfo, projectLive, projectSubmission, truncate,
} from "./projection.mjs";

const DEFAULT_ORIGIN = "http://127.0.0.1:8788";
const PROGRESS_MIN_INTERVAL_MS = 500;

const EXEC_OUTPUT_LIMIT = 8192;
const GIT_OUTPUT_LIMIT = 65536;
const ANSWER_LIMIT = 2000;

export const FOREMAN_MCP_TOOLS = Object.freeze([
  "foreman_envs", "foreman_run", "foreman_send", "foreman_wait", "foreman_abort", "foreman_read", "foreman_inspect",
]);

// ── 工具函数 ─────────────────────────────────────────────────────────────────

function errorResult(message) {
  return { isError: true, structuredContent: { ok: false, error: String(message) }, content: [{ type: "text", text: JSON.stringify({ ok: false, error: String(message) }) }] };
}

/** 普通对象结果 → 标准 CallToolResult（structuredContent + 同内容的单条 text） */
function toToolResult(result) {
  if (!result || typeof result !== "object" || Array.isArray(result) || "content" in result) return result;
  const text = JSON.stringify(result);
  return { structuredContent: result, content: [{ type: "text", text }] };
}

/** registerTool 包装：handler 返回普通 DTO 即可 */
function registerTool(server, name, config, handler) {
  return server.registerTool(name, config, async (...args) => toToolResult(await handler(...args)));
}

function describe(e) {
  return String(e?.message ?? e);
}

/** 把 MCP 请求里的 progressToken 变成 progress 回调（无 token 时返回 undefined） */
function progressFrom(extra) {
  const token = extra?._meta?.progressToken;
  if (token === undefined || token === null || typeof extra?.sendNotification !== "function") return undefined;
  let step = 0;
  return ({ message } = {}) => {
    step += 1;
    Promise.resolve(extra.sendNotification({
      method: "notifications/progress",
      params: { progressToken: token, progress: step, ...(message ? { message } : {}) },
    })).catch(() => {});
  };
}

function summarizeLive(live) {
  const parts = [`turn=${live.turns ?? 0}`];
  const running = (live.tools ?? []).filter((t) => t && (t.status === "running" || t.status === "pending")).map((t) => t.name).filter(Boolean);
  if (running.length) parts.push(`tools=${running.join(",")}`);
  if (live.generation) parts.push("generating");
  if (!live.running) parts.push("idle");
  return parts.join(" ");
}

async function consultationsFor(deps, convId) {
  try {
    const snap = await deps.harness.snapshot(AsksDoc, CONTEXT);
    return Object.values(snap?.items ?? {})
      .filter((a) => a && Number(a.fromConversationId) === convId)
      .map((a) => ({
        id: a.id,
        status: a.status,
        toEnv: a.toEnv ?? null,
        toConversationId: a.toConversationId === undefined ? null : Number(a.toConversationId),
        question: a.question ?? null,
        ...(a.answer ? { answer: truncate(a.answer, ANSWER_LIMIT) } : {}),
        ...(a.error ? { error: a.error } : {}),
        createdAt: a.createdAt ?? null,
        updatedAt: a.updatedAt ?? null,
      }));
  } catch {
    return [];
  }
}

// ── settle：短阻塞等待 + 超时回传 running ────────────────────────────────────

/**
 * 等待一次 submission 结算。
 * - waitSec > 0：与超时赛跑；超时返回 status:"running"（带 liveSummary）。
 * - waitSec === 0：不等待，直接返回 running。
 */
export async function settle(deps, conv, sub, { waitSec = 45, verbose = false, progress } = {}) {
  const convId = Number(conv.id);
  const subId = Number(sub.id);
  const url = `${(deps.getOrigin?.() ?? DEFAULT_ORIGIN).replace(/\/+$/, "")}/?conv=${convId}`;
  const base = { conversationId: convId, submissionId: subId, mode: "execute", url };

  let lastSummary = "";
  let lastEmitAt = 0;
  const updateSummary = (view) => {
    const next = summarizeLive(projectLive(view?.docs?.["pi.live"]));
    lastSummary = next;
    if (progress && next) {
      const now = Date.now();
      if (now - lastEmitAt >= PROGRESS_MIN_INTERVAL_MS) {
        lastEmitAt = now;
        progress({ message: next, liveSummary: next });
      }
    }
    return next;
  };

  let watch = null;
  try {
    if (typeof progress === "function") {
      watch = await conv.watch(CONTEXT);
      updateSummary(watch.value);
      watch.start(async (call) => {
        if (call?.kind !== "value") return;
        updateSummary(call.value);
      });
    }

    let settled = null;
    if (waitSec > 0) {
      let timer;
      settled = await Promise.race([
        sub.wait(CONTEXT),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(null), waitSec * 1000);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
    }

    if (settled === null) {
      if (watch) {
        updateSummary(watch.value);
      } else {
        const snap = await conv.watch(CONTEXT).catch(() => null);
        if (snap) {
          try { updateSummary(snap.value); } finally { await snap.stop().catch(() => {}); }
        }
      }
      return { ...base, status: "running", liveSummary: lastSummary };
    }

    const view = projectSubmission(settled);
    if (!view.ok) {
      const status = view.reason === "aborted" ? "aborted" : "failed";
      return { ...base, status, errorReason: view.error ?? view.status };
    }

    let answerText = "";
    if (view.answerEntryId !== undefined) {
      const entry = await deps.harness.commit((tx) => tx.entry(view.answerEntryId), CONTEXT);
      answerText = entryToText(entry);
    }
    const consultations = await consultationsFor(deps, convId);
    return {
      ...base,
      status: "done",
      answer: verbose ? answerText : truncate(answerText, ANSWER_LIMIT),
      consultations,
    };
  } finally {
    if (watch) await watch.stop().catch(() => {});
  }
}

// ── MCP Server ───────────────────────────────────────────────────────────────

export function createForemanMcpServer(deps) {
  const server = new McpServer({ name: "pi-foreman", version: "0.1.0" });

  const envNames = () => Object.keys(deps.cfg.environments ?? {});
  const requireEnv = (env) => deps.cfg.environments?.[env];

  // 1. foreman_envs
  registerTool(server, "foreman_envs", {
    description: "List pi-foreman execution environments (name, cwd, description, workspaces, probe status).",
    inputSchema: { probe: z.boolean().default(true) },
  }, async ({ probe }) => {
    const names = envNames();
    const probes = probe
      ? await Promise.all(names.map((name) => Promise.resolve(deps.probeEnv(name)).catch((e) => ({ ok: false, error: describe(e) }))))
      : names.map(() => null);
    const envs = names.map((name, i) => {
      const e = deps.cfg.environments[name];
      const p = probes[i];
      return {
        name,
        cwd: e.cwd ?? null,
        description: e.description ?? null,
        workspaces: getEnvWorkspaces(deps.cfg, name).map((w) => ({
          cwd: w.cwd,
          name: w.name ?? null,
          ...(w.model ? { model: w.model } : {}),
          ...(w.thinkingLevel ? { thinkingLevel: w.thinkingLevel } : {}),
          ...(w.implicit ? { implicit: true } : {}),
        })),
        status: p === null ? null : {
          ok: Boolean(p?.ok),
          mode: p?.mode ?? null,
          os: p?.os ?? null,
          arch: p?.arch ?? null,
          connectMs: p?.connectMs ?? null,
          latencyGrade: p?.latencyGrade ?? null,
          error: p?.ok ? null : (p?.error ?? "未知错误"),
        },
      };
    });
    return { envs };
  });

  // 2. foreman_run
  registerTool(server, "foreman_run", {
    description: "Submit a task to an environment as a new conversation and wait up to waitSec for the answer. Returns status done|running|failed|aborted; use foreman_wait when running.",
    inputSchema: {
      env: z.string(),
      task: z.string(),
      cwd: z.string().optional(),
      model: z.object({ provider: z.string(), modelId: z.string() }).optional(),
      thinkingLevel: z.string().optional(),
      waitSec: z.number().min(0).max(120).default(45),
      verbose: z.boolean().default(false),
      requestId: z.string().optional(),
      sourceThread: z.string().optional(),
    },
  }, async (args, extra) => {
    const { env, task, cwd, model, thinkingLevel, waitSec, verbose, requestId, sourceThread } = args;
    const envCfg = requireEnv(env);
    if (!envCfg) return errorResult(`未知环境: ${env}。可用: ${envNames().join(", ") || "(无)"}`);
    const effectiveCwd = cwd ?? envCfg.cwd;
    const ws = resolveWorkspaceFor(deps.cfg, env, effectiveCwd);
    const chosenModel = (model?.provider && model?.modelId)
      ? { provider: model.provider, modelId: model.modelId }
      : (ws?.model?.provider && ws?.model?.modelId)
        ? ws.model
        : await resolveDefaultModel(deps.models(), deps.cfg).catch(() => null);
    const chosenThinking = thinkingLevel ?? ws?.thinkingLevel ?? undefined;
    const firstLine = (task.split("\n").map((l) => l.trim()).find(Boolean) ?? task).slice(0, 40);
    const title = sourceThread ? `[t3:${sourceThread}] ${firstLine}` : firstLine;
    try {
      const conv = await createEnvConversation(deps.harness, deps.index, {
        env, cwd: effectiveCwd, model: chosenModel ?? undefined, thinkingLevel: chosenThinking, title, named: Boolean(sourceThread),
      });
      const sub = await conv.submit({ type: "input", content: task, ...(requestId ? { requestId } : {}) }, CONTEXT);
      return await settle(deps, conv, sub, { waitSec, verbose, progress: progressFrom(extra) });
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  // 3. foreman_send
  registerTool(server, "foreman_send", {
    description: "Send a follow-up message to an existing conversation and wait up to waitSec for the answer.",
    inputSchema: {
      conversationId: z.number().int(),
      text: z.string(),
      waitSec: z.number().min(0).max(120).default(45),
      verbose: z.boolean().default(false),
      requestId: z.string().optional(),
    },
  }, async ({ conversationId, text, waitSec, verbose, requestId }, extra) => {
    const conv = await deps.harness.conversation(conversationId, CONTEXT);
    if (!conv) return errorResult(`会话 ${conversationId} 不存在`);
    try {
      const sub = await conv.submit({ type: "input", content: text, ...(requestId ? { requestId } : {}) }, CONTEXT);
      return await settle(deps, conv, sub, { waitSec, verbose, progress: progressFrom(extra) });
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  // 4. foreman_wait
  registerTool(server, "foreman_wait", {
    description: "Wait for a previously submitted submission (status running) to settle and return the answer.",
    inputSchema: {
      conversationId: z.number().int(),
      submissionId: z.number().int(),
      waitSec: z.number().min(0).max(120).default(45),
      verbose: z.boolean().default(false),
    },
  }, async ({ conversationId, submissionId, waitSec, verbose }, extra) => {
    const conv = await deps.harness.conversation(conversationId, CONTEXT);
    if (!conv) return errorResult(`会话 ${conversationId} 不存在`);
    const sub = await deps.harness.submission(submissionId, CONTEXT);
    if (!sub) return errorResult(`提交 ${submissionId} 不存在`);
    try {
      return await settle(deps, conv, sub, { waitSec, verbose, progress: progressFrom(extra) });
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  // 5. foreman_abort
  registerTool(server, "foreman_abort", {
    description: "Abort the running task of a conversation.",
    inputSchema: { conversationId: z.number().int() },
  }, async ({ conversationId }) => {
    const conv = await deps.harness.conversation(conversationId, CONTEXT);
    if (!conv) return errorResult(`会话 ${conversationId} 不存在`);
    try {
      await conv.abort(CONTEXT);
      return { ok: true, conversationId };
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  // 6. foreman_read
  registerTool(server, "foreman_read", {
    description: "Read a text file (line range) or list a directory in an environment.",
    inputSchema: {
      env: z.string(),
      path: z.string(),
      startLine: z.number().int().min(1).default(1),
      maxLines: z.number().int().min(1).max(2000).default(400),
      listOnly: z.boolean().default(false),
    },
  }, async ({ env, path, startLine, maxLines, listOnly }) => {
    const envCfg = requireEnv(env);
    if (!envCfg) return errorResult(`未知环境: ${env}。可用: ${envNames().join(", ") || "(无)"}`);
    try {
      const envHandle = await deps.envs.envAsync(env, envCfg.cwd ?? "/");
      if (listOnly) {
        const r = await envHandle.listDir(path, CONTEXT);
        if (!r.ok) return errorResult(r.error?.message ?? r.error?.code ?? "listDir 失败");
        return { ok: true, path, entries: (r.value ?? []).map(projectFileInfo).filter(Boolean) };
      }
      const limit = startLine - 1 + maxLines;
      const r = await envHandle.readTextLines(path, { maxLines: limit }, CONTEXT);
      if (!r.ok) return errorResult(r.error?.message ?? r.error?.code ?? "readTextLines 失败");
      const lines = (r.value ?? []).slice(startLine - 1, limit);
      return { ok: true, path, startLine, lines, truncated: (r.value ?? []).length >= limit };
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  // 7. foreman_inspect
  registerTool(server, "foreman_inspect", {
    description: "Inspect an environment: git status/diff/log or run a shell command (cwd defaults to the environment cwd).",
    inputSchema: {
      env: z.string(),
      op: z.enum(["status", "diff", "log", "exec"]),
      cwd: z.string().optional(),
      mode: z.enum(["stat", "numstat", "patch"]).default("stat"),
      file: z.string().optional(),
      cmd: z.string().optional(),
      timeoutSec: z.number().int().min(1).max(300).default(60),
    },
  }, async ({ env, op, cwd, mode, file, cmd, timeoutSec }) => {
    const envCfg = requireEnv(env);
    if (!envCfg) return errorResult(`未知环境: ${env}。可用: ${envNames().join(", ") || "(无)"}`);
    const effectiveCwd = cwd ?? envCfg.cwd;
    let argv;
    switch (op) {
      case "status": argv = ["git", "status", "--porcelain=v1", "-b"]; break;
      case "diff":
        argv = ["git", "--no-pager", "diff", "--no-color",
          ...(mode === "patch" ? [] : mode === "numstat" ? ["--numstat"] : ["--stat"]),
          ...(file ? ["--", file] : [])];
        break;
      case "log": argv = ["git", "--no-pager", "log", "-n", "20", "--oneline"]; break;
      case "exec":
        if (!cmd?.trim()) return errorResult("op=exec 需要 cmd");
        argv = ["sh", "-lc", cmd];
        break;
      default: return errorResult(`不支持的 op: ${op}`);
    }
    try {
      const envHandle = await deps.envs.envAsync(env, envCfg.cwd ?? "/");
      let out = "";
      const r = await envHandle.exec(argv, {
        cwd: effectiveCwd,
        onOutput: (t) => { out += t; },
        timeout: timeoutSec,
        spill: { afterBytes: 512 * 1024, afterLines: 10_000 },
      }, CONTEXT);
      const view = projectExec(r, out, argv);
      if (!r.ok) deps.noteEnvFailure?.(env, r.error ?? view.error ?? "exec 失败");
      const limit = op === "exec" ? EXEC_OUTPUT_LIMIT : GIT_OUTPUT_LIMIT;
      return {
        ok: view.ok,
        op,
        cwd: effectiveCwd ?? null,
        command: view.command,
        exitCode: view.exitCode ?? null,
        output: truncate(view.output, limit),
        ...(view.spillPath ? { spillPath: view.spillPath } : {}),
        ...(view.error ? { error: view.error } : {}),
      };
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  return server;
}

// ── HTTP 入口（由 server.mjs 的 /api/mcp 路由调用）──────────────────────────

export async function handleMcpHttpRequest(req, res, parsedBody, deps) {
  if (req.method !== "POST") {
    return {
      status: 405,
      body: { jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed in stateless MCP mode" }, id: null },
    };
  }
  const server = createForemanMcpServer(deps);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    void transport.close().catch(() => {});
    void server.close().catch(() => {});
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
  return { status: null };
}
