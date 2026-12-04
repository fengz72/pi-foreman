/**
 * 面板：当前会话的协作时间线（AsksDoc 账本，支持 WS 实时推送与排队取消）。
 *
 * 展示 intercom（会话间协同：ask / followUp / steer / silent）、ask_teacher（向 codex / gemini 顾问提问）与
 * spawn（派发并行子会话，可带角色 / 独立 worktree）三类记录。
 */
import { useCallback, useEffect, useState } from "react";
import {
  ArrowRightIcon, BanIcon, GitForkIcon, GraduationCapIcon, LoaderIcon, MessagesSquareIcon, RefreshCwIcon, TriangleAlertIcon,
} from "lucide-react";
import { api, ApiRequestError } from "@/api/client";
import type { AskRecordDto, ConversationAsksResponse } from "@/api/types";
import { wsClient } from "@/api/ws";
import { StatusDot, Placeholder } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { duration, oneLine, relTimeShort } from "@/lib/format";
import { toneText, type Tone } from "@/lib/semantics";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";

const STATUS_META: Record<string, { label: string; tone: Tone }> = {
  queued: { label: "排队中", tone: "brand" },
  waiting: { label: "等待答复", tone: "warn" },
  delivered: { label: "已送达", tone: "ok" },
  answered: { label: "已回答", tone: "ok" },
  cancelled: { label: "已取消", tone: "muted" },
  failed: { label: "失败", tone: "bad" },
};

function statusMeta(status: string | undefined) {
  return STATUS_META[status ?? ""] ?? { label: status ?? "未知", tone: "muted" as Tone };
}

function counterpart(ask: AskRecordDto): string {
  if (ask.kind === "teacher") return ask.who ?? "teacher";
  const target = ask.toEnv ?? "peer";
  return ask.toConversationId !== undefined ? `${target} #${ask.toConversationId}` : target;
}

function spawnTitle(ask: AskRecordDto): string {
  const to = ask.toConversationId !== undefined ? `#${ask.toConversationId}` : (ask.toEnv ?? "…");
  return `spawn${ask.role ? ` (${ask.role})` : ""} → ${to}${ask.worktreePath ? " · worktree" : ""}`;
}

function intercomTitle(ask: AskRecordDto): string {
  const mode = ask.deliveryMode ?? "ask";
  return `intercom:${mode} → ${counterpart(ask)}`;
}

function KindIcon({ kind }: { kind: string }) {
  if (kind === "teacher") return <GraduationCapIcon className="text-brand/80 size-3.5 shrink-0" />;
  if (kind === "spawn") return <GitForkIcon className="text-ok/80 size-3.5 shrink-0" />;
  return <MessagesSquareIcon className="text-peer/80 size-3.5 shrink-0" />;
}

function AskCard({
  ask,
  activeConvId,
  onJump,
  onCancel,
  cancelling,
}: {
  ask: AskRecordDto;
  activeConvId: number;
  onJump: (convId: number, env?: string) => void;
  onCancel: (id: string) => void;
  cancelling: boolean;
}) {
  const meta = statusMeta(ask.status);
  const direction = ask.kind === "spawn"
    ? `#${ask.fromConversationId ?? "?"} ↓ 派发子会话 #${ask.toConversationId ?? "?"}`
    : ask.kind === "teacher"
    ? null
    : ask.fromConversationId !== undefined && ask.toConversationId !== undefined && ask.toConversationId !== ask.fromConversationId
      ? `${ask.fromEnv ?? "?"} #${ask.fromConversationId} → ${ask.toEnv ?? "?"} #${ask.toConversationId}`
      : null;

  const peerConvId = ask.fromConversationId === activeConvId ? ask.toConversationId : ask.fromConversationId;
  const peerEnv = ask.fromConversationId === activeConvId ? ask.toEnv : ask.fromEnv;
  const canJump = ask.kind !== "teacher" && peerConvId !== undefined && peerConvId !== activeConvId;
  const canCancel = ask.kind === "intercom" && (ask.status === "queued" || ask.status === "waiting") && ask.targetSubmissionId !== undefined;

  return (
    <li className="border-line bg-surface/40 rounded-md border px-2.5 py-2">
      <div className="flex items-center gap-1.5">
        <KindIcon kind={ask.kind} />
        <span className="text-foreground/85 min-w-0 flex-1 truncate text-[11.5px] font-medium">
          {ask.kind === "teacher"
            ? `ask_teacher: ${counterpart(ask)}`
            : ask.kind === "spawn" ? spawnTitle(ask) : intercomTitle(ask)}
        </span>
        <span className={cn("shrink-0 inline-flex items-center gap-1 rounded px-1.5 py-px text-[10px]", toneText[meta.tone])}>
          <StatusDot tone={meta.tone} size="sm" live={ask.status === "waiting" || ask.status === "queued"} />
          {meta.label}
        </span>
      </div>

      {direction && (
        <div className="text-muted-foreground/70 mt-1 flex items-center gap-1 font-mono text-[10px]">
          {ask.kind === "spawn"
            ? <span className="truncate">{direction}</span>
            : (
              <>
                <span className="truncate">{direction.split(" → ")[0]}</span>
                <ArrowRightIcon className="size-2.5 shrink-0" />
                <span className="truncate">{direction.split(" → ")[1]}</span>
              </>
            )}
        </div>
      )}

      <p className="text-foreground/85 mt-1.5 line-clamp-3 text-[11.5px] whitespace-pre-wrap break-words">
        {ask.question ? oneLine(ask.question, 280) : "（无内容）"}
      </p>

      {ask.answer && (
        <p className="text-muted-foreground bg-surface-2/60 mt-1.5 line-clamp-4 rounded px-2 py-1 text-[11px] whitespace-pre-wrap break-words">
          {ask.answer}
        </p>
      )}
      {ask.error && (
        <p className="text-bad bg-bad/8 mt-1.5 line-clamp-3 rounded px-2 py-1 text-[11px] break-words">
          {ask.error}
        </p>
      )}

      <div className="text-muted-foreground/60 pg-num mt-1.5 flex items-center gap-2 text-[10px]">
        {ask.elapsedMs !== undefined && ask.elapsedMs !== null && <span>耗时 {duration(ask.elapsedMs)}</span>}
        {ask.createdAt !== undefined && ask.createdAt !== null && (
          <span title={new Date(ask.createdAt).toLocaleString()}>{relTimeShort(ask.createdAt)}</span>
        )}
        <span className="flex-1" />
        {canJump && (
          <button
            type="button"
            onClick={() => onJump(peerConvId, peerEnv)}
            className="text-peer hover:underline"
          >
            打开 #{peerConvId}
          </button>
        )}
        {canCancel && (
          <button
            type="button"
            disabled={cancelling}
            onClick={() => onCancel(ask.id)}
            className="text-bad inline-flex items-center gap-0.5 hover:underline disabled:opacity-50"
          >
            <BanIcon className="size-2.5" />
            {cancelling ? "取消中…" : "取消"}
          </button>
        )}
      </div>
    </li>
  );
}

