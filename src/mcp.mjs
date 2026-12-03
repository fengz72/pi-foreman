/**
 * 无状态 MCP（Model Context Protocol）Server —— 让上层 T3 Code / 任意 MCP 客户端
 * 以「单向、安全、短阻塞」方式驱动 pi-foreman 在各环境执行任务并回传精简状态。
 *
 * 🔴 约束：
 *   - 每个 HTTP 请求 new 一个 McpServer + StreamableHTTPServerTransport（无会话状态），
 *     绝不调用 openFleet / 创建第二个 Harness；只复用 startServer 传入的 deps.harness / index / envs / cfg。
 *   - 本文件不解析 pi-durable / pi-ai 原始记录形状，一律经 projection.mjs 的 DTO 读取。
 *   - 阻塞等待默认 45s；超时返回 status:"running"，由 foreman_wait 续等。
 *   - 工具执行路径不使用 spawnSync；子进程一律异步 spawn + AbortSignal。
 */
import { posix } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { CONTEXT } from "./harness.mjs";
import { resolveDefaultModel } from "./providers.mjs";
import { getEnvWorkspaces, resolveWorkspaceFor } from "./config.mjs";
import {
  AsksDoc, McpIdempotencyDoc, SessionStateDoc, recordIdempotencyInTx, removeIdempotencyInTx,
} from "./docs.mjs";
import { applyModeToolsInTx } from "./tasks/mode-tools.mjs";
import {
  activeSubmissionId, entryToText, projectAskRecord, projectExec, projectFileInfo, projectLive,
  projectSubmission, truncate,
} from "./projection.mjs";
import { configure } from "@earendil-works/pi-durable";

const DEFAULT_ORIGIN = "http://127.0.0.1:8788";
const PROGRESS_MIN_INTERVAL_MS = 500;

const EXEC_OUTPUT_LIMIT = 8192;
const GIT_OUTPUT_LIMIT = 65536;
const ANSWER_LIMIT = 2000;
const WORKTREE_TIMEOUT_SEC = 120;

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

/** 本轮（submissionId）相关的咨询记录：ask_peer 与 ask_teacher 都按 submissionId 归属到发起它的那轮输入 */
async function consultationsFor(deps, convId, subId) {
  try {
    const snap = await deps.harness.snapshot(AsksDoc, CONTEXT);
    return Object.values(snap?.items ?? {})
      .filter((a) => a && Number(a.fromConversationId) === convId
        && (a.submissionId === undefined || a.submissionId === null || Number(a.submissionId) === subId))
      .map((a) => {
        const dto = projectAskRecord(a, { answerLimit: ANSWER_LIMIT });
        return {
          id: dto.id,
          kind: dto.kind,
          ...(dto.who ? { who: dto.who } : {}),
          ...(dto.toEnv ? { toEnv: dto.toEnv } : {}),
          ...(dto.toConversationId !== undefined ? { toConversationId: dto.toConversationId } : {}),
          status: dto.status,
          question: dto.question,
          ...(dto.answer ? { answer: dto.answer } : {}),
          ...(dto.error ? { error: dto.error } : {}),
          elapsedMs: dto.elapsedMs,
          createdAt: dto.createdAt,
        };
      });
  } catch {
    return [];
  }
}

// ── settle：短阻塞等待 + 超时回传 running ────────────────────────────────────

/**
 * 等待一次 submission 结算。
 * - waitSec > 0：与超时赛跑；超时返回 status:"running"（带 liveSummary）。
 * - waitSec === 0：不等待，直接返回 running。
 * - 结算后按 SessionStateDoc 回传 plan / needs_decision / needs_mentor / done。
 */
