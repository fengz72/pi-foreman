import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { relTimeShort } from "@/lib/format";
import { isStale, toneBg, toneText, type Tone } from "@/lib/semantics";
import type { WsStatus } from "@/api/ws";
import { useNow } from "@/state/now";

export function StatusDot({
  tone,
  live = false,
  size = "md",
  className,
  title,
}: {
  tone: Tone;
  live?: boolean;
  size?: "sm" | "md";
  className?: string;
  /** 悬停提示（点本身不占文字空间） */
  title?: string;
}) {
  return (
    <span
      aria-hidden
      title={title}
      className={cn(
        "inline-block shrink-0 rounded-full",
        size === "sm" ? "size-1.5" : "size-2",
        toneBg[tone],
        live && "animate-live",
        tone === "muted" && "opacity-45",
        className,
      )}
    />
  );
}

/** WebSocket 频道连接状态（事件驱动频道不误报陈旧） */
export function Freshness({
  status,
  lastEventAt,
  everyMs,
  label,
  className,
  compact = false,
}: {
  status: WsStatus;
  lastEventAt: number | null;
  everyMs?: number;
  label?: string;
  className?: string;
  compact?: boolean;
}) {
  const now = useNow();
  const stale = status === "open" && isStale(lastEventAt, now, everyMs);
  const tone: Tone = status === "error" ? "bad" : status === "connecting" ? "warn" : stale ? "warn" : "ok";

  const full =
    status === "error"
      ? "已断开 · 正在自动重连"
      : status === "connecting"
        ? "连接中"
        : status === "idle"
          ? "未连接"
          : lastEventAt === null
            ? "已连接"
            : stale
              ? `数据陈旧 · 最后更新 ${relTimeShort(lastEventAt, now)}`
              : `最后更新 ${relTimeShort(lastEventAt, now)}`;

  const text =
    compact && status === "open" && lastEventAt !== null && !stale
      ? relTimeShort(lastEventAt, now)
      : full;

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-[10.5px] leading-none whitespace-nowrap",
        toneText[tone],
        className,
      )}
      title={label ? `${label} · ${full}` : full}
    >
      <StatusDot tone={tone} size="sm" live={status === "connecting" || status === "open"} />
      <span className="pg-num">{text}</span>
    </span>
  );
}

export function ErrorBanner({ text, className }: { text: string; className?: string }) {
  return (
    <div
      role="alert"
      className={cn(
        "bg-bad/10 text-bad border-bad/25 flex items-start gap-2 border-b px-3 py-1.5 text-[11px] leading-snug",
        className,
      )}
    >
      <span className="mt-px shrink-0 font-semibold tracking-wide">服务端</span>
      <span className="break-words">{text}</span>
    </div>
  );
}

export function Placeholder({
  title,
  detail,
  tone = "muted",
  icon,
  action,
  className,
}: {
  title: string;
  detail?: ReactNode;
  tone?: Tone;
  icon?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-2 px-6 py-10 text-center",
        className,
      )}
    >
      {icon && (
        <span className={cn("mb-1 flex size-8 items-center justify-center opacity-70", toneText[tone])}>
          {icon}
        </span>
      )}
      <p className={cn("text-[12.5px] font-medium", toneText[tone])}>{title}</p>
      {detail && (
        <p className="text-muted-foreground max-w-[38ch] text-[11px] leading-relaxed">{detail}</p>
      )}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function SkeletonRows({ rows = 3, className }: { rows?: number; className?: string }) {
  return (
    <div className={cn("flex flex-col gap-2 p-3", className)}>
      {Array.from({ length: rows }, (_, i) => (
        <div
          key={i}
          className="bg-surface-2 animate-pulse rounded h-9"
          style={{ animationDelay: `${i * 90}ms`, opacity: 1 - i * 0.12 }}
        />
      ))}
    </div>
  );
}
