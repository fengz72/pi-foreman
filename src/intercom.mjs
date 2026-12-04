/**
 * 会话间通信引擎（参考 pi-intercom 设计，基于 pi-durable 原生原语实现）。
 *
 * 将原有的 list_envs / ask_peer / ask-peer.mjs 收口为统一的 `intercom` 子系统：
 *   - roster ：查询所有环境与活跃会话实时在线状态（idle / thinking / tool:<name> / queuedCount）
 *   - ask    ：阻塞提问（admit input + ToolPark 等 SubmissionSettled），带防环与限深
 *   - send   ：非阻塞单向投递（followUp 排队执行 / steer 运行中纠偏 / silent 零唤醒写入上下文）
 *   - inbox  ：查看本会话相关进行中 / 近期通信记录
 *   - cancel ：通过 harness.abortSubmission 撤回尚未消费的排队消息
 *
 * 专属条目类型（不再伪装成普通人类输入）：
 *   - foreman.intercom      ：ask / followUp / steer（通过 InputEntry 注入，保留结构化来源）
 *   - foreman.intercom.note ：silent（通过 type="write" + model 写入上下文，零唤醒、零额外 token）
 */
import { randomUUID } from "node:crypto";
import { InboxDoc, LiveDoc, SubmissionSettled, defineExtension, defineTask, defineTool, section } from "@earendil-works/pi-durable";
import { int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { AsksDoc, appendAskInTx, notifyAsksChanged, upsertAskRecord } from "./docs.mjs";
import {
  activeSubmissionId, entryToText, projectLive, projectSubmission, projectTaskOutcome, signalValue, summarizeLive, truncate,
} from "./projection.mjs";

export const INTERCOM_EXTENSION_NAME = "foreman-intercom";
export const INTERCOM_ASK_TASK_NAME = "foreman.intercom-ask";
export const INTERCOM_ENTRY_KIND = "foreman.intercom";
export const INTERCOM_NOTE_KIND = "foreman.intercom.note";

const VALID_DELIVERIES = new Set(["followUp", "steer", "silent"]);

export function computeChainDepth(activeAsks, currentConvId, path = new Set()) {
  if (!currentConvId || path.has(currentConvId)) return 0;
  path.add(currentConvId);
  let max = 0;
  for (const parent of activeAsks) {
    if (parent.toConversationId === currentConvId && parent.fromConversationId) {
      const depth = 1 + computeChainDepth(activeAsks, parent.fromConversationId, path);
      if (depth > max) max = depth;
    }
  }
  path.delete(currentConvId);
  return max;
}

export function wouldCycle(activeAsks, currentConvId, targetConvId) {
  const queue = [currentConvId];
  const seen = new Set();
  while (queue.length > 0) {
    const cursor = queue.shift();
    if (!cursor || seen.has(cursor)) continue;
    seen.add(cursor);
    for (const parent of activeAsks) {
      if (parent.toConversationId !== cursor) continue;
      if (parent.fromConversationId === targetConvId) return true;
      if (parent.fromConversationId && !seen.has(parent.fromConversationId)) {
        queue.push(parent.fromConversationId);
      }
    }
  }
  return false;
}

export function formatIntercomModelText({ mode, fromLabel, body }) {
  const tag = mode === "silent" ? "silent note" : mode;
  return `[Intercom · ${tag} · from ${fromLabel}]\n\n${body}`;
}

function isIdleError(err) {
  return err?.name === "ConversationIdle" || /conversationIdle|\bidle\b/i.test(String(err?.message ?? err));
}

function resolveEnvLookup(envName, { cfg, index, fromConversationId, fromEnv }) {
  if (!cfg?.environments?.[envName]) {
    const avail = Object.keys(cfg?.environments ?? {}).join(", ");
    return { ok: false, error: `未知目标环境 "${envName}"${avail ? `（可用环境: ${avail}）` : ""}` };
  }
  const candidates = index
    .forEnv(envName)
    .filter((c) => fromConversationId == null || c.conversationId !== Number(fromConversationId));
  if (candidates.length > 0) {
    const newest = candidates.reduce((a, b) => ((b.createdAt ?? 0) > (a.createdAt ?? 0) ? b : a));
    return { ok: true, conversationId: newest.conversationId, rec: newest, targetEnv: envName };
  }
  if (fromEnv && envName === fromEnv) {
    return {
      ok: false,
      error: `当前环境 "${envName}" 没有其他会话可供通信，请先新建会话或用 #id 指定目标`,
    };
  }
  return { ok: true, needsCreate: true, targetEnv: envName };
}

/**
 * 统一解析目标寻址：
 *   - `#12` / `12`     → 精确会话 ID
 *   - `env:local`      → 指定环境（挑最新非当前会话，跨环境不存在时允许自动建会话）
 *   - `local/notebook` → 环境 + 会话标题精确匹配
 *   - `notebook`       → 先按活跃会话标题匹配，再按环境名兜底
 */
export function resolvePeerTarget({ to, fromConversationId = null, fromEnv = null, cfg, index }) {
  const raw = String(to ?? "").trim();
  if (!raw) return { ok: false, error: "目标 `to` 必填（支持 #id、会话名、环境/会话名 或 环境名）" };

  const selfId = fromConversationId !== null && fromConversationId !== undefined ? Number(fromConversationId) : null;
  const active = index.all();

  const idMatch = /^#?(\d+)$/.exec(raw);
  if (idMatch) {
    const targetId = Number(idMatch[1]);
    if (selfId !== null && targetId === selfId) {
      return { ok: false, error: "不能向当前会话自己发送 intercom 消息" };
    }
    const rec = index.get(targetId);
    if (!rec || rec.archived) {
      return { ok: false, error: `找不到可用会话 #${targetId}` };
    }
    return { ok: true, conversationId: targetId, rec, targetEnv: rec.env };
  }

  if (raw.startsWith("env:")) {
    const envName = raw.slice(4).trim();
    return resolveEnvLookup(envName, { cfg, index, fromConversationId: selfId, fromEnv });
  }

  const slash = raw.indexOf("/");
  if (slash !== -1) {
    const envName = raw.slice(0, slash).trim();
    const title = raw.slice(slash + 1).trim();
    const hits = active.filter(
      (c) => c.env === envName && c.title === title && (selfId === null || c.conversationId !== selfId),
    );
    if (hits.length === 1) {
      return { ok: true, conversationId: hits[0].conversationId, rec: hits[0], targetEnv: hits[0].env };
    }
    if (hits.length > 1) {
      return {
        ok: false,
        error: `环境 "${envName}" 中存在多个名为 "${title}" 的会话，请改用 #id：${hits.map((c) => `#${c.conversationId}`).join(", ")}`,
        candidates: hits.map((c) => ({ conversationId: c.conversationId, env: c.env, title: c.title, cwd: c.cwd ?? null })),
      };
    }
    return { ok: false, error: `在环境 "${envName}" 中找不到名为 "${title}" 的会话` };
  }

  const byTitle = active.filter((c) => c.title === raw && (selfId === null || c.conversationId !== selfId));
  if (byTitle.length === 1) {
    return { ok: true, conversationId: byTitle[0].conversationId, rec: byTitle[0], targetEnv: byTitle[0].env };
  }
  if (byTitle.length > 1) {
    const list = byTitle.map((c) => `${c.env}/${c.title} (#${c.conversationId})`).join(" / ");
    return {
      ok: false,
      error: `存在 ${byTitle.length} 个同名会话 "${raw}"，请改用 #id 或 环境/名字：${list}`,
      candidates: byTitle.map((c) => ({ conversationId: c.conversationId, env: c.env, title: c.title, cwd: c.cwd ?? null })),
    };
  }

  if (cfg?.environments?.[raw]) {
    return resolveEnvLookup(raw, { cfg, index, fromConversationId: selfId, fromEnv });
  }

  const hints = active
    .filter((c) => selfId === null || c.conversationId !== selfId)
    .slice(0, 8)
    .map((c) => `#${c.conversationId}(${c.env}:${c.title})`)
    .join(", ");
  return {
    ok: false,
    error: `找不到目标会话或环境 "${raw}"${hints ? `；可尝试：${hints}` : ""}`,
  };
}

function derivePresenceState(liveView) {
  if (!liveView?.running) return "idle";
  const activeTool = (liveView.tools ?? []).find(
    (t) => t && (t.status === "running" || t.status === "sleeping" || t.status === "waiting" || t.status === "pending"),
  );
  if (activeTool?.name) return `tool:${activeTool.name}`;
  if (liveView.generation?.thinking && !liveView.generation?.text) return "thinking";
  return "running";
}

export async function getRoster({ cfg, harness, index, ctx, envFilter = null, selfId = null }) {
  const selfNum = selfId !== null && selfId !== undefined ? Number(selfId) : null;
  const asksSnap = await harness.snapshot(AsksDoc, ctx).catch(() => null);
  const asks = Object.values(asksSnap?.items ?? {}).filter(Boolean);
  const activeConvs = index
    .all()
    .filter((c) => !envFilter || c.env === envFilter)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));

  const sessions = await Promise.all(
    activeConvs.map(async (c) => {
      const convId = Number(c.conversationId);
      const [live, inbox] = await Promise.all([
        harness.snapshot(LiveDoc, convId, ctx).catch(() => null),
        harness.snapshot(InboxDoc, convId, ctx).catch(() => null),
      ]);
      const liveView = projectLive(live);
      const pendingIn = asks.filter((a) => (a.status === "waiting" || a.status === "queued") && Number(a.toConversationId) === convId).length;
      const pendingOut = asks.filter((a) => (a.status === "waiting" || a.status === "queued") && Number(a.fromConversationId) === convId).length;
      return {
        conversationId: convId,
        title: c.title,
        named: Boolean(c.named),
        env: c.env,
        cwd: c.cwd ?? null,
        role: c.role ?? null,
        mode: c.mode ?? "execute",
        isSelf: selfNum !== null && convId === selfNum,
        state: derivePresenceState(liveView),
        turns: liveView.turns ?? 0,
        queuedCount: Array.isArray(inbox?.items) ? inbox.items.length : 0,
        liveSummary: summarizeLive(liveView),
        pendingInboundAsks: pendingIn,
        pendingOutgoingAsks: pendingOut,
      };
    }),
  );

  const environments = Object.entries(cfg?.environments ?? {})
    .filter(([name]) => !envFilter || name === envFilter)
    .map(([name, e]) => {
      const h = cfg?.hosts?.[e.host];
      return {
        name,
        host: e.host,
        hostType: h?.type ?? "ssh",
        runtime: e.runtime ?? (e.container ? "docker" : "host"),
        container: e.container ?? null,
        cwd: e.cwd ?? null,
        description: e.description ?? null,
        readOnly: Boolean(e.readOnly),
        sessionCount: sessions.filter((s) => s.env === name).length,
      };
    });

  return { environments, sessions };
}

