import { useCallback, useSyncExternalStore } from "react";
import type { ConversationView } from "@/api/types";
import type { ChannelState, WsStatus } from "@/api/ws";

export type ConvSnapshot = ChannelState<ConversationView>;

export const EMPTY_CONV: ConvSnapshot = {
  data: null,
  status: "idle",
  lastEventAt: null,
  serverError: null,
};

export interface ConvSummary {
  running: boolean;
  /** 当前工作目录（/cd 后实时变化） */
  cwd?: string;
  status: WsStatus;
  lastEventAt: number | null;
  entryCount: number;
  toolCount: number;
}

class ConversationStore {
  private map = new Map<number, ConvSnapshot>();
  private perId = new Map<number, Set<() => void>>();
  private global = new Set<() => void>();
  private revision = 0;

  set(id: number, snap: ConvSnapshot): void {
    const prev = this.map.get(id);
    if (
      prev &&
      prev.data === snap.data &&
      prev.status === snap.status &&
      prev.lastEventAt === snap.lastEventAt &&
      prev.serverError === snap.serverError
    ) {
      return;
    }
    this.map.set(id, snap);
    this.bump();
    const subs = this.perId.get(id);
    if (subs) for (const fn of subs) fn();
    for (const fn of this.global) fn();
  }

  delete(id: number): void {
    if (!this.map.delete(id)) return;
    this.bump();
    for (const fn of this.global) fn();
  }

  get(id: number): ConvSnapshot {
    return this.map.get(id) ?? EMPTY_CONV;
  }

  has(id: number): boolean {
    return this.map.has(id);
  }

  summaries(): Map<number, ConvSummary> {
    const out = new Map<number, ConvSummary>();
    for (const [id, snap] of this.map) {
      out.set(id, {
        running: snap.data?.run.running ?? false,
        ...(snap.data?.agent?.cwd ? { cwd: snap.data.agent.cwd } : {}),
        status: snap.status,
        lastEventAt: snap.lastEventAt,
        entryCount: snap.data?.entries.length ?? 0,
        toolCount: (snap.data?.run.tools.length ?? 0) + (snap.data?.run.nestedTools.length ?? 0),
      });
    }
    return out;
  }

  private bump(): void {
    this.revision++;
  }

  getRevision(): number {
    return this.revision;
  }

  subscribeGlobal(fn: () => void): () => void {
    this.global.add(fn);
    return () => this.global.delete(fn);
  }

  subscribeId(id: number, fn: () => void): () => void {
    let set = this.perId.get(id);
    if (!set) {
      set = new Set();
      this.perId.set(id, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.perId.delete(id);
    };
  }
}

export const convStore = new ConversationStore();

export function useConversation(conversationId: number | null): ConvSnapshot {
  const subscribe = useCallback(
    (onChange: () => void) => (conversationId === null ? () => {} : convStore.subscribeId(conversationId, onChange)),
    [conversationId],
  );
  const getSnapshot = useCallback(
    () => (conversationId === null ? EMPTY_CONV : convStore.get(conversationId)),
    [conversationId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useConvRevision(): number {
  const subscribe = useCallback((onChange: () => void) => convStore.subscribeGlobal(onChange), []);
  const getSnapshot = useCallback(() => convStore.getRevision(), []);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useConvSummaries(): Map<number, ConvSummary> {
  useConvRevision();
  return convStore.summaries();
}
