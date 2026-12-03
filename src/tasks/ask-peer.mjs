/**
 * 跨环境问答（CLI / 测试使用的同步版 durable Task）。
 *
 * - Task `foreman.ask-peer`：投递问题给对端会话并在同一 commit 里 park 等 SubmissionSettled。
 * - GUI 里的协作走 `peer-tools.mjs` 的 `ask_peer` 工具，不经过本文件。
 */
import { SubmissionSettled, defineExtension, defineTask } from "@earendil-works/pi-durable";
import {
  entryToText, isWakeExpired, projectSubmission, projectTaskOutcome, signalValue,
} from "../projection.mjs";

export const TASK_NAME = "foreman.ask-peer";
export const EXTENSION_NAME = "foreman-peer";
const SIGNAL_KEY = "answered";

export const AskPeer = defineTask({
  name: TASK_NAME,
  version: 1,
  initial: () => ({ phase: "deliver" }),

  phases: {
    deliver: async (task, rt, ctx) => {
      const early = signalValue(await rt.readSignal(SubmissionSettled, SIGNAL_KEY, ctx));
      if (early !== undefined) return collect(task, rt, ctx, early);

      const handle = await rt.conversation(task.input.peerConversationId, ctx);
      if (!handle) {
        await fail(rt, ctx, `找不到对端会话 ${task.input.peerConversationId}（环境 ${task.input.peerEnv}）`);
        return;
      }
      if (task.input.deadline <= rt.now()) {
        await fail(rt, ctx, "截止时间已过，未投递");
        return;
      }

      // 🔴 admit + sleep 必须在同一个 commit 里（I-04）
      await rt.commit(async (tx) => {
        await handle.admit(tx, {
          type: "input",
          content: task.input.question,
          requestId: `${TASK_NAME}:${rt.taskId}`,
          notify: { taskId: rt.taskId, key: SIGNAL_KEY },
        });
        return {
          status: "sleeping",
          checkpoint: { phase: "collect" },
          signals: [SubmissionSettled.key(SIGNAL_KEY)],
          until: task.input.deadline,
        };
      }, ctx);
    },

    collect: async (task, rt, ctx) => {
      if (isWakeExpired(task.state.wake)) {
        await fail(rt, ctx, `等待 ${task.input.peerEnv} 回答超时（${Math.round((rt.now() - task.input.askedAt) / 1000)}s）`);
        return;
      }
      const signaled = signalValue(await rt.readSignal(SubmissionSettled, SIGNAL_KEY, ctx));
      if (signaled === undefined) {
        await rt.commit(() => ({
          status: "sleeping",
          checkpoint: { phase: "collect" },
          signals: [SubmissionSettled.key(SIGNAL_KEY)],
          until: task.input.deadline,
        }), ctx);
        return;
      }
      await collect(task, rt, ctx, signaled);
    },
  },

  abort: async (task, rt, ctx) => {
    await rt.commit(() => ({
      status: "terminal",
      outcome: { status: "aborted", reason: `用户取消了对 ${task.input.peerEnv} 的提问` },
    }), ctx);
  },
});

async function collect(task, rt, ctx, settled) {
  const view = projectSubmission(settled);
  if (!view.ok || view.type !== "input") {
    await fail(rt, ctx, `${task.input.peerEnv} 未能作答: ${view.error ?? view.status}`);
    return;
  }
  await rt.commit(() => ({
    status: "terminal",
    outcome: {
      status: "completed",
      result: {
        peerEnv: task.input.peerEnv,
        peerConversationId: task.input.peerConversationId,
        answerEntryId: view.answerEntryId,
        askedAt: task.input.askedAt,
        answeredAt: rt.now(),
        ...(task.input.note ? { note: task.input.note } : {}),
      },
    },
  }), ctx);
}

async function fail(rt, ctx, message) {
  await rt.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), ctx);
}

export const PeerExtension = defineExtension({ name: EXTENSION_NAME, tasks: [AskPeer] });

export const entryText = entryToText;