export async function ensureTargetConversation({ cfg, harness, index, models, ctx }, resolved) {
  if (!resolved?.ok) return null;
  if (resolved.conversationId !== undefined) {
    const conv = await harness.conversation(Number(resolved.conversationId), ctx);
    if (!conv) return null;
    return { conversationId: Number(conv.id), rec: resolved.rec, env: resolved.targetEnv ?? resolved.rec?.env };
  }
  if (!resolved.needsCreate || !resolved.targetEnv || !cfg?.environments?.[resolved.targetEnv]) return null;
  const { createEnvConversation } = await import("./harness.mjs");
  const { resolveDefaultModel } = await import("./providers.mjs");
  const model = models ? await resolveDefaultModel(models, cfg) : cfg.defaultModel;
  if (!model?.provider || !model?.modelId) return null;
  const envName = resolved.targetEnv;
  const conv = await createEnvConversation(harness, index, {
    env: envName,
    cwd: cfg.environments[envName].cwd,
    model,
    title: envName,
    readOnly: Boolean(cfg.environments[envName].readOnly),
  });
  return { conversationId: Number(conv.id), rec: index.get(Number(conv.id)), env: envName };
}

function buildSenderIdentity({ fromConversationId, index }) {
  if (fromConversationId === null || fromConversationId === undefined) {
    return {
      fromConversationId: null,
      fromEnv: "host",
      fromTitle: "用户",
      fromLabel: "用户 (Web UI)",
    };
  }
  const myId = Number(fromConversationId);
  const myRec = index.get(myId);
  const fromEnv = myRec?.env ?? "unknown";
  const fromTitle = myRec?.title ?? `#${myId}`;
  const fromLabel = myRec?.title ? `${myRec.title} (#${myId}, ${fromEnv})` : `#${myId} (${fromEnv})`;
  return { fromConversationId: myId, fromEnv, fromTitle, fromLabel };
}

