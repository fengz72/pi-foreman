/**
 * 会话消息渲染。
 *
 * 三种角色：
 *   user      —— 开发者输入，带左侧强调条，等宽字体（多半是命令/路径/代码）
 *   assistant —— 模型输出，Markdown + 推理折叠 + 工具卡片
 *   system    —— 🔴 不是聊天气泡！compaction / reset / system 是【模型上下文事件】，
 *                convert.ts 把它们变成 data-pi-context part，这里渲染成低调的分隔线。
 */
import { memo, useMemo, useState } from "react";
import {
  CheckIcon, ChevronDownIcon, CopyIcon, LayersIcon, LoaderIcon, MessagesSquareIcon,
  RotateCcwIcon, TerminalIcon, InfoIcon, XCircleIcon,
} from "lucide-react";
import {
  ActionBarPrimitive,
  MessagePrimitive,
  useAuiState,
  type DataMessagePartComponent,
  type ReasoningMessagePartComponent,
  type TextMessagePartComponent,
} from "@assistant-ui/react";
import type { ExecEntryData, IntercomEntryData } from "@/api/types";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { MarkdownText } from "@/components/assistant-ui/elements/markdown-text";
import {
  ReasoningContent, ReasoningRoot, ReasoningText, ReasoningTrigger,
} from "@/components/assistant-ui/elements/reasoning.aui";
import { ToolCallCard } from "./tool-call-card";
import { clockTime, duration as fmtDuration } from "@/lib/format";

// ── 推理（thinking）折叠 ────────────────────────────────────────────────────

const ReasoningPart: ReasoningMessagePartComponent = ({ status }) => {
  const streaming = status?.type === "running";
  return (
    <ReasoningRoot streaming={streaming} variant="ghost" className="mb-2">
      <ReasoningTrigger
        active={streaming}
        label={streaming ? "正在思考" : "思考过程"}
        className="text-muted-foreground/80 hover:text-muted-foreground text-[11.5px]"
      />
      <ReasoningContent aria-busy={streaming}>
        <ReasoningText className="text-muted-foreground max-h-56 text-[11.5px] italic">
          <MarkdownText />
        </ReasoningText>
      </ReasoningContent>
    </ReasoningRoot>
  );
};

// ── 上下文事件分隔线（data-pi-context）──────────────────────────────────────

interface PiContextData {
  kind: string;
  text: string;
  raw: unknown;
}

const contextMeta: Record<string, { label: string; icon: typeof LayersIcon; note: string }> = {
  compaction: {
    label: "上下文已压缩",
    icon: LayersIcon,
    note: "历史被摘要以腾出上下文窗口，早期细节可能已丢失",
  },
  reset: {
    label: "会话已重置",
    icon: RotateCcwIcon,
    note: "上下文被清空，此前的对话对模型不再可见",
  },
  system: { label: "系统消息", icon: InfoIcon, note: "" },
  other: { label: "上下文事件", icon: InfoIcon, note: "" },
};

const ContextDivider: DataMessagePartComponent<PiContextData> = ({ data }) => {
  const kind = data?.kind ?? "other";
  const meta = contextMeta[kind] ?? contextMeta.other;
  const Icon = meta.icon;
  const createdAt = useAuiState((s) => s.message.createdAt?.getTime() ?? 0);
  const text = data?.text ?? "";

  return (
    <div
      className="group/ctx my-2.5 flex items-center gap-2"
      role="note"
      title={meta.note || undefined}
    >
      <span className="bg-line h-px flex-1" />
      <span className="text-muted-foreground/70 group-hover/ctx:text-muted-foreground flex items-center gap-1.5 text-[10px] tracking-[0.08em] uppercase transition-colors">
        <Icon className="size-3" />
        {meta.label}
        <span className="pg-num normal-case opacity-60">{clockTime(createdAt)}</span>
      </span>
      <span className="bg-line h-px flex-1" />
      {text && <span className="sr-only">{text}</span>}
    </div>
  );
};

const TAIL_EXEC_LINES = 12;

