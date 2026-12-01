/**
 * 单个会话面板（面板 2 的主体）。
 *
 * 数据来自 conv-store（由 ConversationStreams 保持在线），
 * 通过 useExternalStoreRuntime 接进 assistant-ui，
 * 🔴 convertMessage: (m) => m 是必需的 —— 我们的 T 是 ThreadMessageLike 而不是 ThreadMessage。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronUpIcon, CircleSlashIcon, LoaderIcon,
  RefreshCwIcon, TerminalIcon, TriangleAlertIcon, XIcon,
} from "lucide-react";
import {
  AssistantRuntimeProvider,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { api } from "@/api/client";
import { toThreadMessages, textFromAppendMessage } from "@/convert";
import type { EntryView, RunView } from "@/api/types";
import { cn } from "@/lib/utils";
import { duration as fmtDuration } from "@/lib/format";
import { useApp } from "@/state/app-store";
import { useConversation } from "@/state/conv-store";
import { useNow } from "@/state/now";
import { Freshness, Placeholder } from "@/components/common/status";
import { AssistantMessage, SystemMessage, UserMessage } from "./messages";
import { Composer, ScrollToBottomButton } from "./composer";
import { TurnRail } from "./turn-rail";

const MESSAGE_COMPONENTS = { UserMessage, AssistantMessage, SystemMessage } as const;

/**
 * 一个会话面板。单屏时它就是整个主区；分屏时左右各一个，顶部多一条 28px 的细标题（标题 + 关闭）。
 */