export async function sendPeerMessage(
  { cfg, harness, index, models, ctx, ops },
  { fromConversationId = null, to, message, delivery = "followUp", source = "agent-tool", parentSubmissionId = null, requestId = null, messageId = null },
) {
  if (!VALID_DELIVERIES.has(delivery)) {
    return { ok: false, error: `无效的 delivery 模式 "${delivery}"（可选 followUp / steer / silent）` };
  }
  const body = String(message ?? "").trim();
  if (!body) {
    return { ok: false, error: "message 不能为空" };
  }

  const commitFn = ops?.commit ?? ((fn, c) => harness.commit(fn, c));
  const convFn = ops?.conversation ?? ((id, c) => harness.conversation(id, c));
  const snapFn = ops?.snapshot ?? ((tok, ...rest) => harness.snapshot(tok, ...rest));
  const nowFn = ops?.now ?? (() => Date.now());

  const sender = buildSenderIdentity({ fromConversationId, index });
  const resolved = resolvePeerTarget({
    to,
    fromConversationId: sender.fromConversationId,
    fromEnv: sender.fromEnv,
    cfg,
    index,
  });
  if (!resolved.ok) return resolved;

  const target = await ensureTargetConversation({ cfg, harness, index, models, ctx }, resolved);
  if (!target) {
    return {
      ok: false,
      error: resolved.needsCreate
        ? `无法为环境 ${resolved.targetEnv} 创建会话（请先登录并设置默认模型）`
        : `找不到目标会话 "${to}"`,
    };
  }

  const targetConvId = Number(target.conversationId);
  if (sender.fromConversationId !== null && targetConvId === sender.fromConversationId) {
    return { ok: false, error: "不能向当前会话自己发送 intercom 消息" };
  }

  const handle = await convFn(targetConvId, ctx);
  if (!handle) {
    return { ok: false, error: `找不到目标会话 #${targetConvId}` };
  }

  const targetLive = await snapFn(LiveDoc, targetConvId, ctx).catch(() => null);
  const wasRunning = Boolean(projectLive(targetLive).running);
  const msgId = messageId ?? randomUUID();
  const sentAt = nowFn();
  const toEnv = target.env ?? target.rec?.env ?? "unknown";
  const toTitle = target.rec?.title ?? toEnv;
  const entryData = {
    messageId: msgId,
    mode: delivery,
    ...(sender.fromConversationId !== null ? { fromConversationId: sender.fromConversationId } : {}),
    fromEnv: sender.fromEnv,
    fromTitle: sender.fromTitle,
    toConversationId: targetConvId,
    toEnv,
    toTitle,
    body,
    sentAt,
  };
  const modelText = formatIntercomModelText({ mode: delivery, fromLabel: sender.fromLabel, body });
  const effectiveReqId = requestId ?? `foreman.intercom.send:${msgId}`;

  const draft = delivery === "silent"
    ? {
        type: "write",
        requestId: effectiveReqId,
        entry: {
          kind: INTERCOM_NOTE_KIND,
          model: [{ role: "user", content: modelText, timestamp: sentAt }],
          data: entryData,
        },
      }
    : delivery === "steer"
      ? {
          type: "input",
          content: modelText,
          whenBusy: "steer",
          whenIdle: "reject",
          onAbort: "keep",
          requestId: effectiveReqId,
          entry: { kind: INTERCOM_ENTRY_KIND, data: entryData },
        }
      : {
          type: "input",
          content: modelText,
          whenBusy: "followUp",
          onAbort: "keep",
          requestId: effectiveReqId,
          entry: { kind: INTERCOM_ENTRY_KIND, data: entryData },
        };

  let targetSubId;
  try {
    await commitFn(async (tx) => {
      // 🔴 先 admit 再写文档表，遵守 pi-durable ReadAfterWrite 顺序约束
      targetSubId = await handle.admit(tx, draft);
      const status = wasRunning ? "queued" : "delivered";
      await appendAskInTx(tx, {
        id: msgId,
        kind: "intercom",
        deliveryMode: delivery,
        source,
        status,
        fromEnv: sender.fromEnv,
        toEnv,
        ...(sender.fromConversationId !== null ? { fromConversationId: sender.fromConversationId } : {}),
        toConversationId: targetConvId,
        ...(parentSubmissionId !== null && parentSubmissionId !== undefined ? { submissionId: Number(parentSubmissionId) } : {}),
        targetSubmissionId: Number(targetSubId),
        question: truncate(body, 2000),
        createdAt: sentAt,
        updatedAt: sentAt,
      });
    }, ctx);
    notifyAsksChanged();
  } catch (err) {
    if (delivery === "steer" && isIdleError(err)) {
      return {
        ok: false,
        code: "target_idle",
        error: `目标会话 #${targetConvId} 当前处于空闲状态，steer 仅用于给运行中的会话中途纠偏；请改用 followUp 或 silent`,
      };
    }
    throw err;
  }

  return {
    ok: true,
    messageId: msgId,
    targetSubmissionId: Number(targetSubId),
    delivery,
    status: wasRunning ? "queued" : "delivered",
    toConversationId: targetConvId,
    toEnv,
    toTitle,
  };
}