export function AsksPanel() {
  const { activeConvId, conversations, openConversation, notify } = useApp();
  const activeConv = conversations.find((c) => c.conversationId === activeConvId);
  const [state, setState] = useState<{ loading: boolean; asks: AskRecordDto[]; error: string | null }>({
    loading: false, asks: [], error: null,
  });
  const [cancellingId, setCancellingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (activeConvId === null) {
      setState({ loading: false, asks: [], error: null });
      return;
    }
    setState((s) => ({ ...s, loading: true, error: null }));
    try {
      const r = await api.fetchConversationAsks(activeConvId);
      setState({ loading: false, asks: r.asks ?? [], error: null });
    } catch (e) {
      setState({
        loading: false,
        asks: [],
        error: e instanceof ApiRequestError ? e.message : e instanceof Error ? e.message : String(e),
      });
    }
  }, [activeConvId]);

  useEffect(() => {
    void load();
    if (activeConvId === null) return;
    return wsClient.subscribe(`asks:${activeConvId}`, (raw) => {
      const msg = raw as Partial<ConversationAsksResponse>;
      if (msg && Array.isArray(msg.asks)) {
        setState({ loading: false, asks: msg.asks, error: null });
      }
    });
  }, [activeConvId, load]);

  const handleJump = (convId: number, env?: string) => {
    const found = conversations.find((c) => c.conversationId === convId);
    openConversation(found ?? { conversationId: convId, env: env ?? "local" });
  };

  const handleCancel = async (messageId: string) => {
    setCancellingId(messageId);
    try {
      const res = await api.intercomCancel(messageId);
      notify({
        tone: res.ok ? "ok" : "warn",
        title: res.ok ? "已取消排队消息" : "无法取消",
        detail: res.error,
      });
    } catch (e) {
      notify({ tone: "bad", title: "取消失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setCancellingId(null);
    }
  };

  const header = (
    <div className="border-line bg-surface/40 flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5">
      <MessagesSquareIcon className="text-muted-foreground/70 size-3 shrink-0" />
      <span className="text-muted-foreground min-w-0 flex-1 truncate text-[10.5px]" title={activeConv?.title}>
        {activeConv ? `会话 #${activeConvId} · 协作记录` : "协作记录"}
      </span>
      <span className="text-muted-foreground pg-num shrink-0 text-[10.5px]">{state.asks.length} 条</span>
      <Button
        variant="ghost"
        size="icon-xs"
        onClick={() => void load()}
        disabled={state.loading || activeConvId === null}
        title="刷新协作记录"
        aria-label="刷新协作记录"
        className="text-muted-foreground hover:text-foreground"
      >
        <RefreshCwIcon className={cn("size-3", state.loading && "animate-spin")} />
      </Button>
    </div>
  );

  if (activeConvId === null) {
    return (
      <section className="flex min-h-0 flex-1 flex-col">
        {header}
        <Placeholder
          icon={<MessagesSquareIcon className="size-5" />}
          title="还没有选中的会话"
          detail="在左栏打开一个会话，这里会显示它发起或收到的 intercom / ask_teacher / spawn 记录。"
        />
      </section>
    );
  }

  return (
    <section className="flex min-h-0 flex-1 flex-col">
      {header}
      {state.error ? (
        <Placeholder tone="bad" icon={<TriangleAlertIcon className="size-5" />} title="读取协作记录失败" detail={state.error} />
      ) : state.loading && state.asks.length === 0 ? (
        <div className="text-muted-foreground flex items-center gap-2 px-3 py-3 text-[11px]">
          <LoaderIcon className="size-3 animate-spin" />
          正在读取协作记录…
        </div>
      ) : state.asks.length === 0 ? (
        <Placeholder
          icon={<MessagesSquareIcon className="size-5" />}
          title="这个会话还没有协作记录"
          detail="调用 intercom（会话间通信）、ask_teacher（咨询顾问）或 spawn（派发并行子会话）后，会实时显示在这里。"
        />
      ) : (
        <ol className="pg-scroll-y divide-line min-h-0 flex-1 divide-y space-y-1.5 p-2">
          {state.asks.map((ask) => (
            <AskCard
              key={ask.id}
              ask={ask}
              activeConvId={activeConvId}
              onJump={handleJump}
              onCancel={handleCancel}
              cancelling={cancellingId === ask.id}
            />
          ))}
        </ol>
      )}
    </section>
  );
}