const ExecMessageCard: DataMessagePartComponent<ExecEntryData> = ({ data }) => {
  const [collapsed, setCollapsed] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const { isCopied, copyToClipboard } = useCopyToClipboard();

  if (!data) return null;
  const running = Boolean(data.running);
  const output = data.output ?? "";
  const lines = output ? output.split("\n") : [];
  const hiddenCount = !showAll && lines.length > TAIL_EXEC_LINES ? lines.length - TAIL_EXEC_LINES : 0;
  const shownOutput = hiddenCount > 0 ? lines.slice(-TAIL_EXEC_LINES).join("\n") : output;
  const exitCode = data.exitCode;

  return (
    <div
      className={cn(
        "border-line bg-surface/65 relative my-2 overflow-hidden rounded-md border",
        "before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:content-['']",
        running
          ? "border-brand/35 before:bg-brand"
          : data.ok
            ? "before:bg-ok/70"
            : "border-bad/35 bg-bad/[0.04] before:bg-bad",
      )}
    >
      <div
        role="button"
        tabIndex={0}
        onClick={() => setCollapsed((v) => !v)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            setCollapsed((v) => !v);
          }
        }}
        className="hover:bg-surface-2/60 flex cursor-pointer items-center gap-2 py-1.5 pr-2 pl-2.5 text-left transition-colors select-none"
      >
        <span className="flex size-3.5 shrink-0 items-center justify-center">
          {running ? (
            <LoaderIcon className="text-brand size-3.5 animate-spin [animation-duration:900ms]" />
          ) : data.ok ? (
            <CheckIcon className="text-ok size-3.5" />
          ) : (
            <XCircleIcon className="text-bad size-3.5" />
          )}
        </span>

        <TerminalIcon className="text-muted-foreground size-3.5 shrink-0" />

        <span
          className="text-foreground min-w-0 flex-1 truncate font-mono text-[11.5px] font-medium"
          title={data.cwd ? `${data.cwd}$ ${data.command}` : `$ ${data.command}`}
        >
          $ {data.command}
        </span>

        <span
          className={cn(
            "shrink-0 rounded px-1.5 py-px text-[9.5px] font-medium",
            data.includeInContext
              ? "bg-brand/12 text-brand"
              : "bg-surface-2 text-muted-foreground",
          )}
          title={data.includeInContext ? "命令输出已写入模型上下文 (!)" : "仅本地展示，未进入模型上下文 (!!)"}
        >
          {data.includeInContext ? "! 上下文" : "!! 仅输出"}
        </span>

        {data.queued && (
          <span className="text-warn shrink-0 text-[10px]">待入上下文</span>
        )}

        {!running && exitCode !== undefined && exitCode !== null && exitCode !== 0 && (
          <span className="text-bad pg-num shrink-0 font-mono text-[10px]">
            exit {exitCode}
          </span>
        )}

        {data.durationMs !== undefined && (
          <span className="text-muted-foreground/75 pg-num shrink-0 text-[10px] tabular-nums">
            {fmtDuration(data.durationMs)}
          </span>
        )}

        {output && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              copyToClipboard(output);
            }}
            title="复制命令输出"
            aria-label="复制命令输出"
            className={cn(
              "flex size-5 shrink-0 items-center justify-center rounded transition-colors",
              isCopied ? "text-ok" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
            )}
          >
            {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
          </button>
        )}

        <ChevronDownIcon
          className={cn(
            "text-muted-foreground size-3.5 shrink-0 transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </div>

      {!collapsed && (
        <div className="border-line space-y-1.5 border-t px-2.5 py-2">
          {running ? (
            <p className="text-muted-foreground font-mono text-[11px]">正在远端执行…</p>
          ) : (
            <>
              {output ? (
                <pre className="bg-background/70 border-line pg-scroll-y text-foreground/85 max-h-72 overflow-x-auto rounded border p-2 font-mono text-[11px] leading-[1.55] whitespace-pre-wrap">
                  {shownOutput}
                </pre>
              ) : !data.error ? (
                <p className="text-muted-foreground/70 font-mono text-[11px]">(无输出)</p>
              ) : null}

              {hiddenCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAll(true)}
                  className="text-brand hover:text-brand/80 text-[10.5px] transition-colors"
                >
                  展开全部 {lines.length.toLocaleString("zh-CN")} 行（已省略前 {hiddenCount.toLocaleString("zh-CN")} 行）
                </button>
              )}

              {showAll && lines.length > TAIL_EXEC_LINES && (
                <button
                  type="button"
                  onClick={() => setShowAll(false)}
                  className="text-muted-foreground hover:text-foreground text-[10.5px] transition-colors"
                >
                  收起至尾部 {TAIL_EXEC_LINES} 行
                </button>
              )}

              {data.error && (
                <p className="text-bad bg-bad/8 border-bad/25 rounded border px-2 py-1 font-mono text-[11px] break-words">
                  {data.error}
                </p>
              )}

              {data.truncated && (
                <p className="text-muted-foreground text-[10px]">
                  输出较长，仅保留尾部{data.spillPath ? `（完整日志：${data.spillPath}）` : ""}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
};

const INTERCOM_BADGE: Record<string, { label: string; cls: string }> = {
  ask: { label: "提问 ask", cls: "bg-peer/15 text-peer" },
  followUp: { label: "派发 send", cls: "bg-brand/15 text-brand" },
  steer: { label: "纠偏 steer", cls: "bg-warn/15 text-warn" },
  silent: { label: "静默笔记 silent", cls: "bg-surface-2 text-muted-foreground" },
};

const IntercomMessageCard: DataMessagePartComponent<IntercomEntryData> = ({ data }) => {
  const { openConversation } = useApp();
  if (!data) return null;
  const badge = INTERCOM_BADGE[data.mode] ?? INTERCOM_BADGE.followUp;
  const fromId = data.fromConversationId;
  const fromEnv = data.fromEnv ?? "peer";
  const fromTitle = data.fromTitle && data.fromTitle !== fromEnv ? data.fromTitle : (fromId !== undefined ? `#${fromId}` : fromEnv);
  const canJump = fromId !== undefined && Number.isFinite(fromId);

  return (
    <div className="border-peer/30 bg-peer/[0.04] before:bg-peer/70 relative my-2.5 overflow-hidden rounded-md border py-2 pr-3 pl-3 before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:content-['']">
      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
        <MessagesSquareIcon className="text-peer size-3.5 shrink-0" />
        <span className={cn("rounded px-1.5 py-px text-[10px] font-medium", badge.cls)}>
          {badge.label}
        </span>
        <span className="text-muted-foreground">来自</span>
        {canJump ? (
          <button
            type="button"
            onClick={() => openConversation({ conversationId: fromId, env: fromEnv, title: data.fromTitle })}
            className="text-foreground/90 hover:text-peer font-medium underline decoration-dotted underline-offset-2"
            title={`跳转到会话 #${fromId} (${fromEnv})`}
          >
            {fromEnv} · {fromTitle} (#{fromId})
          </button>
        ) : (
          <span className="text-foreground/90 font-medium">{fromEnv} · {fromTitle}</span>
        )}
        {data.sentAt !== undefined && (
          <span className="text-muted-foreground/70 pg-num ml-auto text-[10px]">
            {clockTime(data.sentAt)}
          </span>
        )}
      </div>
      {data.body && (
        <div className="text-foreground/90 mt-1.5 text-[12.5px] leading-relaxed whitespace-pre-wrap break-words">
          {data.body}
        </div>
      )}
    </div>
  );
};

// ── 消息部件表 ──────────────────────────────────────────────────────────────

/**
 * 用户输入的正文。
 * 🔴 必须定义在模块作用域：MessagePrimitive.Parts 的 memo 比较器按引用比对
 *    components.Text，内联箭头函数会让每次渲染都失效。
 */
const UserText: TextMessagePartComponent = ({ text, status }) => (
  <p className="text-foreground/95 text-[13.5px] leading-[1.6] whitespace-pre-wrap break-words">
    {text}
    {status?.type === "running" && (
      <span className="text-muted-foreground/60 ml-1 animate-pulse">·</span>
    )}
  </p>
);

const USER_PARTS = { Text: UserText } as const;

const SYSTEM_PARTS = {
  data: { by_name: { "pi-context": ContextDivider, "pi-exec": ExecMessageCard, "pi-intercom": IntercomMessageCard } },
} as const;

const PART_COMPONENTS = {
  Text: MarkdownText,
  Reasoning: ReasoningPart,
  tools: { Fallback: ToolCallCard },
  data: { by_name: { "pi-context": ContextDivider, "pi-exec": ExecMessageCard, "pi-intercom": IntercomMessageCard } },
} as const;

// ── 用户消息：靠右的气泡（Codex 风格）；助手回复仍是顶格的文档流 ─────────────

export const UserMessage = memo(function UserMessage() {
  const createdAt = useAuiState((s) => s.message.createdAt?.getTime() ?? 0);
  // message id = `e<entryId>`，问答轴靠它定位并滚到这里
  const messageId = useAuiState((s) => s.message.id);

  return (
    <div className="my-3 flex justify-end">
    <MessagePrimitive.Root
      id={messageId}
      title={createdAt ? clockTime(createdAt) : undefined}
      className={cn(
        "group/user border-line bg-background relative my-0 max-w-[78%] scroll-mt-2 rounded-xl rounded-br-md border px-3.5 py-2",
        "shadow-[0_4px_6px_rgba(0,0,0,0.02)] dark:shadow-none",
        "animate-rise motion-reduce:animate-none",
      )}
    >
      <MessagePrimitive.Parts components={USER_PARTS} />
    </MessagePrimitive.Root>
    </div>
  );
});

// ── 助手消息（极简文档流：顶格展开正文，元信息与动作收入底部 hover 栏）────────

export const AssistantMessage = memo(function AssistantMessage() {
  // 🔴 选择器只取原始值。取整个 custom 对象的话每次快照都是新引用，
  //    useSyncExternalStore 会认为状态一直在变。
  const createdAt = useAuiState((s) => s.message.createdAt?.getTime() ?? 0);
  const model = useAuiState((s) => {
    const v = s.message.metadata.custom?.model;
    return typeof v === "string" ? v : undefined;
  });
  const statusType = useAuiState((s) => s.message.status?.type ?? "complete");
  const running = statusType === "running";
  const incomplete = statusType === "incomplete";
  const error = useAuiState((s) =>
    s.message.status?.type === "incomplete" ? s.message.status.error : null,
  );

  return (
    <MessagePrimitive.Root
      className={cn(
        "group/msg relative my-2.5",
        "animate-rise motion-reduce:animate-none",
      )}
    >
      {running && (
        <div className="text-brand/85 mb-1 flex items-center gap-1.5 text-[11px]">
          <span className="bg-brand size-1.5 animate-pulse rounded-full" />
          <span>生成中…</span>
        </div>
      )}

      <div>
        <MessagePrimitive.Parts components={PART_COMPONENTS} />
      </div>

      {error != null && isAbortError(error) && <MessageStopped />}
      {error != null && !isAbortError(error) && <MessageError error={error} />}
      {incomplete && error == null && (
        <p className="text-muted-foreground/70 mt-1 text-[11px] italic">
          这一轮没有正常结束（可能被中止，或触发了长度/内容过滤）
        </p>
      )}

      {!running && (
        <div className="text-muted-foreground/60 mt-1 flex items-center gap-2 text-[10.5px] opacity-0 transition-opacity duration-150 group-hover/msg:opacity-100 focus-within:opacity-100">
          <MessageActions />
          {model && (
            <span className="pg-num truncate" title={model}>
              {model}
            </span>
          )}
          {createdAt > 0 && (
            <span className="pg-num">
              {clockTime(createdAt)}
            </span>
          )}
        </div>
      )}
    </MessagePrimitive.Root>
  );
});

function MessageActions() {
  return (
    <ActionBarPrimitive.Root
      hideWhenRunning
      className="flex items-center gap-0.5"
    >
      <ActionBarPrimitive.Copy
        className={cn(
          "flex size-5 items-center justify-center rounded transition-colors",
          "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
        )}
        title="复制消息"
      >
        {/* MessagePrimitive.If 用的是真实的 copied 状态，不是猜的字段 */}
        <MessagePrimitive.If copied>
          <CheckIcon className="text-ok size-3" />
        </MessagePrimitive.If>
        <MessagePrimitive.If copied={false}>
          <CopyIcon className="size-3" />
        </MessagePrimitive.If>
      </ActionBarPrimitive.Copy>
    </ActionBarPrimitive.Root>
  );
}

/** 用户主动中止（Esc）：不是错误，只用一行灰字说明，保留已生成的内容 */
function isAbortError(error: unknown): boolean {
  const text = typeof error === "string" ? error : error && typeof error === "object" && "message" in error ? String((error as { message: unknown }).message) : "";
  return /^(aborted|cancel|中断|中止)/i.test(text.trim());
}

function MessageStopped() {
  return <p className="text-muted-foreground/80 mt-1.5 text-[12px]">已停止生成。</p>;
}

function MessageError({ error }: { error: unknown }) {
  const text = useMemo(() => {
    if (typeof error === "string") return error;
    if (error && typeof error === "object") {
      const e = error as { message?: unknown; error?: unknown };
      if (typeof e.message === "string") return e.message;
      if (typeof e.error === "string") return e.error;
      try {
        return JSON.stringify(error);
      } catch {
        return String(error);
      }
    }
    return String(error ?? "未知错误");
  }, [error]);

  return (
    <p
      role="alert"
      className="text-bad bg-bad/8 border-bad/25 mt-1.5 rounded border px-2 py-1.5 text-[11.5px] leading-snug break-words"
    >
      {text}
    </p>
  );
}

// ── 系统消息：只渲染上下文分隔线，不画气泡 ──────────────────────────────────

export const SystemMessage = memo(function SystemMessage() {
  return (
    <MessagePrimitive.Root className="my-0">
      <MessagePrimitive.Parts components={SYSTEM_PARTS} />
    </MessagePrimitive.Root>
  );
});

export { ContextDivider, ReasoningPart };
