import type { ToolSlotStatus } from "@/api/types";

export type Tone = "ok" | "warn" | "bad" | "peer" | "brand" | "muted" | "plain";

export const toneText: Record<Tone, string> = {
  ok: "text-ok",
  warn: "text-warn",
  bad: "text-bad",
  peer: "text-peer",
  brand: "text-brand",
  muted: "text-muted-foreground",
  plain: "text-foreground",
};

export const toneBg: Record<Tone, string> = {
  ok: "bg-ok",
  warn: "bg-warn",
  bad: "bg-bad",
  peer: "bg-peer",
  brand: "bg-brand",
  muted: "bg-muted-foreground",
  plain: "bg-foreground",
};

export const toneSoftBg: Record<Tone, string> = {
  ok: "bg-ok/10",
  warn: "bg-warn/10",
  bad: "bg-bad/10",
  peer: "bg-peer/12",
  brand: "bg-brand/10",
  muted: "bg-muted/60",
  plain: "bg-surface-2",
};

export const toolSlotTone: Record<ToolSlotStatus, Tone> = {
  pending: "muted",
  running: "brand",
  sleeping: "muted",
  waiting: "warn",
  done: "ok",
};

export const toolSlotLabel: Record<ToolSlotStatus, string> = {
  pending: "排队中",
  running: "执行中",
  sleeping: "休眠",
  waiting: "等待中",
  done: "已完成",
};


export function isStale(lastEventAt: number | null, now: number, everyMs?: number): boolean {
  if (!everyMs || lastEventAt === null) return false;
  return now - lastEventAt > everyMs;
}