export function ConversationPane({ conversationId, isSplit = false }: { conversationId: number; isSplit?: boolean }) {
  const {
    envByName, conversations, splitConvId, setSplitConvId, closeConversation, notify, applyAutoTitle,
    pendingExecs, prunePendingExecs,
  } = useApp();
  const meta = conversations.find((c) => c.conversationId === conversationId);
  const snap = useConversation(conversationId);
  const conv = snap.data;
  const threadRef = useRef<HTMLDivElement>(null);
  const envName = meta?.env ?? "";
  const env = envByName(envName);
  const offline = env?.status ? !env.status.ok : false;
  const inSplit = isSplit || splitConvId !== null;

  const [olderEntries, setOlderEntries] = useState<EntryView[]>([]);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreOlder, setHasMoreOlder] = useState(true);

  useEffect(() => {
    setOlderEntries([]);
    setLoadingOlder(false);
    setHasMoreOlder(true);
  }, [conversationId]);

  const mergedEntries = useMemo(() => {
    const live = conv?.entries ?? [];
    if (olderEntries.length === 0) return live;
    const liveIds = new Set(live.map((e) => e.id));
    return [...olderEntries.filter((e) => !liveIds.has(e.id)), ...live];
  }, [olderEntries, conv?.entries]);

  const loadOlder = useCallback(async () => {
    if (loadingOlder || !hasMoreOlder) return;
    const oldest = mergedEntries[0]?.id ?? conv?.before;
    if (oldest === undefined) return;
    setLoadingOlder(true);
    try {
      const res = await api.loadEntries(conversationId, { before: oldest - 1, limit: 50 });
      if (res.entries.length > 0) {
        setOlderEntries((prev) => {
          const seen = new Set(prev.map((p) => p.id));
          return [...res.entries.filter((e) => !seen.has(e.id)), ...prev];
        });
      }
      setHasMoreOlder(res.hasMore && res.entries.length > 0);
    } catch (e) {
      notify({ tone: "bad", title: "加载历史消息失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setLoadingOlder(false);
    }
  }, [loadingOlder, hasMoreOlder, mergedEntries, conv?.before, conversationId, notify]);

  const convPendingExecs = useMemo(
    () => pendingExecs.filter((p) => p.conversationId === conversationId),
    [pendingExecs, conversationId],
  );

  useEffect(() => {
    if (convPendingExecs.length === 0) return;
    const committedExecIds = new Set<string>();
    const committedEntryIds = new Set<number>();
    for (const e of mergedEntries) {
      committedEntryIds.add(e.id);
      if (e.kind === "exec" && e.data && typeof e.data === "object") {
        const execId = (e.data as { execId?: unknown }).execId;
        if (typeof execId === "string" && execId) committedExecIds.add(execId);
      }
    }
    prunePendingExecs(conversationId, committedExecIds, committedEntryIds);
  }, [convPendingExecs.length, mergedEntries, prunePendingExecs, conversationId]);

  const messages = useMemo(
    () => toThreadMessages(mergedEntries, conv?.run, convPendingExecs),
    [mergedEntries, conv?.run, convPendingExecs],
  );

  const [sendError, setSendError] = useState<string | null>(null);

  const onNew = useCallback(
    async (m: AppendMessage) => {
      setSendError(null);
      try {
        const res = await api.sendMessage(conversationId, textFromAppendMessage(m.content));
        // 服务端给默认标题的会话自动起名了 → 同步标签与侧栏
        if (res.title) applyAutoTitle(conversationId, res.title);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        setSendError(msg);
        // 抛回去让 assistant-ui 也知道这次 append 失败了
        throw e;
      }
    },
    [conversationId, applyAutoTitle],
  );

  const onCancel = useCallback(async () => {
    await api.abort(conversationId);
  }, [conversationId]);

  const runtime = useExternalStoreRuntime<ThreadMessageLike>({
    messages,
    convertMessage: (m) => m,
    isRunning: conv?.run.running ?? false,
    onNew,
    onCancel,
  });

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 分屏时每个面板一条细标题：环境 · 会话标题 · 关闭 */}
        {inSplit && (
          <div className="border-line bg-surface/60 flex h-7 shrink-0 items-center gap-2 border-b px-2">
            <span className="text-muted-foreground shrink-0 text-[10px]">{env?.label ?? envName}</span>
            <span className="text-foreground/85 min-w-0 flex-1 truncate text-[11px]">{meta?.title || `会话 #${conversationId}`}</span>
            <button
              type="button"
              onClick={() => (isSplit ? setSplitConvId(null) : closeConversation(conversationId))}
              title={isSplit ? "关闭分屏" : "关闭会话"}
              aria-label={isSplit ? "关闭分屏" : "关闭会话"}
              className="text-muted-foreground hover:bg-surface-3 hover:text-foreground flex size-5 items-center justify-center rounded"
            >
              <XIcon className="size-3" />
            </button>
          </div>
        )}

        {snap.status === "error" && !conv && (
          <div className="bg-bad/8 border-bad/25 text-bad flex items-start gap-2 border-b px-3 py-2 text-[11px] leading-snug">
            <TriangleAlertIcon className="mt-px size-3 shrink-0" />
            <span className="min-w-0 flex-1">
              连不上会话 {conversationId} 的数据流。
              <span className="text-foreground/70">
                {" "}
                通常是后端没在跑，或者这个会话已经不存在了。
              </span>
            </span>
            <button
              type="button"
              onClick={() => closeConversation(conversationId)}
              className="border-bad/35 hover:bg-bad/15 shrink-0 rounded border px-1.5 py-0.5 text-[10.5px] transition-colors"
            >
              关掉
            </button>
          </div>
        )}

        {snap.serverError && (
          <p role="alert" className="text-bad bg-bad/8 border-bad/25 flex items-center gap-2 border-b px-3 py-1.5 text-[11px]">
            <TriangleAlertIcon className="size-3 shrink-0" />
            会话流报错：{snap.serverError}
          </p>
        )}

        {sendError && (
          <p role="alert" className="text-bad bg-bad/8 border-bad/25 flex items-center gap-2 border-b px-3 py-1.5 text-[11px]">
            <TriangleAlertIcon className="size-3 shrink-0" />
            发送失败：{sendError}
          </p>
        )}

        <RunStatusBar run={conv?.run} />

        {/* ── 线程 ── */}
        {/* 连接状态只在异常时显示，悬浮在消息区右上角 */}
        {snap.status !== "open" && (
          <Freshness
            status={snap.status}
            lastEventAt={snap.lastEventAt}
            className="bg-surface/85 border-line absolute top-2 right-3 z-10 rounded border px-1.5 py-0.5 backdrop-blur"
          />
        )}

        <div ref={threadRef} className="flex min-h-0 min-w-0 flex-1">
          {/* 问答轴：一轮一个点，悬停预览，点击跳转（只有一轮时不显示） */}
          <TurnRail conversationId={conversationId} rootRef={threadRef} />
          <ThreadPrimitive.Root className="relative flex min-h-0 min-w-0 flex-1 flex-col">
            <ThreadPrimitive.Viewport className="pg-scroll-y flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden" autoScroll>
              <div className="mx-auto w-full max-w-3xl flex-1 px-4 pt-2 pb-3">
                {conv?.before !== undefined && hasMoreOlder && (
                  <div className="mb-3 flex justify-center">
                    <button
                      type="button"
                      onClick={() => void loadOlder()}
                      disabled={loadingOlder}
                      className="border-line bg-surface-2 text-muted-foreground hover:text-foreground inline-flex items-center gap-1 rounded-full border px-3 py-1 text-[11px] transition-colors disabled:opacity-50"
                    >
                      {loadingOlder ? <LoaderIcon className="size-3 animate-spin" /> : <ChevronUpIcon className="size-3" />}
                      {loadingOlder ? "正在加载…" : "加载更早消息"}
                    </button>
                  </div>
                )}
                <ThreadPrimitive.Empty>
                  <EmptyConversation
                    envLabel={env?.label ?? envName}
                    offline={offline}
                    cwd={meta?.cwd ?? env?.cwd ?? null}
                  />
                </ThreadPrimitive.Empty>
                <ThreadPrimitive.Messages components={MESSAGE_COMPONENTS} />
              </div>

              <ThreadPrimitive.ViewportFooter className="sticky bottom-0 mt-auto">
                <div className="relative mx-auto w-full max-w-3xl px-4 pb-3">
                  <div className="from-background via-background/95 pointer-events-none absolute inset-x-0 -top-6 h-6 bg-gradient-to-t to-transparent" />
                  <ScrollToBottomButton />
                  <Composer
                    conversationId={conversationId}
                    envName={envName}
                    offline={offline}
                  />
                </div>
              </ThreadPrimitive.ViewportFooter>
            </ThreadPrimitive.Viewport>
          </ThreadPrimitive.Root>
        </div>
      </div>
    </AssistantRuntimeProvider>
  );
}

