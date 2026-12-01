/**
 * WebSocket 多路复用客户端（单连接复用全部实时频道）。
 *
 * 频道：
 *   - envs / models / conv:<id> / login:<id>
 *   - conv:<conversationId>
 *   - login:<loginId>
 */
import { useEffect, useState } from "react";

export type WsStatus = "idle" | "connecting" | "open" | "error";

export interface ChannelState<T> {
  data: T | null;
  status: WsStatus;
  lastEventAt: number | null;
  serverError: string | null;
}

type Listener = (data: unknown) => void;
type StatusListener = (status: WsStatus) => void;

class GangwayWsClient {
  private ws: WebSocket | null = null;
  private status: WsStatus = "idle";
  private subs = new Map<string, Set<Listener>>();
  private lastData = new Map<string, unknown>();
  private statusListeners = new Set<StatusListener>();
  private reconnectTimer: number | null = null;
  private closedByApp = false;
  private retryDelay = 500;

  private url(): string {
    const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${window.location.host}/api/ws`;
  }

  private setStatus(next: WsStatus): void {
    if (this.status === next) return;
    this.status = next;
    for (const fn of this.statusListeners) fn(next);
  }

  getStatus(): WsStatus {
    return this.status;
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    fn(this.status);
    return () => this.statusListeners.delete(fn);
  }

  ensureConnected(): void {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.closedByApp = false;
    this.setStatus("connecting");
    const ws = new WebSocket(this.url());
    this.ws = ws;

    ws.onopen = () => {
      this.retryDelay = 500;
      this.setStatus("open");
      for (const channel of this.subs.keys()) {
        this.send({ type: "sub", channel });
      }
    };

    ws.onmessage = (ev) => {
      let msg: { type?: string; channel?: string; data?: unknown };
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (msg.type === "event" && typeof msg.channel === "string") {
        this.lastData.set(msg.channel, msg.data);
        const set = this.subs.get(msg.channel);
        if (set) {
          for (const fn of [...set]) fn(msg.data);
        }
      }
    };

    ws.onerror = () => {
      this.setStatus("error");
    };

    ws.onclose = () => {
      this.ws = null;
      if (this.closedByApp) {
        this.setStatus("idle");
        return;
      }
      this.setStatus("error");
      if (this.subs.size > 0 && this.reconnectTimer === null) {
        const delay = this.retryDelay;
        this.retryDelay = Math.min(8000, Math.round(this.retryDelay * 1.6));
        this.reconnectTimer = window.setTimeout(() => {
          this.reconnectTimer = null;
          if (this.subs.size > 0) this.ensureConnected();
        }, delay);
      }
    };
  }

  subscribe(channel: string, fn: Listener): () => void {
    let set = this.subs.get(channel);
    const firstForChannel = !set;
    if (!set) {
      set = new Set();
      this.subs.set(channel, set);
    }
    set.add(fn);

    const cached = this.lastData.get(channel);
    if (cached !== undefined) fn(cached);

    this.ensureConnected();
    if (firstForChannel && this.ws?.readyState === WebSocket.OPEN) {
      this.send({ type: "sub", channel });
    }

    return () => {
      const s = this.subs.get(channel);
      if (!s) return;
      s.delete(fn);
      if (s.size === 0) {
        this.subs.delete(channel);
        this.lastData.delete(channel);
        if (this.ws?.readyState === WebSocket.OPEN) {
          this.send({ type: "unsub", channel });
        }
      }
    };
  }

  private send(obj: unknown): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify(obj));
      } catch { /* ignore */ }
    }
  }
}

export const wsClient = new GangwayWsClient();

/** 订阅单一 WebSocket 频道的最新快照 */
export function useWsChannel<T>(channel: string | null): ChannelState<T> {
  const [data, setData] = useState<T | null>(null);
  const [status, setStatus] = useState<WsStatus>(() => wsClient.getStatus());
  const [lastEventAt, setLastEventAt] = useState<number | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);

  useEffect(() => {
    return wsClient.onStatus(setStatus);
  }, []);

  useEffect(() => {
    if (!channel) {
      setData(null);
      setServerError(null);
      return;
    }
    setData(null);
    setServerError(null);
    return wsClient.subscribe(channel, (raw) => {
      const parsed = raw as T & { error?: unknown };
      setData(parsed);
      setLastEventAt(Date.now());
      setServerError(typeof parsed?.error === "string" ? parsed.error : null);
    });
  }, [channel]);

  return { data, status: channel ? status : "idle", lastEventAt, serverError };
}
