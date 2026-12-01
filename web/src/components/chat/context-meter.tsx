/**
 * 上下文用量：当前会话的 prompt 占模型上下文窗口的比例。
 *
 * 数据全部来自会话快照（最后一条带 usage 的 assistant 消息）和模型列表，
 * 不需要额外请求，/compact 后立刻回落。
 * 图标和左边的模型芯片同一套灰色，只在真正要注意时变色：黄 ≥50%，红 ≥85%；
 * 模型上下文窗口未知时只显示 token 数。
 */
import { useMemo } from "react";
import { CircleGaugeIcon } from "lucide-react";
import type { EntryView } from "@/api/types";
import { tokens as fmtTokens } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";
import { useConversation } from "@/state/conv-store";

function lastPrompt(entries: readonly EntryView[] | undefined) {
  for (let i = (entries?.length ?? 0) - 1; i >= 0; i--) {
    const e = entries![i];
    if (e.kind === "assistant" && e.usage) return e;
  }
  return undefined;
}

export function ContextMeter({ conversationId }: { conversationId: number }) {
  const { models } = useApp();
  const conv = useConversation(conversationId).data;

  const info = useMemo(() => {
    const last = lastPrompt(conv?.entries);
    const u = last?.usage;
    if (!last || !u) return null;
    const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    const m = models?.models.find((x) => x.id === last.model && (!last.provider || x.provider === last.provider));
    const ctxWindow = m?.contextWindow;
    const pct = ctxWindow && ctxWindow > 0 ? prompt / ctxWindow : undefined;
    const total = conv?.usage?.totals?.totalTokens;
    const cacheHit = prompt > 0 ? (u.cacheRead ?? 0) / prompt : 0;
    return { prompt, ctxWindow, pct, total, cacheHit };
  }, [conv, models]);

  if (!info) return null;

  const iconTone = info.pct === undefined ? "text-muted-foreground" : info.pct >= 0.85 ? "text-bad" : info.pct >= 0.5 ? "text-warn" : "text-muted-foreground";
  const title = [
    `上下文 ${fmtTokens(info.prompt)}${info.ctxWindow ? ` / ${fmtTokens(info.ctxWindow)}` : ""}（模型未报告窗口大小）`,
    info.total !== undefined ? `本会话累计 ${fmtTokens(info.total)} tokens` : null,
    `缓存命中 ${Math.round(info.cacheHit * 100)}%`,
    info.pct !== undefined && info.pct >= 0.75 ? "接近上限，考虑 /compact" : null,
  ].filter(Boolean).join("\n");

  return (
    <span
      className={cn("flex h-6 shrink-0 items-center gap-1.5 px-2 text-[11px] tabular-nums", info.pct === undefined ? "text-muted-foreground" : "text-foreground/80")}
      title={title}
    >
      <CircleGaugeIcon className={cn("size-3 shrink-0", iconTone)} />
      <span>{info.pct !== undefined ? `上下文 ${Math.round(info.pct * 100)}%` : `上下文 ${fmtTokens(info.prompt)}`}</span>
    </span>
  );
}