export async function cancelPeerMessage({ harness, ctx }, { messageId }) {
  const id = String(messageId ?? "").trim();
  if (!id) return { ok: false, outcome: "invalid", error: "messageId 必填" };
  const snap = await harness.snapshot(AsksDoc, ctx);
  const rec = snap?.items?.[id];
  if (!rec) {
    return { ok: false, messageId: id, outcome: "not_found", error: `找不到通信记录 ${id}` };
  }
  if (rec.targetSubmissionId === undefined || rec.toConversationId === undefined) {
    return { ok: false, messageId: id, outcome: "not_found", error: `记录 ${id} 没有可取消的目标提交` };
  }
  const outcome = await harness.abortSubmission(Number(rec.targetSubmissionId), ctx, Number(rec.toConversationId));
  if (outcome === "aborted") {
    await upsertAskRecord(harness, ctx, { id, status: "cancelled", updatedAt: Date.now() });
    return { ok: true, messageId: id, outcome };
  }
  const reason = outcome === "already_placed"
    ? "消息已进入对端执行上下文，无法撤回"
    : outcome === "settled"
      ? "消息已处理完毕，无法撤回"
      : "找不到对应队列提交";
  return { ok: false, messageId: id, outcome, error: reason };
}

// ── CLI / 编程用同步 durable Task（askPeerSync） ────────────────────────────

const SIGNAL_KEY = "answered";

