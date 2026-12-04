import { useCallback, useEffect, useState } from "react";
import { Columns2Icon, ExternalLinkIcon, LoaderIcon, MessagesSquareIcon, RefreshCwIcon, SendIcon } from "lucide-react";
import { api } from "@/api/client";
import type { IntercomRosterResponse, IntercomSessionView } from "@/api/types";
import { StatusDot } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { FieldLabel, Select } from "@/components/ui/field";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";

type DeliveryMode = "followUp" | "silent" | "steer";

function stateBadge(state: string): { label: string; tone: "ok" | "warn" | "muted" | "brand" } {
  if (state === "idle") return { label: "空闲", tone: "ok" };
  if (state === "thinking") return { label: "思考中", tone: "brand" };
  if (state.startsWith("tool:")) return { label: state, tone: "warn" };
  return { label: state || "运行中", tone: "brand" };
}

export function IntercomDialog() {
  const {
    intercomOpen, closeIntercom, activeConvId, openConversation, notify,
  } = useApp();

  const [roster, setRoster] = useState<IntercomRosterResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [targetId, setTargetId] = useState<string>("");
  const [delivery, setDelivery] = useState<DeliveryMode>("followUp");
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadRoster = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const r = await api.intercomRoster({ selfId: activeConvId ?? undefined });
      setRoster(r);
      const others = r.sessions.filter((s) => !s.isSelf);
      if (others.length > 0) {
        setTargetId((prev) => (others.some((o) => `#${o.conversationId}` === prev) ? prev : `#${others[0].conversationId}`));
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [activeConvId]);

  useEffect(() => {
    if (!intercomOpen) return;
    setMessage("");
    void loadRoster();
  }, [intercomOpen, loadRoster]);

  const sessions = roster?.sessions ?? [];
  const selectable = sessions.filter((s) => !s.isSelf);

  const handleSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!targetId || !message.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await api.intercomSend({
        ...(activeConvId !== null ? { fromConversationId: activeConvId } : {}),
        to: targetId,
        message: message.trim(),
        delivery,
      });
      if (!res.ok) {
        setError(res.error ?? "发送失败");
        return;
      }
      notify({
        tone: "ok",
        title: `已发送给 ${res.toEnv} #${res.toConversationId}`,
        detail: delivery === "silent" ? "已静默写入上下文（未唤醒）" : delivery === "steer" ? "已中途纠偏" : `投递状态：${res.status}`,
      });
      setMessage("");
      void loadRoster();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };

  const jumpTo = (s: IntercomSessionView, split = false) => {
    openConversation({ conversationId: s.conversationId, env: s.env, title: s.title, cwd: s.cwd ?? undefined }, { split });
    closeIntercom();
  };

  return (
    <Dialog open={intercomOpen} onOpenChange={(o) => !o && closeIntercom()}>
      <DialogContent className="flex max-h-[85vh] flex-col sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <MessagesSquareIcon className="text-peer size-4" />
            会话间通信 · Intercom
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => void loadRoster()}
              disabled={loading}
              title="刷新在线状态"
              className="ml-auto"
            >
              <RefreshCwIcon className={cn("size-3.5", loading && "animate-spin")} />
            </Button>
          </DialogTitle>
          <DialogDescription className="text-[11.5px]">
            查看跨环境所有活跃会话的实时状态，并直接派发任务（followUp）、静默同步上下文（silent）或给运行中的会话中途纠偏（steer）。快捷键 Cmd/Ctrl+Shift+M。
          </DialogDescription>
        </DialogHeader>

        {error && (
          <div className="border-bad/35 bg-bad/10 text-bad rounded-md border px-2.5 py-1.5 text-xs break-words">
            {error}
          </div>
        )}

        <div className="border-line pg-scroll-y max-h-56 divide-y rounded-lg border">
          {sessions.length === 0 ? (
            <div className="text-muted-foreground p-4 text-center text-xs">
              {loading ? "加载会话花名册…" : "暂无活跃会话"}
            </div>
          ) : (
            sessions.map((s) => {
              const badge = stateBadge(s.state);
              return (
                <div
                  key={s.conversationId}
                  className={cn(
                    "flex items-center gap-2 px-3 py-2 text-xs",
                    s.isSelf ? "bg-surface-2/60" : "hover:bg-surface-2/40",
                  )}
                >
                  <StatusDot tone={badge.tone === "warn" ? "warn" : badge.tone === "ok" ? "ok" : "brand"} size="sm" live={s.state !== "idle"} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="text-foreground truncate font-medium">
                        {s.title || `#${s.conversationId}`}
                      </span>
                      <span className="text-muted-foreground font-mono text-[10.5px]">#{s.conversationId}</span>
                      <span className="bg-surface-3 text-muted-foreground rounded px-1 py-px text-[10px]">{s.env}</span>
                      {s.isSelf && <span className="bg-brand/15 text-brand rounded px-1 py-px text-[10px]">当前</span>}
                      {s.queuedCount > 0 && (
                        <span className="bg-warn/15 text-warn rounded px-1 py-px text-[10px]">队列 {s.queuedCount}</span>
                      )}
                    </div>
                    <div className="text-muted-foreground mt-0.5 truncate text-[10.5px]">
                      {badge.label} · {s.liveSummary}{s.cwd ? ` · ${s.cwd}` : ""}
                    </div>
                  </div>
                  {!s.isSelf && (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        type="button"
                        size="xs"
                        variant={targetId === `#${s.conversationId}` ? "default" : "ghost"}
                        onClick={() => setTargetId(`#${s.conversationId}`)}
                      >
                        选中
                      </Button>
                      <button
                        type="button"
                        onClick={() => jumpTo(s, false)}
                        title="切换到该会话"
                        className="text-muted-foreground hover:bg-surface-3 hover:text-foreground rounded p-1"
                      >
                        <ExternalLinkIcon className="size-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => jumpTo(s, true)}
                        title="在右侧分屏打开"
                        className="text-muted-foreground hover:bg-surface-3 hover:text-foreground rounded p-1"
                      >
                        <Columns2Icon className="size-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <form onSubmit={handleSend} className="space-y-3 pt-1">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <FieldLabel>目标会话</FieldLabel>
              <Select value={targetId} onChange={(e) => setTargetId(e.target.value)} disabled={selectable.length === 0}>
                {selectable.length === 0 && <option value="">无其他活跃会话</option>}
                {selectable.map((s) => (
                  <option key={s.conversationId} value={`#${s.conversationId}`}>
                    {s.env} / {s.title || `#${s.conversationId}`} (#{s.conversationId} · {stateBadge(s.state).label})
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <FieldLabel>投递方式</FieldLabel>
              <Select value={delivery} onChange={(e) => setDelivery(e.target.value as DeliveryMode)}>
                <option value="followUp">followUp（派发执行 / 忙则排队）</option>
                <option value="silent">silent（静默写入上下文，不唤醒）</option>
                <option value="steer">steer（运行中纠偏 / 空闲则拒绝）</option>
              </Select>
            </div>
          </div>

          <div>
            <FieldLabel>消息内容</FieldLabel>
            <textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={3}
              placeholder="输入要发给目标会话的任务、上下文笔记或纠偏指令…"
              className="border-input text-foreground focus-visible:border-ring focus-visible:ring-ring/35 w-full rounded-md border bg-transparent px-2.5 py-1.5 text-xs outline-none focus-visible:ring-2 dark:bg-input/25"
            />
          </div>

          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={closeIntercom}>关闭</Button>
            <Button type="submit" size="sm" disabled={sending || !targetId || !message.trim()} className="gap-1.5">
              {sending ? <LoaderIcon className="size-3.5 animate-spin" /> : <SendIcon className="size-3.5" />}
              {sending ? "发送中…" : "发送"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
