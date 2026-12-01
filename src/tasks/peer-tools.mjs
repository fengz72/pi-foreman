/**
 * Agent 自主跨环境协作原语（基于 pi-durable 的 section + defineTool + ToolPark）。
 *
 * 包含：
 *   1. section("foreman-topology") —— 动态注入已配置环境清单，Agent 天然知晓宿主机与容器同伴。
 *   2. list_envs 工具 —— 随时查询最新环境与会话 ID。
 *   3. ask_peer 工具（parked tool）—— Agent 自主向另一个环境（可精确到某个会话）提问并挂起等待答案：
 *        - maxDepth（默认 2）与 visited 环路检测，彻底杜绝 A→B→A 死锁；
 *        - 进行中的提问同步记入 AsksDoc，供后续调用做防环检查。
 */
import { randomUUID } from "node:crypto";
import {
  SubmissionSettled, defineExtension, defineTool, section,
} from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { AsksDoc, upsertAskRecord } from "../docs.mjs";
import { entryToText, projectSubmission, signalValue, truncate } from "../projection.mjs";

export function createPeerToolsExtension({ cfg, getHarness, getIndex, getModels }) {
  const topologySection = section("foreman-topology", async (input) => {
    const envs = cfg.environments ?? {};
    const names = Object.keys(envs);
    if (names.length === 0) return undefined;

    const index = getIndex?.();
    const myEnv = index?.get(Number(input.conversationId))?.env;
    const lines = [
      "You are running inside pi-foreman, a multi-environment coding console.",
      myEnv ? `Your current environment name is "${myEnv}".` : "",
      "Available environments you can collaborate with via `ask_peer` (when enabled).",
      "Pass targetConversationId to address one specific session (e.g. when the user writes @name); otherwise the newest session of that environment answers.",
      ...names.map((n) => {
        const e = envs[n];
        const h = cfg.hosts?.[e.host];
        const kind = `${h?.type ?? "ssh"}-${e.runtime ?? (e.container ? "docker" : "host")}`;
        const desc = e.description ? ` — ${e.description}` : "";
        const sessions = index?.forEnv(n) ?? [];
        const roster = sessions.length ? `\n    sessions: ${sessions.map((c) => `#${c.conversationId} "${c.title}"`).join(", ")}` : "";
        return `- ${n} (${kind}${e.container ? `, container=${e.container}` : ""}, cwd=${e.cwd ?? "/"})${desc}${roster}`;
      }),
    ].filter(Boolean);
    return lines.join("\n");
  });

  const listEnvsTool = defineTool({
    name: "list_envs",
    description: "List all configured host and Docker container environments and their active sessions.",
    parameters: obj({}),
    execute: async (_args, api) => {
      const index = getIndex?.();
      const myRec = index?.get(Number(api.conversationId));
      const items = Object.entries(cfg.environments ?? {}).map(([name, e]) => {
        const h = cfg.hosts?.[e.host];
        const convs = index ? index.forEnv(name) : [];
        return {
          name,
          isSelf: myRec?.env === name,
          host: e.host,
          hostType: h?.type ?? "ssh",
          runtime: e.runtime ?? (e.container ? "docker" : "host"),
          container: e.container ?? null,
          cwd: e.cwd ?? null,
          description: e.description ?? null,
          activeConversations: convs.map((c) => ({ conversationId: c.conversationId, title: c.title, cwd: c.cwd })),
        };
      });
      return { output: [{ type: "text", text: JSON.stringify(items, null, 2) }] };
    },
  });

  const askPeerTool = defineTool({
    name: "ask_peer",
    description:
      "Ask another environment's agent a question (e.g., compare environment versions, inspect container files/logs, verify builds) and wait for its reply.",
    parameters: obj({
      targetEnv: opt(str({ description: "Target environment name (see list_envs). Optional when targetConversationId is given." })),
      targetConversationId: opt(int({ description: "Exact target session id, e.g. the conversationId behind an @name the user mentioned" })),
      question: str({ description: "Clear self-contained question for the target agent" }),
      timeoutSec: opt(int({ minimum: 10, maximum: 900, description: "Timeout in seconds (default 300)" })),
    }),
    replay: "safe",
    execute: async (args, api, context) => {
      const targetLabel = args.targetEnv ?? `会话 #${args.targetConversationId}`;
      // 1. 已经被信号唤醒：读取对端答复
      const wokeSignal = signalValue(await api.readSignal(SubmissionSettled, "answered", context));
      const cp = api.checkpoint;
      if (wokeSignal !== undefined) {
        const view = projectSubmission(wokeSignal);
        const elapsedMs = cp?.askedAt ? api.now() - cp.askedAt : undefined;
        if (!view.ok || view.type !== "input") {
          const err = `对端 ${targetLabel} 未能作答: ${view.error ?? view.status}`;
          if (cp?.askId) {
            await upsertAskRecord(getHarness(), context, {
              id: cp.askId, status: "failed", error: err, elapsedMs, updatedAt: api.now(),
            }).catch(() => {});
          }
          return { output: [{ type: "text", text: err }], isError: true };
        }
        const entry = await api.commit((tx) => tx.entry(view.answerEntryId), context);
        const answer = entryToText(entry) || "(对端无文本输出)";
        if (cp?.askId) {
          await upsertAskRecord(getHarness(), context, {
            id: cp.askId, status: "answered", answer, answerEntryId: view.answerEntryId, elapsedMs, updatedAt: api.now(),
          }).catch(() => {});
        }
        return {
          output: [{ type: "text", text: `[Reply from ${targetLabel}]\n${answer}` }],
          details: { targetEnv: targetLabel, targetConversationId: cp?.targetConversationId, elapsedMs },
        };
      }

      if (api.wake?.reason === "expired" || api.wake?.reason === "time") {
        if (cp?.askId) {
          await upsertAskRecord(getHarness(), context, {
            id: cp.askId, status: "failed", error: `等待 ${targetLabel} 超时`, updatedAt: api.now(),
          }).catch(() => {});
        }
        return { output: [{ type: "text", text: `等待 ${targetLabel} 回答超时` }], isError: true };
      }

      // 2. 首次执行：权限、拓扑、深度与环路检查
      if (cfg.peer?.allowAgentTool === false) {
        return { output: [{ type: "text", text: "当前配置已禁用 Agent 自主跨环境提问（peer.allowAgentTool=false）" }], isError: true };
      }

      const index = getIndex?.();
      // 目标：优先按会话 id 精确投递，否则按环境挑最新会话（必要时新建）
      let targetEnv = args.targetEnv;
      let target;
      if (args.targetConversationId !== undefined) {
        const rec = index?.get(Number(args.targetConversationId));
        if (!rec) {
          return { output: [{ type: "text", text: `找不到会话 #${args.targetConversationId}` }], isError: true };
        }
        if (targetEnv && rec.env !== targetEnv) {
          return { output: [{ type: "text", text: `会话 #${args.targetConversationId} 属于环境 ${rec.env}，不是 ${targetEnv}` }], isError: true };
        }
        targetEnv = rec.env;
        target = { conversationId: Number(args.targetConversationId), rec };
      } else {
        if (!targetEnv) {
          return { output: [{ type: "text", text: "需要提供 targetEnv 或 targetConversationId 之一" }], isError: true };
        }
        if (!cfg.environments?.[targetEnv]) {
          return {
            output: [{ type: "text", text: `未知目标环境 "${targetEnv}"。可用环境: ${Object.keys(cfg.environments ?? {}).join(", ")}` }],
            isError: true,
          };
        }
        const { resolveOrCreateEnvConversation } = await import("./ask-peer.mjs");
        target = await resolveOrCreateEnvConversation(
          { harness: getHarness(), index, cfg, models: getModels?.(), ctx: context },
          targetEnv,
          undefined,
        );
        if (!target) {
          return { output: [{ type: "text", text: `无法为环境 ${targetEnv} 创建会话（请先登录并设置默认模型）` }], isError: true };
        }
      }

      const myRec = index?.get(Number(api.conversationId));
      const fromEnv = myRec?.env ?? "unknown";
      if (fromEnv === targetEnv) {
        return { output: [{ type: "text", text: `不能向当前所在环境 "${targetEnv}" 发起跨环境提问` }], isError: true };
      }

      // 防环 + 限深：扫描当前是否已有向我们发起并正在等待的 ask，避免 A->B->A 死锁
      const maxDepth = cfg.peer?.maxDepth ?? 2;
      const asksSnap = await api.snapshot(AsksDoc, context);
      const activeAsks = Object.values(asksSnap?.items ?? {}).filter((a) => a.status === "waiting");
      const chainDepth = computeChainDepth(activeAsks, Number(api.conversationId));
      if (chainDepth >= maxDepth) {
        return { output: [{ type: "text", text: `已达到跨环境嵌套调用深度上限 (${maxDepth})，请直接汇总已知信息或请用户介入` }], isError: true };
      }
      if (wouldCycle(activeAsks, Number(api.conversationId), targetEnv)) {
        return { output: [{ type: "text", text: `检测到跨环境调用环路（${targetEnv} 正在等待当前会话的答复），已拒绝` }], isError: true };
      }

      const askId = await api.memo("ask.id", randomUUID(), context);
      const askedAt = await api.memo("ask.at", api.now(), context);
      const timeoutMs = (args.timeoutSec ?? 300) * 1000;

      const handle = await api.conversation(target.conversationId, context);
      if (!handle) {
        return { output: [{ type: "text", text: `找不到目标会话 ${target.conversationId}` }], isError: true };
      }

      await api.commit(async (tx) => {
        await handle.admit(tx, {
          type: "input",
          content: `[来自环境 ${fromEnv} 的 Agent 提问]\n\n${args.question}`,
          requestId: `foreman.ask_peer_tool:${api.taskId}`,
          notify: { taskId: api.taskId, key: "answered" },
        });
        const doc = await tx.doc(AsksDoc);
        doc.items[askId] = {
          id: askId,
          kind: "ask",
          source: "agent-tool",
          status: "waiting",
          fromEnv,
          toEnv: targetEnv,
          fromConversationId: Number(api.conversationId),
          toConversationId: target.conversationId,
          taskId: Number(api.taskId),
          question: truncate(args.question, 2000),
          createdAt: askedAt,
          updatedAt: askedAt,
        };
        if (!doc.order.includes(askId)) doc.order.push(askId);
      }, context);

      return {
        kind: "sleep",
        signals: [SubmissionSettled.key("answered")],
        until: askedAt + timeoutMs,
        checkpoint: { askId, askedAt, targetConversationId: target.conversationId },
      };
    },
  });

  return defineExtension({
    name: "foreman-peer-tools",
    sections: [topologySection],
    tools: [listEnvsTool, askPeerTool],
  });
}

function computeChainDepth(activeAsks, currentConvId) {
  let depth = 0;
  let cursor = currentConvId;
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parent = activeAsks.find((a) => a.toConversationId === cursor);
    if (!parent?.fromConversationId) break;
    depth++;
    cursor = parent.fromConversationId;
  }
  return depth;
}

function wouldCycle(activeAsks, currentConvId, targetEnv) {
  let cursor = currentConvId;
  const seen = new Set();
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parent = activeAsks.find((a) => a.toConversationId === cursor);
    if (!parent) break;
    if (parent.fromEnv === targetEnv) return true;
    cursor = parent.fromConversationId;
  }
  return false;
}
