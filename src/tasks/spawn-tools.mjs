/**
 * 并行子会话派发（§5.9 P2）：Agent 在一轮内 `spawn` 若干独立子会话（可带角色预设 / 独立 worktree），
 * 之后用 `collect_spawn` 汇总结果。
 *
 * - `spawn`（replay: "unsafe"）：崩溃恢复后绝不自动重派子会话，避免重复执行 / 重复扣费。
 *   派发前先在 AsksDoc 上【原子】占用本会话的 spawn 配额（同一次提交内计数 + 写占位），并行 spawn 不会超发；
 *   建会话 / worktree / 投递任一步失败都会回滚占位与会话登记。
 * - `collect_spawn`（replay: "safe"）：只等待已存在的 childSubmissionId，重放是幂等的。
 * - 不使用 spawnSync；等待一律 Promise.race + setTimeout，并在 finally 里清理定时器。
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { AsksDoc, appendAskInTx, removeAskInTx } from "../docs.mjs";
import { resolveWorkspaceFor } from "../config.mjs";
import { resolveDefaultModel } from "../providers.mjs";
import {
  activeSubmissionId, entryToText, isSubmissionSettled, projectLive, projectSubmission, summarizeLive, truncate,
} from "../projection.mjs";
import { getRolePreset, resolveRoleModel, VALID_ROLES } from "../roles.mjs";
import { cleanupWorktree, provisionWorktree } from "../worktree.mjs";

export const DEFAULT_MAX_SPAWN_DEPTH = 1;
export const DEFAULT_MAX_SPAWNS_PER_CONV = 8;
export const DEFAULT_COLLECT_TIMEOUT_SEC = 180;

const TASK_TEXT_LIMIT = 2000;
const ANSWER_LIMIT = 8000;
const MAX_COLLECT_CHILDREN = 16;

function describe(e) {
  return String(e?.message ?? e);
}

function errorResult(text) {
  return { isError: true, output: [{ type: "text", text }] };
}

function validModel(m) {
  return Boolean(m?.provider) && Boolean(m?.modelId) ? { provider: m.provider, modelId: m.modelId } : null;
}

/** 与超时赛跑等待一个 submission 结算；超时返回 null。定时器总会在 finally 里清掉 */
async function settleWithin(sub, ms, context) {
  if (!(ms > 0)) return null;
  let timer;
  try {
    return await Promise.race([
      sub.wait(context),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 子会话当前实况的一行摘要（轮次 / 进行中的工具 / 是否在生成） */
async function liveSummaryOf(harness, conversationId, context) {
  let watch;
  try {
    const child = await harness.conversation(conversationId, context);
    if (!child) return undefined;
    watch = await child.watch(context);
    return summarizeLive(projectLive(watch.value?.docs?.["pi.live"]));
  } catch {
    return undefined;
  } finally {
    if (watch) await watch.stop().catch(() => {});
  }
}

export function createSpawnToolsExtension({ cfg, envs, getHarness, getIndex, getModels } = {}) {
  const spawnTool = defineTool({
    name: "spawn",
    description:
      "Start an independent child conversation (in this environment by default) with a self-contained task and return immediately with its conversationId. "
      + "Call it multiple times in one turn to run sub-tasks in parallel, then gather the results with collect_spawn. "
      + "role applies a preset (scout = fast read-only exploration, worker = implementation, reviewer = deep read-only review); "
      + "worktree=true gives the child its own isolated git worktree. Limited by depth and per-session quotas.",
    parameters: obj({
      env: opt(str({ description: "Target environment name (defaults to current session's environment)" })),
      task: str({ description: "Self-contained task prompt for the child conversation" }),
      role: opt(oneOf([...VALID_ROLES], { description: "Optional role preset (scout|worker|reviewer)" })),
      cwd: opt(str({ description: "Optional working directory in the target environment" })),
      model: opt(obj({ provider: str(), modelId: str() }, { description: "Optional explicit model override" })),
      thinkingLevel: opt(str({ description: "Optional thinking level override" })),
      title: opt(str({ description: "Optional short title" })),
      worktree: opt(bool({ description: "Allocate an isolated git worktree as the child's cwd" })),
    }),
    replay: "unsafe",
    execute: async (args, api, context) => {
      const harness = getHarness();
      const index = getIndex?.();
      const myId = Number(api.conversationId);
      const task = String(args.task ?? "").trim();
      if (cfg?.peer?.allowAgentTool === false) {
        return errorResult("peer.allowAgentTool=false 已禁用子会话派发");
      }

      // 1. 目标环境与深度限制
      const myRec = index?.get(myId);
      const targetEnv = args.env ?? myRec?.env;
      const envCfg = targetEnv ? cfg?.environments?.[targetEnv] : undefined;
      if (!envCfg) {
        const names = Object.keys(cfg?.environments ?? {}).join(", ") || "(无)";
        return errorResult(`未知环境: ${targetEnv ?? "(未指定)"}。可用环境: ${names}`);
      }
      const myDepth = Number(myRec?.spawnDepth ?? 0);
      const maxDepth = Number(cfg?.peer?.maxSpawnDepth ?? DEFAULT_MAX_SPAWN_DEPTH);
      if (myDepth >= maxDepth) {
        return errorResult(
          `已达到子会话派发深度上限 (maxSpawnDepth=${maxDepth})：当前会话 #${myId} 是第 ${myDepth} 层子会话，不能再派发子会话；请直接完成手头任务并汇报。`,
        );
      }
      if (!task) return errorResult("task 不能为空");

      // 2. 原子占用本会话的 spawn 配额：计数与写占位在同一次提交内完成，并行的 spawn 不会超发
      const maxSpawns = Number(cfg?.peer?.maxSpawnsPerConv ?? DEFAULT_MAX_SPAWNS_PER_CONV);
      const askId = randomUUID();
      const reserved = await api.commit(async (tx) => {
        const doc = await tx.doc(AsksDoc);
        const used = Object.values(doc?.items ?? {})
          .filter((a) => a && a.kind === "spawn" && Number(a.fromConversationId) === myId).length;
        if (used >= maxSpawns) return { denied: true, used };
        const submissionId = activeSubmissionId(await tx.doc(LiveDoc, myId));
        const now = api.now();
        await appendAskInTx(tx, {
          id: askId,
          kind: "spawn",
          source: "agent-tool",
          status: "waiting",
          submissionId,
          fromEnv: myRec?.env ?? "unknown",
          toEnv: targetEnv,
          fromConversationId: myId,
          createdAt: now,
          updatedAt: now,
        });
        return { denied: false, used };
      }, context);
      if (reserved.denied) {
        return errorResult(`已达到当前会话 spawn 次数上限 (${maxSpawns})；请先用 collect_spawn 汇总已派发的子会话，或自行继续推进。`);
      }

      // 3. 模型 / 思考强度 / 只读 / cwd：显式参数 > 目录(workspace)配置 > 角色预设 > 全局默认
      const effectiveCwd = args.cwd
        ?? (targetEnv === myRec?.env ? (myRec?.cwd ?? envCfg.cwd) : envCfg.cwd)
        ?? null;
      const ws = resolveWorkspaceFor(cfg, targetEnv, effectiveCwd ?? undefined);
      const effectiveRole = args.role ?? ws?.role ?? null;
      const preset = getRolePreset(cfg, effectiveRole);
      const models = typeof getModels === "function" ? getModels() : getModels;
      let chosenModel = validModel(args.model) ?? validModel(ws?.model);
      if (!chosenModel) chosenModel = resolveRoleModel(cfg, effectiveRole, models);
      if (!chosenModel && models) {
        chosenModel = await resolveDefaultModel(models, cfg).catch(() => null);
      }
      const chosenThinking = args.thinkingLevel ?? ws?.thinkingLevel ?? preset?.thinkingLevel ?? null;
      const effectiveReadOnly = Boolean(envCfg.readOnly || preset?.readOnly);

      // 4. 建子会话 →（可选）worktree → 投递；任一步失败都回滚配额占位与会话登记
      const createdAt = api.now();
      const firstLine = (task.split("\n").map((l) => l.trim()).find(Boolean) ?? task).slice(0, 40);
      const title = String(args.title ?? "").trim() || `[spawn${effectiveRole ? `:${effectiveRole}` : ""}] ${firstLine}`;
      let child = null;
      let worktree = null;
      let submitted = false;
      const rollback = async () => {
        if (worktree) {
          await cleanupWorktree({ envs, cfg, rec: { ...index?.get(Number(child.id)), ...worktree } }).catch(() => {});
        }
        await harness.commit(async (tx) => {
          await removeAskInTx(tx, askId);
          if (child) await index.deleteInTx(tx, Number(child.id));
        }, BACKGROUND_CONTEXT).catch(() => {});
      };

      let sub;
      try {
        const { createEnvConversation } = await import("../harness.mjs");
        child = await createEnvConversation(harness, index, {
          env: targetEnv,
          cwd: effectiveCwd,
          model: chosenModel,
          thinkingLevel: chosenThinking,
          title,
          named: false,
          mode: "execute",
          readOnly: effectiveReadOnly,
          source: "spawn",
          role: effectiveRole,
          parentConversationId: myId,
          spawnDepth: myDepth + 1,
        });
        const childId = Number(child.id);

        if (args.worktree === true) {
          worktree = await provisionWorktree({
            envs, cfg, harness, index, env: targetEnv, cwd: effectiveCwd ?? undefined, convId: childId, ctx: BACKGROUND_CONTEXT,
          });
          if (worktree.error) {
            await rollback();
            return errorResult(worktree.error);
          }
          worktree = { wtPath: worktree.wtPath, branch: worktree.branch, repoRoot: worktree.repoRoot };
        }

        try {
          sub = await child.submit({ type: "input", content: task, requestId: `foreman.spawn:${api.taskId}` }, context);
        } catch (e) {
          await rollback();
          return errorResult(`子会话 ${childId} 投递失败: ${describe(e)}`);
        }
        submitted = true;
      } catch (e) {
        if (!submitted) await rollback();
        return errorResult(`spawn 失败: ${describe(e)}`);
      }

      const childId = Number(child.id);
      const finalCwd = worktree?.wtPath ?? effectiveCwd ?? null;
      // 投递成功后补全占位记录（不绑定本轮 invocation，父会话被中止也不会留下半截记录）
      await harness.commit(async (tx) => {
        await appendAskInTx(tx, {
          id: askId,
          status: "waiting",
          toConversationId: childId,
          childSubmissionId: Number(sub.id),
          role: effectiveRole,
          worktreePath: worktree?.wtPath ?? null,
          question: truncate(task, TASK_TEXT_LIMIT),
          updatedAt: api.now(),
        });
      }, BACKGROUND_CONTEXT).catch(() => {});

      const result = {
        conversationId: childId,
        submissionId: Number(sub.id),
        env: targetEnv,
        ...(effectiveRole ? { role: effectiveRole } : {}),
        cwd: finalCwd,
        ...(worktree ? { worktreePath: worktree.wtPath } : {}),
        status: "running",
      };
      return { output: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  });

  const collectSpawnTool = defineTool({
    name: "collect_spawn",
    description:
      "Wait for child conversations started with spawn and return each child's answer (or running / failed / aborted). "
      + "Pass the conversationIds returned by spawn; children are awaited concurrently up to timeoutSec.",
    parameters: obj({
      conversationIds: arr(int(), {
        minItems: 1, maxItems: MAX_COLLECT_CHILDREN, description: "Child conversationIds returned by spawn",
      }),
      timeoutSec: opt(int({ minimum: 1, maximum: 600, description: "Max seconds to wait (default 180)" })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const harness = getHarness();
      const myId = Number(api.conversationId);
      const requested = [...new Set((args.conversationIds ?? []).map(Number))];
      const timeoutSec = args.timeoutSec ?? DEFAULT_COLLECT_TIMEOUT_SEC;
      const deadlineMs = Date.now() + timeoutSec * 1000;

      // 只能汇总「由当前会话派发」的子会话
      const snap = await api.snapshot(AsksDoc, context);
      const mine = new Map();
      for (const a of Object.values(snap?.items ?? {})) {
        if (a && a.kind === "spawn" && Number(a.fromConversationId) === myId && a.toConversationId !== undefined) {
          mine.set(Number(a.toConversationId), a);
        }
      }

      const mark = (askId, patch) => harness.commit(async (tx) => {
        await appendAskInTx(tx, { id: askId, ...patch, updatedAt: Date.now() });
      }, BACKGROUND_CONTEXT).catch(() => {});

      const collectOne = async (childId) => {
        const rec = mine.get(childId);
        if (!rec) {
          return { conversationId: childId, status: "error", error: "找不到由当前会话派发的子会话" };
        }
        if (rec.childSubmissionId === undefined || rec.childSubmissionId === null) {
          return { conversationId: childId, status: "error", error: `子会话 ${childId} 尚未完成投递` };
        }
        const base = {
          conversationId: childId,
          submissionId: Number(rec.childSubmissionId),
          role: rec.role ?? null,
          ...(rec.worktreePath ? { worktreePath: rec.worktreePath } : {}),
        };
        const sub = await harness.submission(rec.childSubmissionId, context);
        if (!sub) {
          await mark(rec.id, { status: "failed", error: `找不到子会话的提交 ${rec.childSubmissionId}` });
          return { ...base, status: "error", error: `找不到子会话的提交 ${rec.childSubmissionId}` };
        }

        let settled = await settleWithin(sub, deadlineMs - Date.now(), context);
        if (!settled) {
          // 截止前已结算但赛跑先超时的情况：再同步读一次状态
          const status = await sub.status(context).catch(() => undefined);
          if (isSubmissionSettled(status)) settled = status;
        }
        if (!settled) {
          const summary = await liveSummaryOf(harness, childId, context);
          return { ...base, status: "running", ...(summary ? { liveSummary: summary } : {}) };
        }

        const view = projectSubmission(settled);
        if (!view.ok) {
          const error = view.error ?? view.status;
          await mark(rec.id, { status: "failed", error });
          return { ...base, status: view.reason === "aborted" ? "aborted" : "failed", errorReason: error };
        }

        let answerText = "";
        if (view.answerEntryId !== undefined) {
          const entry = await harness.commit((tx) => tx.entry(view.answerEntryId), context);
          answerText = entryToText(entry);
        }
        await mark(rec.id, {
          status: "answered",
          answer: truncate(answerText, 4000),
          ...(view.answerEntryId !== undefined ? { answerEntryId: view.answerEntryId } : {}),
        });
        return { ...base, status: "done", answer: truncate(answerText, ANSWER_LIMIT) };
      };

      const results = await Promise.all(requested.map((id) => collectOne(id)));
      return { output: [{ type: "text", text: JSON.stringify({ results }) }], details: { results } };
    },
  });

  return defineExtension({
    name: "foreman-spawn-tools",
    tools: [spawnTool, collectSpawnTool],
  });
}
