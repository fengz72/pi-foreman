/**
 * 会话问答轴：消息区左侧留白里的一条竖向圆点，一轮问答一个点。
 *
 * 视觉按 Codex 的做法只用灰度：默认浅灰实心小点，当前视口所在轮纯黑略大
 * （滚到底时自然就是最新一轮）；悬停弹出预览卡（问题 + 回答前几行 + 「N of M」+ 时间）；
 * 点击滚到那一轮。没有连线、没有颜色、没有标签。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { EntryView } from "@/api/types";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useConversation } from "@/state/conv-store";

interface Turn {
  id: number;
  index: number;
  question: string;
  preview: string;
  at?: number;
}

/** 会话里的 message id 就是 `e<entryId>`（见 convert.ts），直接当 DOM id 用 */
const domId = (id: number) => `e${id}`;

function buildTurns(entries: readonly EntryView[] | undefined): Turn[] {
  const list = entries ?? [];
  const out: Turn[] = [];
  for (let i = 0; i < list.length; i++) {
    const e = list[i];
    if (e.kind !== "user") continue;
    let preview = "";
    for (let j = i + 1; j < list.length; j++) {
      const a = list[j];
      if (a.kind === "user") break;
      if (a.kind === "assistant" && a.text?.trim()) {
        preview = a.text.trim();
        break;
      }
    }
    out.push({ id: e.id, index: out.length, question: e.text?.trim() || "(空消息)", preview, at: e.at });
  }
  return out;
}

export function TurnRail({ conversationId, rootRef }: { conversationId: number; rootRef: React.RefObject<HTMLDivElement | null> }) {
  const conv = useConversation(conversationId).data;
  const turns = useMemo(() => buildTurns(conv?.entries), [conv?.entries]);

  const railRef = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [active, setActive] = useState(0);
  const [hovered, setHovered] = useState<number | null>(null);
  const raf = useRef(0);

  // 轴的高度决定点的间距：28px 起，轮次多时压到最少 12px
  useEffect(() => {
    const el = railRef.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setHeight(entry.contentRect.height));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 当前轮 = 视口顶部之下最近的一个用户消息；滚到底时取最后一轮
  const recompute = useCallback(() => {
    const vp = rootRef.current?.querySelector<HTMLElement>(".pg-scroll-y");
    if (!vp) return;
    const vpTop = vp.getBoundingClientRect().top;
    const atBottom = vp.scrollTop + vp.clientHeight >= vp.scrollHeight - 4;
    let current = 0;
    for (let i = 0; i < turns.length; i++) {
      const el = document.getElementById(domId(turns[i].id));
      if (!el) continue;
      if (el.getBoundingClientRect().top - vpTop <= 72) current = i;
    }
    setActive(atBottom && turns.length > 0 ? turns.length - 1 : current);
  }, [turns, rootRef]);

  useEffect(() => {
    const vp = rootRef.current?.querySelector<HTMLElement>(".pg-scroll-y");
    if (!vp) return;
    const onScroll = () => {
      cancelAnimationFrame(raf.current);
      raf.current = requestAnimationFrame(recompute);
    };
    vp.addEventListener("scroll", onScroll, { passive: true });
    recompute();
    return () => {
      cancelAnimationFrame(raf.current);
      vp.removeEventListener("scroll", onScroll);
    };
  }, [recompute, rootRef]);

  const jump = useCallback((id: number) => {
    document.getElementById(domId(id))?.scrollIntoView({ block: "start", behavior: "smooth" });
  }, []);

  if (turns.length < 2) return null;

  const pitch = Math.max(12, Math.min(28, (height - 16) / turns.length)); // 点列整体垂直居中
  const last = turns.length - 1;

  return (
    <div ref={railRef} className="flex w-6 shrink-0 flex-col justify-center py-2" aria-label="问答导航">
      <div className="flex flex-col items-center" style={{ gap: `${Math.max(0, pitch - 16)}px` }}>
        {turns.map((t, i) => {
          const isActive = i === active;
          const isHovered = hovered === i;
          const popUp = i / last > 0.7;
          return (
            <div key={t.id} className="relative flex h-4 w-4 items-center justify-center">
              <button
                type="button"
                onClick={() => jump(t.id)}
                onMouseEnter={() => setHovered(i)}
                onMouseLeave={() => setHovered(null)}
                onFocus={() => setHovered(i)}
                onBlur={() => setHovered(null)}
                aria-label={`第 ${i + 1} 轮：${t.question.slice(0, 40)}`}
                className="flex items-center justify-center"
              >
                <span
                  className={cn(
                    "rounded-full transition-all duration-150",
                    isActive ? "size-2 bg-foreground/65" : isHovered ? "size-2 bg-foreground/45" : "size-1.5 bg-muted-foreground/40",
                  )}
                />
              </button>

              {isHovered && (
                <div
                  className={cn(
                    "border-line-strong bg-popover absolute left-full z-20 w-72 rounded-lg border p-2.5",
                    "shadow-[0_6px_20px_-8px_rgba(0,0,0,0.25)]",
                    popUp ? "bottom-0 ml-2" : "top-0 ml-2",
                  )}
                  role="tooltip"
                >
                  <p className="text-foreground truncate text-[11.5px] font-semibold">{t.question}</p>
                  <p className="text-muted-foreground mt-1 line-clamp-3 text-[11px] leading-snug">
                    {t.preview || "（还没有文本回复）"}
                  </p>
                  <div className="text-muted-foreground/80 pg-num mt-1.5 flex items-center justify-between gap-2 text-[10px]">
                    <span>{i + 1} of {turns.length}</span>
                    <span>{dateTime(t.at)}</span>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