// ── 运行状态条 ──────────────────────────────────────────────────────────────

/**
 * 把 RunView 里那些「agent 正在经历什么」如实画出来。
 * 重试、压缩、失败 —— 这些不显示的话，用户只会看到一个转不完的圈。
 */
/** pi-durable 把用户中止记为 reason "aborted" */
function isAbort(reason: string | undefined | null): boolean {
  return /^(aborted|cancel)/i.test((reason ?? "").trim());
}

function RunStatusBar({ run }: { run: RunView | undefined }) {
  const now = useNow();
  if (!run) return null;

  const notices: { tone: "brand" | "warn" | "bad"; icon: React.ReactNode; text: React.ReactNode }[] = [];

  // 用户自己按 Esc 中止不是失败：不在状态条上报错，消息末尾有一句安静的说明
  if (run.failure && !isAbort(run.failure.reason)) {
    notices.push({
      tone: "bad",
      icon: <CircleSlashIcon className="size-3" />,
      text: (
        <>
          运行失败：{run.failure.reason}
          {run.failure.detail ? ` —— ${run.failure.detail}` : ""}
        </>
      ),
    });
  }

  if (run.compactionFailure) {
    notices.push({
      tone: "bad",
      icon: <TriangleAlertIcon className="size-3" />,
      text: <>上下文压缩失败（{run.compactionFailure.trigger}）：{run.compactionFailure.error}</>,
    });
  }

  for (const c of run.compactions) {
    notices.push({
      tone: "warn",
      icon: <LoaderIcon className="size-3 animate-spin [animation-duration:900ms]" />,
      text: (
        <>
          正在压缩上下文（{c.trigger}，第 {c.attempt} 次尝试）
          {c.blocking ? " · 阻塞中" : ""}
          {c.retryAt && c.retryAt > now ? ` · ${fmtDuration(c.retryAt - now)} 后重试` : ""}
          {c.retryError ? ` · 上次失败：${c.retryError}` : ""}
        </>
      ),
    });
  }

  const gen = run.generation;
  if (gen && gen.retryError) {
    notices.push({
      tone: "warn",
      icon: <RefreshCwIcon className="size-3" />,
      text: (
        <>
          模型请求第 {gen.attempt} 次重试：{gen.retryError}
          {gen.retryAt && gen.retryAt > now ? ` · ${fmtDuration(gen.retryAt - now)} 后重试` : ""}
        </>
      ),
    });
  }

  if (run.running && run.tools.length > 0) {
    const active = run.tools.filter((t) => t.status === "running").length;
    notices.push({
      tone: "brand",
      icon: <LoaderIcon className="size-3 animate-spin [animation-duration:900ms]" />,
      text: (
        <>
          {active > 0 ? `正在执行 ${active} 个工具` : `${run.tools.length} 个工具槽位`}
          {run.nestedTools.length > 0 ? ` · 嵌套 ${run.nestedTools.length}` : ""}
          {run.turns !== undefined ? ` · 第 ${run.turns} 轮` : ""}
        </>
      ),
    });
  } else if (run.running && notices.length === 0) {
    notices.push({
      tone: "brand",
      icon: <LoaderIcon className="size-3 animate-spin [animation-duration:900ms]" />,
      text: <>正在生成{run.turns !== undefined ? ` · 第 ${run.turns} 轮` : ""}</>,
    });
  }

  if (notices.length === 0) return null;

  return (
    <div className="border-line flex shrink-0 flex-col border-b">
      {notices.map((n, i) => (
        <div
          key={i}
          className={cn(
            "flex items-center gap-2 px-3 py-1 text-[11px]",
            n.tone === "bad" && "text-bad bg-bad/8",
            n.tone === "warn" && "text-warn bg-warn/8",
            n.tone === "brand" && "text-brand bg-brand/8",
          )}
        >
          <span className="shrink-0">{n.icon}</span>
          <span className="min-w-0 flex-1 truncate">{n.text}</span>
        </div>
      ))}
    </div>
  );
}