export async function settle(deps, conv, sub, { waitSec = 45, verbose = false, progress } = {}) {
  const convId = Number(conv.id);
  const subId = Number(sub.id);
  const url = `${(deps.getOrigin?.() ?? DEFAULT_ORIGIN).replace(/\/+$/, "")}/?conv=${convId}`;
  const sessionState = await deps.harness.snapshot(SessionStateDoc, convId, CONTEXT).catch(() => undefined);
  const mode = sessionState?.mode ?? "execute";
  const base = {
    conversationId: convId,
    submissionId: subId,
    mode,
    ...(sessionState?.worktreePath ? { worktreePath: sessionState.worktreePath } : {}),
    url,
  };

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

    // 结算后的最新状态：plan / decision 归属到本轮 submissionId 时优先回传，否则是普通回答
    const state = await deps.harness.snapshot(SessionStateDoc, convId, CONTEXT).catch(() => undefined);
    const consultations = await consultationsFor(deps, convId, subId);
    const owns = (marker) => marker && (marker.submissionId === undefined || marker.submissionId === null
      || Number(marker.submissionId) === subId);

    if (owns(state?.pendingDecision)) {
      return {
        ...base,
        status: state.pendingDecision.target === "mentor" ? "needs_mentor" : "needs_decision",
        decision: state.pendingDecision,
        ...(state.artifacts ? { artifacts: state.artifacts } : {}),
        consultations,
      };
    }
    if (owns(state?.submittedPlan)) {
      return {
        ...base,
        status: "plan",
        plan: state.submittedPlan,
        ...(state.artifacts ? { artifacts: state.artifacts } : {}),
        consultations,
      };
    }

    let answerText = "";
    if (view.answerEntryId !== undefined) {
      const entry = await deps.harness.commit((tx) => tx.entry(view.answerEntryId), CONTEXT);
      answerText = entryToText(entry);
    }
    return {
      ...base,
      status: "done",
      answer: verbose ? answerText : truncate(answerText, ANSWER_LIMIT),
      ...(state?.artifacts ? { artifacts: state.artifacts } : {}),
      consultations,
    };
  } finally {
    if (watch) await watch.stop().catch(() => {});
  }
}

// ── 并发 requestId 去重（同一 harness 内 in-flight 的创建事务只跑一次）──────────

/** harness → Map<requestId, Promise<createResult>> */
const inFlightRuns = new WeakMap();

function dedupeInFlight(deps, requestId, start) {
  let map = inFlightRuns.get(deps.harness);
  if (!map) {
    map = new Map();
    inFlightRuns.set(deps.harness, map);
  }
  const running = map.get(requestId);
  if (running) return running;
  const p = Promise.resolve().then(start).finally(() => {
    if (map.get(requestId) === p) map.delete(requestId);
  });
  map.set(requestId, p);
  return p;
}

// ── worktree ────────────────────────────────────────────────────────────────

/** 在目标环境里跑一条命令（无 shell），返回 { ok, exitCode, stdout, stderr, error } */
async function execInEnv(deps, envName, argv, cwd, { timeout = WORKTREE_TIMEOUT_SEC } = {}) {
  const envHandle = await deps.envs.envAsync(envName, cwd ?? "/");
  let stdout = "";
  let stderr = "";
  const r = await envHandle.exec(argv, {
    cwd,
    onOutput: (t, _ctx, info) => {
      if (info?.stream === "stderr") stderr += t;
      else stdout += t;
    },
    timeout,
  }, CONTEXT);
  if (!r.ok) {
    return { ok: false, exitCode: undefined, stdout: stdout.trim(), stderr: stderr.trim(), error: describe(r.error) };
  }
  return { ok: r.value.exitCode === 0, exitCode: r.value.exitCode, stdout: stdout.trim(), stderr: stderr.trim(), error: undefined };
}

/**
 * foreman_run(worktree: true)：在目标 cwd 所在 git 仓库下为新会话分配独占 worktree
 * `<repoRoot 的父目录>/.foreman-wt/c<convId>`（分支 foreman/c<convId>），并把会话 cwd 切过去。
 * 失败时回滚已创建的会话登记（索引 + 幂等表）并返回 errorResult 文案。
 */
