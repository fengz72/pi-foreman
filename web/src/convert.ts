/**
 * EntryView[] → assistant-ui ThreadMessageLike[]
 *
 * 🔴 核心难点：pi-durable 把「工具调用」和「工具结果」存成【两条独立的 entry】
 *    （pi.assistant 里含 toolCall part，随后一条 pi.tool-result），
 *    而 assistant-ui 要求 result 挂在 assistant 消息的 tool-call part 上。
 *    所以这里要先按 callId 建索引，再回填。
 *
 * 这个文件是前端唯一需要理解 pi-durable 语义的地方（服务端已经投影过一层了）。
 */
import type { ThreadMessageLike } from "@assistant-ui/react";
import type { EntryView, ExecEntryData, IntercomEntryData, RunView, ToolResultView, ToolSlotView } from "./api/types";

/**
 * ThreadMessageLikePart 上游没有导出，只能从 content 的类型里反推。
 * 注意：content 是 `string | readonly Part[]` 联合，直接用 extends 推不出来（会得到 never），
 * 必须先用 Extract 挑出数组那一支。
 */
type Part = Extract<NonNullable<ThreadMessageLike["content"]>, readonly unknown[]>[number];

/** 把 pi-durable 的 entry 列表转成 assistant-ui 的消息列表 */
export function toThreadMessages(
  entries: readonly EntryView[],
  run?: RunView,
  pendingExecs?: readonly ExecEntryData[],
): ThreadMessageLike[] {
  // 1. 已提交的工具结果，按 callId 索引
  const resultsByCallId = new Map<string, ToolResultView>();
  const committedExecIds = new Set<string>();
  for (const e of entries) {
    if (e.kind === "toolResult" && e.toolResult) resultsByCallId.set(e.toolResult.callId, e.toolResult);
    if (e.kind === "exec" && e.data && typeof e.data === "object") {
      const execId = (e.data as { execId?: unknown }).execId;
      if (typeof execId === "string" && execId) committedExecIds.add(execId);
    }
  }
  // 2. 进行中的工具槽位，按 callId 索引（用于显示还没落库的调用）
  const liveByCallId = new Map<string, ToolSlotView>();
  for (const slot of run?.tools ?? []) liveByCallId.set(slot.callId, slot);

  const out: ThreadMessageLike[] = [];
  const lastEntryId = entries.length ? entries[entries.length - 1]!.id : undefined;

  for (const entry of entries) {
    switch (entry.kind) {
      case "user": {
        if (!entry.text) break;
        out.push({
          id: `e${entry.id}`,
          role: "user",
          content: [{ type: "text", text: entry.text }],
          ...(entry.at ? { createdAt: new Date(entry.at) } : {}),
        });
        break;
      }

      case "assistant": {
        const parts: Part[] = [];
        if (entry.thinking) parts.push({ type: "reasoning", text: entry.thinking } as Part);
        if (entry.text) parts.push({ type: "text", text: entry.text } as Part);

        for (const call of entry.toolCalls ?? []) {
          const result = resultsByCallId.get(call.id);
          const live = liveByCallId.get(call.id);
          const part: Record<string, unknown> = {
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.name,
            args: call.args,
            argsText: safeStringify(call.args),
          };
          if (call.argsError) part.argsText = call.argsError;
          if (result) {
            // 已落库：带上结果和错误标记
            part.result = result.text;
            part.isError = result.isError;
            // diff 作为 artifact 传给自定义渲染器（assistant-ui 的 tool-call part 支持 artifact）
            if (result.diff) part.artifact = { diff: result.diff, durationMs: result.durationMs };
            else if (result.durationMs !== undefined) part.artifact = { durationMs: result.durationMs };
          } else if (live) {
            // 还在跑：标记为 preliminary，让 UI 显示 spinner + 实时输出
            part.isPreliminary = true;
            part.artifact = {
              live: true,
              status: live.status,
              output: live.output,
              droppedBytes: live.droppedBytes,
              droppedLines: live.droppedLines,
              diff: live.diff,
            };
          } else {
            // 既没结果也没 live slot（可能任务被中断）
            part.isPreliminary = true;
          }
          parts.push(part as unknown as Part);
        }

        if (parts.length === 0) break;

        // 只有「最后一条 assistant 且还在跑」才标 running
        const isLast = entry.id === lastEntryId;
        const status = isLast && run?.running
          ? { type: "running" as const }
          : entry.errorMessage
            ? { type: "incomplete" as const, reason: "error" as const, error: entry.errorMessage }
            : { type: "complete" as const, reason: "stop" as const };

        out.push({
          id: `e${entry.id}`,
          role: "assistant",
          content: parts,
          status,
          ...(entry.at ? { createdAt: new Date(entry.at) } : {}),
          ...(entry.model || entry.provider
            // metadata.custom 要求 ReadonlyJSONValue：不能带 undefined 值，先过滤
            ? { metadata: { custom: compactJson({ model: entry.model, provider: entry.provider, durationMs: entry.durationMs }) } }
            : {}),
        });
        break;
      }

      case "toolResult":
        // 已经合并进对应的 assistant 消息，跳过
        break;

      case "compaction":
      case "reset": {
        // 模型上下文事件，不是用户可见消息。用 data part 让 UI 自己决定怎么渲染。
        out.push({
          id: `e${entry.id}`,
          role: "system",
          content: [{
            type: "data-pi-context",
            data: { kind: entry.kind, text: entry.text ?? "", raw: entry.data ?? null },
          } as Part],
          ...(entry.at ? { createdAt: new Date(entry.at) } : {}),
        });
        break;
      }

      case "exec": {
        if (!entry.data || typeof entry.data !== "object") break;
        out.push({
          id: `e${entry.id}`,
          role: "system",
          content: [{ type: "data-pi-exec", data: entry.data as ExecEntryData } as Part],
          ...(entry.at ? { createdAt: new Date(entry.at) } : {}),
        });
        break;
      }

      case "intercom": {
        const raw = (entry.data && typeof entry.data === "object" ? entry.data : {}) as Partial<IntercomEntryData>;
        out.push({
          id: `e${entry.id}`,
          role: "system",
          content: [{
            type: "data-pi-intercom",
            data: { ...raw, mode: raw.mode ?? "followUp", body: raw.body ?? entry.text ?? "" } as IntercomEntryData,
          } as Part],
          ...(entry.at ? { createdAt: new Date(entry.at) } : {}),
        });
        break;
      }

      case "system":
      case "other":
      default: {
        if (!entry.text) break;
        out.push({
          id: `e${entry.id}`,
          role: "system",
          content: [{ type: "data-pi-context", data: { kind: entry.kind, text: entry.text, raw: entry.data ?? null } } as Part],
          ...(entry.at ? { createdAt: new Date(entry.at) } : {}),
        });
      }
    }
  }

  // 3. 尚未落库或正在队列等待边界的 !/!! 命令输出占位
  for (const p of pendingExecs ?? []) {
    if (committedExecIds.has(p.execId)) continue;
    out.push({
      id: `pending-${p.execId}`,
      role: "system",
      content: [{ type: "data-pi-exec", data: p } as Part],
      createdAt: new Date(p.at),
    });
  }

  // 4. 正在流式生成但还没落库的文本：追加一条 running 的 assistant 消息
  const genText = run?.generation?.text;
  const genThinking = run?.generation?.thinking;
  if (run?.running && (genText || genThinking)) {
    const parts: Part[] = [];
    if (genThinking) parts.push({ type: "reasoning", text: genThinking } as Part);
    if (genText) parts.push({ type: "text", text: genText } as Part);
    if (parts.length) {
      out.push({
        id: `live-generation-${run.runTaskId ?? "x"}`,
        role: "assistant",
        content: parts,
        status: { type: "running" },
      });
    }
  }

  return out;
}

/**
 * 从 AppendMessage 里抽出纯文本，用于 POST 给服务端。
 * assistant-ui 的 content 是 part 数组，我们只支持文本（附件走单独通道）。
 */
export function textFromAppendMessage(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p) => {
      if (!p || typeof p !== "object") return "";
      const part = p as { type?: string; text?: unknown };
      return part.type === "text" && typeof part.text === "string" ? part.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** 去掉 undefined 值，使其满足 ReadonlyJSONValue */
function compactJson(obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value ?? {});
  } catch {
    return "{}";
  }
}