// ── 空会话 ──────────────────────────────────────────────────────────────────

const SUGGESTIONS = [
  "报告这个环境的 Python / Node 版本和关键依赖",
  "看一下当前目录的 git 状态，有哪些未提交的改动",
  "概述这个仓库的结构和主要模块",
];

function EmptyConversation({
  envLabel,
  offline,
  cwd,
}: {
  envLabel: string;
  offline: boolean;
  cwd: string | null;
}) {
  return (
    <Placeholder
      className="pt-16"
      tone={offline ? "bad" : "muted"}
      icon={<TerminalIcon className="size-5" />}
      title={offline ? `${envLabel} 当前离线` : `${envLabel} 上的新会话`}
      detail={
        offline ? (
          "环境探测失败，发消息会排队但不会有回应。先在左侧环境栏看看错误原因。"
        ) : (
          <>
            这个会话的 agent 跑在 <span className="text-foreground/80">{envLabel}</span>
            {cwd ? (
              <>
                {" "}
                的 <code className="pg-num bg-surface-3 rounded px-1 py-px text-[10.5px]">{cwd}</code>
              </>
            ) : null}
            。它的工具调用全部在远端执行。
          </>
        )
      }
      action={
        offline ? undefined : (
          <div className="flex w-full max-w-md flex-col gap-1.5">
            {SUGGESTIONS.map((s) => (
              <ThreadPrimitive.Suggestion
                key={s}
                prompt={s}
                send={false}
                className={cn(
                  "border-line bg-surface-2/50 hover:border-brand/40 hover:bg-surface-2",
                  "text-muted-foreground hover:text-foreground w-full rounded-md border px-3 py-2",
                  "text-left text-[11.5px] transition-all duration-150",
                )}
              >
                {s}
              </ThreadPrimitive.Suggestion>
            ))}
          </div>
        )
      }
    />
  );
}
