/**
 * 瞬时提示栈。
 *
 * 斜杠命令和模型切换的结果必须有地方落地 —— 命令不进转录，
 * 如果执行结果也不显示，用户就会觉得「按了没反应」。
 * 所以：右下角浮层，成功 4.5s、失败 8s 自动消失，也可以手动关。
 */
import { CheckIcon, InfoIcon, TriangleAlertIcon, XCircleIcon, XIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useApp, type NoticeTone } from "@/state/app-store";

const TONE: Record<
  NoticeTone,
  { bar: string; text: string; icon: typeof CheckIcon }
> = {
  ok: { bar: "bg-ok", text: "text-ok", icon: CheckIcon },
  bad: { bar: "bg-bad", text: "text-bad", icon: XCircleIcon },
  warn: { bar: "bg-warn", text: "text-warn", icon: TriangleAlertIcon },
  brand: { bar: "bg-brand", text: "text-brand", icon: InfoIcon },
  peer: { bar: "bg-peer", text: "text-peer", icon: InfoIcon },
};

export function NoticeStack() {
  const { notices, dismissNotice } = useApp();
  if (notices.length === 0) return null;

  return (
    <div
      className="pointer-events-none fixed right-3 bottom-3 z-50 flex w-[22rem] max-w-[calc(100vw-1.5rem)] flex-col gap-1.5"
      role="status"
      aria-live="polite"
    >
      {notices.map((n) => {
        const tone = TONE[n.tone];
        const Icon = tone.icon;
        return (
          <div
            key={n.id}
            className={cn(
              "bg-popover border-line-strong pointer-events-auto relative overflow-hidden",
              "animate-rise rounded-lg border pl-3 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.85)]",
              "motion-reduce:animate-none",
            )}
          >
            <span className={cn("absolute inset-y-0 left-0 w-0.5", tone.bar)} />
            <div className="flex items-start gap-2 py-2 pr-2">
              <Icon className={cn("mt-px size-3.5 shrink-0", tone.text)} />
              <div className="min-w-0 flex-1">
                <p className="text-foreground/90 text-[11.5px] leading-snug font-medium break-words">
                  {n.title}
                </p>
                {n.detail && (
                  <p className="text-muted-foreground mt-0.5 text-[10.5px] leading-snug break-words">
                    {n.detail}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => dismissNotice(n.id)}
                aria-label="关闭提示"
                className="text-muted-foreground/50 hover:bg-surface-3 hover:text-foreground -mt-0.5 flex size-4 shrink-0 items-center justify-center rounded transition-colors"
              >
                <XIcon className="size-3" />
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}