async function provisionWorktree(deps, { env, cwd, convId, requestId }) {
  const rollback = async () => {
    await deps.harness.commit(async (tx) => {
      if (requestId) await removeIdempotencyInTx(tx, requestId);
      await deps.index.deleteInTx(tx, convId);
    }, CONTEXT).catch(() => {});
  };
  const baseCwd = cwd ?? deps.cfg.environments?.[env]?.cwd ?? "/";
  const probe = await execInEnv(deps, env, ["git", "rev-parse", "--show-toplevel"], baseCwd);
  if (!probe.ok) {
    await rollback();
    return { error: "worktree: true 需要目标 cwd 处于 git 仓库内" };
  }
  const repoRoot = probe.stdout;
  if (!repoRoot) {
    await rollback();
    return { error: "worktree: true 需要目标 cwd 处于 git 仓库内" };
  }
  const wtBaseParent = posix.dirname(repoRoot.replace(/\/+$/, "") || "/");
  const wtPath = posix.join(wtBaseParent, ".foreman-wt", `c${convId}`);
  const branch = `foreman/c${convId}`;

  const mk = await execInEnv(deps, env, ["mkdir", "-p", posix.join(wtBaseParent, ".foreman-wt")], repoRoot);
  if (!mk.ok) {
    await rollback();
    return { error: `worktree: 创建 ${wtPath} 的父目录失败: ${mk.error ?? mk.stderr}` };
  }
  const add = await execInEnv(deps, env, ["git", "worktree", "add", "-b", branch, wtPath, "HEAD"], repoRoot);
  if (!add.ok) {
    await rollback();
    return { error: `worktree: git worktree add 失败: ${add.error ?? add.stderr}` };
  }

  // 会话 cwd / SessionStateDoc / 会话元数据一起切到 worktree
  const rec = deps.index.get(convId);
  await deps.harness.commit(async (tx) => {
    await configure(tx, convId, { cwd: wtPath });
    const s = await tx.doc(SessionStateDoc, convId);
    s.worktreePath = wtPath;
    s.worktreeBranch = branch;
    if (rec) {
      await deps.index.setInTx(tx, convId, {
        ...rec, cwd: wtPath, worktreePath: wtPath, worktreeBranch: branch, worktreeRepoRoot: repoRoot,
      });
    }
  }, CONTEXT);
  return { wtPath, branch, repoRoot };
}

// ── MCP Server ───────────────────────────────────────────────────────────────