/** 解析或按需创建环境会话；excludeConvId 用于排除发起方自己（同环境按环境挑会话时不能选中自己） */
export async function resolveOrCreateEnvConversation({ harness, index, cfg, models, ctx }, envName, explicitConvId, excludeConvId, { allowCreate = true } = {}) {
  if (explicitConvId !== undefined && explicitConvId !== null) {
    const rec = index.get(Number(explicitConvId));
    if (rec && rec.env === envName) {
      const conv = await harness.conversation(Number(explicitConvId), ctx);
      if (conv) return { conversationId: Number(conv.id), rec };
    }
  }
  const existing = pickConversation(index, envName, excludeConvId);
  if (existing) {
    const conv = await harness.conversation(existing.conversationId, ctx);
    if (conv) return { conversationId: Number(conv.id), rec: existing };
  }
  if (!allowCreate || !cfg?.environments?.[envName]) return null;
  const { createEnvConversation } = await import("../harness.mjs");
  const { resolveDefaultModel } = await import("../providers.mjs");
  const model = models ? await resolveDefaultModel(models, cfg) : cfg.defaultModel;
  if (!model?.provider || !model?.modelId) return null;
  const conv = await createEnvConversation(harness, index, {
    env: envName,
    cwd: cfg.environments[envName].cwd,
    model,
    title: `${envName}`,
    readOnly: Boolean(cfg.environments[envName].readOnly),
  });
  return { conversationId: Number(conv.id), rec: index.get(Number(conv.id)) };
}

/** 同步等待版（CLI / 测试复用） */
export async function askPeer({ harness, index, cfg, models, ctx }, {
  fromEnv, toEnv, fromConversationId, toConversationId, question, timeoutMs = 600_000, note, onPhase, autoCreate = false,
}) {
  const t0 = Date.now();

  const from = autoCreate
    ? await resolveOrCreateEnvConversation({ harness, index, cfg, models, ctx }, fromEnv, fromConversationId)
    : (fromConversationId ? { conversationId: Number(fromConversationId), rec: index.get(fromConversationId) } : pickConversation(index, fromEnv));
  const to = autoCreate
    ? await resolveOrCreateEnvConversation({ harness, index, cfg, models, ctx }, toEnv, toConversationId, from?.conversationId, { allowCreate: fromEnv !== toEnv })
    : (toConversationId ? { conversationId: Number(toConversationId), rec: index.get(toConversationId) } : pickConversation(index, toEnv, from?.conversationId));

  if (!from) return { ok: false, taskId: 0, peerEnv: toEnv, error: `环境 ${fromEnv} 没有可用会话`, elapsedMs: 0 };
  if (!to) return { ok: false, taskId: 0, peerEnv: toEnv, error: fromEnv === toEnv ? `环境 ${toEnv} 没有其他可用会话` : `环境 ${toEnv} 没有可用会话`, elapsedMs: 0 };
  if (to.conversationId === from.conversationId) return { ok: false, taskId: 0, peerEnv: toEnv, error: "不能向自己所在的会话提问", elapsedMs: 0 };

  const input = {
    peerEnv: toEnv,
    peerConversationId: to.conversationId,
    question,
    deadline: Date.now() + timeoutMs,
    askedAt: Date.now(),
    ...(note ? { note } : {}),
  };

  onPhase?.({ phase: "create" });
  const taskId = await harness.commit(
    (tx) => tx.createTask(AskPeer, input, { ownership: { kind: "conversation" }, conversationId: from.conversationId }),
    ctx,
  );
  onPhase?.({ phase: "waiting", taskId });

  const settled = await harness.waitForTask(taskId, ctx);
  const outcome = projectTaskOutcome(settled.state?.outcome);
  const elapsedMs = Date.now() - t0;

  if (!outcome.ok) {
    return { ok: false, taskId, peerEnv: toEnv, elapsedMs, error: outcome.error };
  }

  const result = outcome.result;
  onPhase?.({ phase: "reading", taskId });
  const entry = await harness.commit((tx) => tx.entry(result.answerEntryId), ctx);
  const answer = entryText(entry);
  onPhase?.({ phase: "done", taskId });

  return {
    ok: true,
    taskId,
    peerEnv: toEnv,
    answer,
    answerEntryId: result.answerEntryId,
    elapsedMs,
    fromConversationId: from.conversationId,
    toConversationId: to.conversationId,
  };
}

function pickConversation(index, envName, excludeConvId) {
  const all = index.forEnv(envName).filter((c) => c.conversationId !== excludeConvId);
  if (all.length === 0) return undefined;
  return all.reduce((a, b) => ((b.createdAt ?? 0) > (a.createdAt ?? 0) ? b : a));
}