export const IntercomAskTask = defineTask({
  name: INTERCOM_ASK_TASK_NAME,
  version: 1,
  initial: () => ({ phase: "deliver" }),

  phases: {
    deliver: async (task, rt, ctx) => {
      const early = signalValue(await rt.readSignal(SubmissionSettled, SIGNAL_KEY, ctx));
      if (early !== undefined) return collectSyncAsk(task, rt, ctx, early);

      const handle = await rt.conversation(task.input.peerConversationId, ctx);
      if (!handle) {
        await failSyncAsk(rt, ctx, `找不到对端会话 #${task.input.peerConversationId}（环境 ${task.input.peerEnv}）`);
        return;
      }
      if (task.input.deadline <= rt.now()) {
        await failSyncAsk(rt, ctx, "截止时间已过，未投递");
        return;
      }

      const whenBusy = task.input.whenBusy === "steer" ? "steer" : "followUp";
      const sentAt = rt.now();
      const fromLabel = task.input.fromLabel ?? `环境 ${task.input.fromEnv ?? "?"}`;
      const modelText = formatIntercomModelText({ mode: "ask", fromLabel, body: task.input.question });

      // 🔴 admit + sleep 必须在同一个 commit 里
      await rt.commit(async (tx) => {
        await handle.admit(tx, {
          type: "input",
          content: modelText,
          whenBusy,
          onAbort: "keep",
          requestId: `${INTERCOM_ASK_TASK_NAME}:${rt.taskId}`,
          entry: {
            kind: INTERCOM_ENTRY_KIND,
            data: {
              messageId: `task-${rt.taskId}`,
              mode: "ask",
              ...(task.input.fromConversationId !== undefined ? { fromConversationId: task.input.fromConversationId } : {}),
              fromEnv: task.input.fromEnv ?? "cli",
              fromTitle: task.input.fromTitle ?? fromLabel,
              toConversationId: task.input.peerConversationId,
              toEnv: task.input.peerEnv,
              body: task.input.question,
              sentAt,
            },
          },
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
      if (task.state.wake?.reason === "expired" || task.state.wake?.reason === "time") {
        await failSyncAsk(rt, ctx, `等待 ${task.input.peerEnv} 回答超时（${Math.round((rt.now() - task.input.askedAt) / 1000)}s）`);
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
      await collectSyncAsk(task, rt, ctx, signaled);
    },
  },

  abort: async (task, rt, ctx) => {
    await rt.commit(() => ({
      status: "terminal",
      outcome: { status: "aborted", reason: `用户取消了对 ${task.input.peerEnv} 的提问` },
    }), ctx);
  },
});

async function collectSyncAsk(task, rt, ctx, settled) {
  const view = projectSubmission(settled);
  if (!view.ok || view.type !== "input") {
    await failSyncAsk(rt, ctx, `${task.input.peerEnv} 未能作答: ${view.error ?? view.status}`);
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
      },
    },
  }), ctx);
}

async function failSyncAsk(rt, ctx, message) {
  await rt.commit(() => ({ status: "terminal", outcome: { status: "failed", error: { message } } }), ctx);
}

export async function askPeerSync(
  { harness, index, cfg, models, ctx },
  { fromConversationId, to, message, timeoutMs = 600_000, whenBusy = "followUp", onPhase },
) {
  const t0 = Date.now();
  const sender = buildSenderIdentity({ fromConversationId, index });
  const resolved = resolvePeerTarget({
    to,
    fromConversationId: sender.fromConversationId,
    fromEnv: sender.fromEnv,
    cfg,
    index,
  });
  if (!resolved.ok) return { ok: false, taskId: 0, error: resolved.error, elapsedMs: 0 };

  const target = await ensureTargetConversation({ cfg, harness, index, models, ctx }, resolved);
  if (!target) {
    return {
      ok: false,
      taskId: 0,
      peerEnv: resolved.targetEnv,
      error: resolved.needsCreate
        ? `无法为环境 ${resolved.targetEnv} 创建会话（请先登录并设置默认模型）`
        : `找不到目标会话 "${to}"`,
      elapsedMs: 0,
    };
  }
  if (sender.fromConversationId !== null && target.conversationId === sender.fromConversationId) {
    return { ok: false, taskId: 0, peerEnv: target.env, error: "不能向自己所在的会话提问", elapsedMs: 0 };
  }

  const ownerConvId = sender.fromConversationId ?? target.conversationId;
  const input = {
    peerEnv: target.env ?? target.rec?.env ?? "unknown",
    peerConversationId: target.conversationId,
    fromConversationId: sender.fromConversationId ?? undefined,
    fromEnv: sender.fromEnv,
    fromTitle: sender.fromTitle,
    fromLabel: sender.fromLabel,
    question: String(message ?? ""),
    whenBusy,
    deadline: Date.now() + timeoutMs,
    askedAt: Date.now(),
  };

  onPhase?.({ phase: "create" });
  const taskId = await harness.commit(
    (tx) => tx.createTask(IntercomAskTask, input, { ownership: { kind: "conversation" }, conversationId: ownerConvId }),
    ctx,
  );
  onPhase?.({ phase: "waiting", taskId });

  const settled = await harness.waitForTask(taskId, ctx);
  const outcome = projectTaskOutcome(settled.state?.outcome);
  const elapsedMs = Date.now() - t0;
  if (!outcome.ok) {
    return { ok: false, taskId, peerEnv: input.peerEnv, elapsedMs, error: outcome.error };
  }

  onPhase?.({ phase: "reading", taskId });
  const entry = await harness.commit((tx) => tx.entry(outcome.result.answerEntryId), ctx);
  const answer = entryToText(entry);
  onPhase?.({ phase: "done", taskId });

  return {
    ok: true,
    taskId,
    peerEnv: input.peerEnv,
    answer,
    answerEntryId: outcome.result.answerEntryId,
    elapsedMs,
    fromConversationId: sender.fromConversationId,
    toConversationId: target.conversationId,
  };
}

// ── Agent 扩展：topology section + 统一 intercom 工具 ─────────────────────────

function errOut(text, details) {
  return { output: [{ type: "text", text }], isError: true, ...(details ? { details } : {}) };
}

export function createIntercomExtension({ cfg = {}, getHarness, getIndex, getModels } = {}) {
  const topologySection = section("foreman-topology", async (input) => {
    const envs = cfg.environments ?? {};
    const names = Object.keys(envs);
    if (names.length === 0) return undefined;

    const index = getIndex?.();
    const myId = Number(input.conversationId);
    const myRec = index?.get(myId);
    const myEnv = myRec?.env;
    const lines = [
      "You are running inside pi-foreman, a multi-environment coding console.",
      myEnv ? `Your current session is #${myId}${myRec?.title ? ` ("${myRec.title}")` : ""} in environment "${myEnv}".` : "",
      "Use the `intercom` tool to coordinate with other persistent sessions across local, SSH, and Docker environments:",
      '- `intercom(action="roster")` — check environments, active sessions, live state (`idle` / `thinking` / `tool:...`), and queue depth.',
      '- `intercom(action="ask", to, message)` — ask another session and wait for its reply (`to`: `#id`, session title, `env/title`, or env name).',
      '- `intercom(action="send", to, message, delivery)` — non-blocking dispatch (`followUp` default, `steer` mid-run redirection if busy, `silent` zero-wake context note).',
      '- `intercom(action="inbox")` / `intercom(action="cancel", messageId)` — inspect active/recent intercom records or withdraw a queued message.',
      "For parallel ephemeral sub-tasks with optional roles/worktrees, prefer `spawn` + `collect_spawn`.",
      ...names.map((n) => {
        const e = envs[n];
        const h = cfg.hosts?.[e.host];
        const kind = `${h?.type ?? "ssh"}-${e.runtime ?? (e.container ? "docker" : "host")}`;
        const desc = e.description ? ` — ${e.description}` : "";
        const sessions = index?.forEnv(n) ?? [];
        const roster = sessions.length
          ? `\n    sessions: ${sessions.map((c) => `#${c.conversationId} "${c.title}"${c.conversationId === myId ? " (self)" : ""}`).join(", ")}`
          : "";
        return `- ${n} (${kind}${e.container ? `, container=${e.container}` : ""}, cwd=${e.cwd ?? "/"})${desc}${roster}`;
      }),
    ].filter(Boolean);
    return lines.join("\n");
  });

  const intercomTool = defineTool({
    name: "intercom",
    description:
      "Coordinate with other persistent sessions across environments: inspect live presence (`roster`), "
      + "ask and wait for a reply (`ask`), send non-blocking messages/steers/silent notes (`send`), inspect history (`inbox`), or cancel queued messages (`cancel`).",
    parameters: obj({
      action: oneOf(["roster", "ask", "send", "inbox", "cancel"], { description: "Intercom operation" }),
      env: opt(str({ description: "For action='roster': optional environment filter" })),
      to: opt(str({ description: "For ask/send: '#id', session title, 'env/title', or environment name" })),
      message: opt(str({ description: "For ask/send: self-contained prompt or note" })),
      delivery: opt(oneOf(["followUp", "steer", "silent"], {
        description: "For action='send': followUp (queue/run), steer (mid-run redirect only when busy), silent (write context without waking)",
      })),
      whenBusy: opt(oneOf(["followUp", "steer"], { description: "For action='ask': queue policy if target is currently busy" })),
      timeoutSec: opt(int({ minimum: 10, maximum: 900, description: "For action='ask': timeout in seconds (default 300)" })),
      messageId: opt(str({ description: "For action='cancel': messageId returned by send" })),
      scope: opt(oneOf(["all", "outgoing", "incoming"], { description: "For action='inbox': direction filter" })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const harness = getHarness?.();
      const index = getIndex?.();
      if (!harness || !index) {
        return errOut("intercom 运行时尚未初始化");
      }

      const myId = Number(api.conversationId);
      const cp = api.checkpoint;

      // action="ask" 唤醒分支先处理，避免与首次参数分支混淆
      if (args.action === "ask" && cp?.phase === "waiting") {
        const wokeSignal = signalValue(await api.readSignal(SubmissionSettled, SIGNAL_KEY, context));
        const targetLabel = cp.targetLabel ?? `会话 #${cp.targetConversationId}`;
        if (wokeSignal !== undefined) {
          const view = projectSubmission(wokeSignal);
          const elapsedMs = cp.askedAt ? api.now() - cp.askedAt : undefined;
          if (!view.ok || view.type !== "input") {
            const err = `对端 ${targetLabel} 未能作答: ${view.error ?? view.status}`;
            if (cp.askId) {
              await upsertAskRecord(harness, context, {
                id: cp.askId, status: "failed", error: err, elapsedMs, updatedAt: api.now(),
              }).catch(() => {});
            }
            return errOut(err);
          }
          const entry = await api.commit((tx) => tx.entry(view.answerEntryId), context);
          const answer = entryToText(entry) || "(对端无文本输出)";
          if (cp.askId) {
            await upsertAskRecord(harness, context, {
              id: cp.askId, status: "answered", answer, answerEntryId: view.answerEntryId, elapsedMs, updatedAt: api.now(),
            }).catch(() => {});
          }
          return {
            output: [{ type: "text", text: `[Reply from ${targetLabel}]\n${answer}` }],
            details: {
              action: "ask",
              messageId: cp.askId,
              targetEnv: cp.targetEnv,
              targetConversationId: cp.targetConversationId,
              elapsedMs,
            },
          };
        }
        if (api.wake?.reason === "expired" || api.wake?.reason === "time") {
          if (cp.askId) {
            await upsertAskRecord(harness, context, {
              id: cp.askId, status: "failed", error: `等待 ${targetLabel} 回答超时`, updatedAt: api.now(),
            }).catch(() => {});
          }
          return errOut(`等待 ${targetLabel} 回答超时`);
        }
      }

      if (args.action === "roster") {
        const roster = await getRoster({
          cfg,
          harness,
          index,
          ctx: context,
          envFilter: args.env ?? null,
          selfId: myId,
        });
        return {
          output: [{ type: "text", text: JSON.stringify(roster, null, 2) }],
          details: { action: "roster", sessionCount: roster.sessions.length },
        };
      }

      if (args.action === "inbox") {
        const snap = await api.snapshot(AsksDoc, context);
        const scope = args.scope ?? "all";
        const all = Object.values(snap?.items ?? {}).filter(Boolean);
        const list = all.filter((a) => {
          const isOut = Number(a.fromConversationId) === myId;
          const isIn = Number(a.toConversationId) === myId;
          if (scope === "outgoing") return isOut;
          if (scope === "incoming") return isIn;
          return isOut || isIn;
        });
        list.sort((a, b) => (b.updatedAt ?? b.createdAt ?? 0) - (a.updatedAt ?? a.createdAt ?? 0));
        return {
          output: [{ type: "text", text: JSON.stringify(list.slice(0, 30), null, 2) }],
          details: { action: "inbox", count: list.length },
        };
      }

      if (cfg.peer?.allowAgentTool === false) {
        return errOut("当前配置已禁用 Agent 自主通信（peer.allowAgentTool=false）");
      }

      if (args.action === "cancel") {
        const res = await cancelPeerMessage({ harness, ctx: context }, { messageId: args.messageId });
        if (!res.ok) return errOut(res.error ?? `取消失败 (${res.outcome})`, res);
        return {
          output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          details: res,
        };
      }

      if (args.action === "send") {
        const msgId = await api.memo("intercom.msgId", randomUUID(), context);
        const existingSnap = await api.snapshot(AsksDoc, context);
        const existing = existingSnap?.items?.[msgId];
        if (existing) {
          const replayed = {
            ok: true,
            messageId: msgId,
            targetSubmissionId: existing.targetSubmissionId,
            delivery: existing.deliveryMode ?? args.delivery ?? "followUp",
            status: existing.status,
            toConversationId: existing.toConversationId,
            toEnv: existing.toEnv,
            replayed: true,
          };
          return { output: [{ type: "text", text: JSON.stringify(replayed, null, 2) }], details: replayed };
        }

        const liveDoc = await api.snapshot(LiveDoc, api.conversationId, context).catch(() => null);
        const parentSubmissionId = activeSubmissionId(liveDoc);
        const res = await sendPeerMessage(
          {
            cfg,
            harness,
            index,
            models: getModels?.(),
            ctx: context,
            ops: {
              commit: (fn, c) => api.commit(fn, c),
              conversation: (id, c) => api.conversation(id, c),
              snapshot: (tok, ...rest) => api.snapshot(tok, ...rest),
              now: () => api.now(),
            },
          },
          {
            fromConversationId: myId,
            to: args.to,
            message: args.message,
            delivery: args.delivery ?? "followUp",
            source: "agent-tool",
            parentSubmissionId,
            requestId: `foreman.intercom.send:${api.taskId}`,
            messageId: msgId,
          },
        );
        if (!res.ok) return errOut(res.error ?? "发送失败", res);
        return {
          output: [{ type: "text", text: JSON.stringify(res, null, 2) }],
          details: res,
        };
      }

      // args.action === "ask"
      const body = String(args.message ?? "").trim();
      if (!body) return errOut("ask 需要提供 message 参数");

      const myRec = index.get(myId);
      const fromEnv = myRec?.env ?? "unknown";
      const fromTitle = myRec?.title ?? `#${myId}`;
      const fromLabel = myRec?.title ? `${myRec.title} (#${myId}, ${fromEnv})` : `#${myId} (${fromEnv})`;

      const resolved = resolvePeerTarget({
        to: args.to,
        fromConversationId: myId,
        fromEnv,
        cfg,
        index,
      });
      if (!resolved.ok) return errOut(resolved.error);

      const target = await ensureTargetConversation({ cfg, harness, index, models: getModels?.(), ctx: context }, resolved);
      if (!target) {
        return errOut(
          resolved.needsCreate
            ? `无法为环境 ${resolved.targetEnv} 创建会话（请先登录并设置默认模型）`
            : `找不到目标会话 "${args.to}"`,
        );
      }

      const targetConvId = Number(target.conversationId);
      if (targetConvId === myId) return errOut("不能向当前会话自己发起提问");

      const maxDepth = cfg.peer?.maxDepth ?? 2;
      const asksSnap = await api.snapshot(AsksDoc, context);
      const activeAsks = Object.values(asksSnap?.items ?? {}).filter((a) => a.status === "waiting");
      const chainDepth = computeChainDepth(activeAsks, myId);
      if (chainDepth >= maxDepth) {
        return errOut(`已达到嵌套调用深度上限 (${maxDepth})，请直接汇总已知信息或请用户介入`);
      }
      if (wouldCycle(activeAsks, myId, targetConvId)) {
        return errOut(`检测到调用环路（会话 #${targetConvId} 正在等待当前会话的答复），已拒绝`);
      }

      const askId = await api.memo("ask.id", randomUUID(), context);
      const askedAt = await api.memo("ask.at", api.now(), context);
      const timeoutMs = (args.timeoutSec ?? 300) * 1000;
      const targetEnv = target.env ?? target.rec?.env ?? "unknown";
      const toTitle = target.rec?.title ?? targetEnv;

      const handle = await api.conversation(targetConvId, context);
      if (!handle) return errOut(`找不到目标会话 #${targetConvId}`);

      const resolvedTargetLabel = target.rec?.title
        ? `${target.rec.title} (#${targetConvId}, ${targetEnv})`
        : `${targetEnv} (#${targetConvId})`;

      const entryData = {
        messageId: askId,
        mode: "ask",
        fromConversationId: myId,
        fromEnv,
        fromTitle,
        toConversationId: targetConvId,
        toEnv: targetEnv,
        toTitle,
        body,
        sentAt: askedAt,
      };
      const modelText = formatIntercomModelText({ mode: "ask", fromLabel, body });

      let targetSubId;
      await api.commit(async (tx) => {
        targetSubId = await handle.admit(tx, {
          type: "input",
          content: modelText,
          whenBusy: args.whenBusy === "steer" ? "steer" : "followUp",
          onAbort: "keep",
          requestId: `foreman.intercom.ask:${api.taskId}`,
          entry: { kind: INTERCOM_ENTRY_KIND, data: entryData },
          notify: { taskId: api.taskId, key: SIGNAL_KEY },
        });
        const submissionId = activeSubmissionId(await tx.doc(LiveDoc, api.conversationId));
        await appendAskInTx(tx, {
          id: askId,
          kind: "intercom",
          deliveryMode: "ask",
          source: "agent-tool",
          status: "waiting",
          fromEnv,
          toEnv: targetEnv,
          fromConversationId: myId,
          toConversationId: targetConvId,
          taskId: Number(api.taskId),
          submissionId,
          targetSubmissionId: Number(targetSubId),
          question: truncate(body, 2000),
          createdAt: askedAt,
          updatedAt: askedAt,
        });
      }, context);
      notifyAsksChanged();

      return {
        kind: "sleep",
        signals: [SubmissionSettled.key(SIGNAL_KEY)],
        until: askedAt + timeoutMs,
        checkpoint: {
          phase: "waiting",
          askId,
          askedAt,
          targetConversationId: targetConvId,
          targetEnv,
          targetLabel: resolvedTargetLabel,
        },
      };
    },
  });

  return defineExtension({
    name: INTERCOM_EXTENSION_NAME,
    tasks: [IntercomAskTask],
    sections: [topologySection],
    tools: [intercomTool],
  });
}