export function createForemanMcpServer(deps) {
  const server = new McpServer({ name: "pi-foreman", version: "0.1.0" });

  const envNames = () => Object.keys(deps.cfg.environments ?? {});
  const requireEnv = (env) => deps.cfg.environments?.[env];

  // 1. foreman_envs
  registerTool(server, "foreman_envs", {
    description: "List pi-foreman execution environments (name, cwd, description, workspaces, readOnly, probe status).",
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
        readOnly: Boolean(e.readOnly),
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
    description:
      "Submit a task to an environment as a new conversation and wait up to waitSec. mode=plan disables write/edit and expects submit_plan; "
      + "worktree=true runs the task in an isolated git worktree. requestId makes the call idempotent. "
      + "Returns status done|running|failed|aborted|plan|needs_decision|needs_mentor; use foreman_wait when running.",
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
      mode: z.enum(["plan", "execute"]).default("execute"),
      worktree: z.boolean().default(false),
    },
  }, async (args, extra) => {
    const {
      env, task, cwd, model, thinkingLevel, waitSec, verbose, requestId, sourceThread,
      mode = "execute", worktree = false,
    } = args;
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
    const named = Boolean(sourceThread);
    const title = sourceThread ? `[t3:${sourceThread}] ${firstLine}` : firstLine;
    const readOnly = Boolean(envCfg.readOnly);

    // 1. 原子创建 + 可选 worktree + 投递：整段放入 dedupeInFlight，确保并发相同 requestId 绝不抢跑 worktree 或重复创建
    const prepareAndSubmit = async () => {
      const created = await deps.harness.commit(async (tx) => {
        if (requestId) {
          const idem = await tx.doc(McpIdempotencyDoc);
          const hit = idem.items[requestId];
          if (hit && hit.conversationId !== undefined && hit.conversationId !== null) {
            return { existing: true, ...hit };
          }
        }
        const convRec = await tx.createConversation({ ownership: { kind: "ownerless" } });
        const id = convRec.id;
        const change = {
          ...(chosenModel?.provider && chosenModel?.modelId ? { model: chosenModel } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          ...(chosenThinking ? { thinkingLevel: chosenThinking } : {}),
        };
        if (Object.keys(change).length > 0) await configure(tx, id, change);
        await applyModeToolsInTx(tx, id, { mode, readOnly });
        const s = await tx.doc(SessionStateDoc, id);
        s.mode = mode;
        await deps.index.setInTx(tx, id, {
          env, cwd: effectiveCwd, title, createdAt: Date.now(), mode,
          ...(named ? { named: true } : {}),
          source: sourceThread ? "t3" : "mcp",
          ...(sourceThread ? { sourceThread } : {}),
        });
        if (requestId) {
          await recordIdempotencyInTx(tx, requestId, { conversationId: Number(id), submissionId: null, createdAt: Date.now() });
        }
        return { existing: false, conversationId: Number(id) };
      }, CONTEXT);

      const convId = Number(created.conversationId);
      const conv = await deps.harness.conversation(convId, CONTEXT);
      if (!conv) return { error: `幂等记录指向的会话 ${convId} 不存在` };

      if (created.existing) {
        if (created.submissionId !== null && created.submissionId !== undefined) {
          const sub = await deps.harness.submission(created.submissionId, CONTEXT);
          if (sub) return { conv, sub };
        }
        const sub = await conv.submit({ type: "input", content: task, ...(requestId ? { requestId } : {}) }, CONTEXT);
        return { conv, sub };
      }

      if (worktree) {
        const wt = await provisionWorktree(deps, { env, cwd: effectiveCwd, convId, requestId })
          .catch((e) => ({ error: describe(e) }));
        if (wt.error) return { error: wt.error };
      }

      const sub = await conv.submit({ type: "input", content: task, ...(requestId ? { requestId } : {}) }, CONTEXT);
      if (requestId) {
        await deps.harness.commit(async (tx) => {
          await recordIdempotencyInTx(tx, requestId, { submissionId: Number(sub.id) });
        }, CONTEXT);
      }
      return { conv, sub };
    };

    try {
      const ready = requestId
        ? await dedupeInFlight(deps, requestId, prepareAndSubmit)
        : await prepareAndSubmit();
      if (ready.error) return errorResult(ready.error);
      return await settle(deps, ready.conv, ready.sub, { waitSec, verbose, progress: progressFrom(extra) });
    } catch (e) {
      return errorResult(describe(e));
    }
  });

  // 3. foreman_send
  registerTool(server, "foreman_send", {
    description:
      "Send a follow-up message to an existing conversation and wait up to waitSec. Pass mode explicitly (plan|execute) to switch the "
      + "engine mode and the write/edit tool lock; without it the current mode (and lock) is kept.",
    inputSchema: {
      conversationId: z.number().int(),
      text: z.string(),
      waitSec: z.number().min(0).max(120).default(45),
      verbose: z.boolean().default(false),
      requestId: z.string().optional(),
      mode: z.enum(["plan", "execute"]).optional(),
    },
  }, async ({ conversationId, text, waitSec, verbose, requestId, mode }, extra) => {
    const conv = await deps.harness.conversation(conversationId, CONTEXT);
    if (!conv) return errorResult(`会话 ${conversationId} 不存在`);
    const rec = deps.index.get(conversationId);
    const envCfg = rec ? requireEnv(rec.env) : null;
    try {
      await deps.harness.commit(async (tx) => {
        // 新一轮开始：清掉上一轮遗留的 plan / decision 标记；只有显式传 mode 才改模式与工具锁
        const s = await tx.doc(SessionStateDoc, conversationId);
        s.submittedPlan = null;
        s.pendingDecision = null;
        if (mode !== undefined) {
          s.mode = mode;
          await applyModeToolsInTx(tx, conversationId, { mode, readOnly: Boolean(envCfg?.readOnly) });
          if (rec) await deps.index.setInTx(tx, conversationId, { ...rec, mode });
        }
      }, CONTEXT);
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
    description: "Inspect an environment: git status/diff/log or run a read-only shell command (cwd defaults to the environment cwd; op=exec is audited).",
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
      case "exec": {
        if (!cmd?.trim()) return errorResult("op=exec 需要 cmd");
        // 环境级白名单：只允许白名单前缀开头的单条命令，拒绝 shell 串联 / 子 shell
        const allow = Array.isArray(envCfg.inspectAllowPrefixes) ? envCfg.inspectAllowPrefixes.filter(Boolean) : [];
        if (allow.length > 0) {
          const trimmed = cmd.trim();
          const chained = /[;&|`]/.test(trimmed) || trimmed.includes("$(") || /[\r\n]/.test(trimmed);
          const allowed = !chained && allow.some((p) => {
            const prefix = String(p).trim();
            return prefix.length > 0 && (trimmed === prefix || trimmed.startsWith(`${prefix} `));
          });
          if (!allowed) return errorResult("命令被 inspectAllowPrefixes 白名单拦截");
        }
        console.error(`[mcp:inspect] env=${env} cwd=${effectiveCwd ?? ""} cmd=${cmd.trim()}`);
        argv = ["sh", "-lc", cmd];
        break;
      }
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
