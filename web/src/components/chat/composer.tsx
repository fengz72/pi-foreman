import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderIcon, SquareIcon } from "lucide-react";
import {
  ComposerPrimitive, ThreadPrimitive, unstable_useMentionAdapter, useAui, useAuiState,
  type TriggerItem, type Unstable_Mention,
} from "@assistant-ui/react";
import { api } from "@/api/client";
import { cn } from "@/lib/utils";
import { useApp } from "@/state/app-store";
import { useConversation } from "@/state/conv-store";
import { isSlashText, useSlashCommands } from "@/chat/slash-commands";
import { expandMentions, mentionableSessions } from "@/chat/mentions";
import { Button } from "@/components/ui/button";
import { ModelSwitcher } from "./model-switcher";
import { ContextMeter } from "./context-meter";

export function Composer({
  conversationId,
  envName,
  offline,
}: {
  conversationId: number;
  envName: string;
  offline: boolean;
}) {
  const { notify, conversations } = useApp();
  const conv = useConversation(conversationId).data;
  const aui = useAui();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const slash = useSlashCommands(conversationId, envName, {
    refocus: () => inputRef.current?.focus(),
  });

  // @ 候选：只能 @ 用 /name 命名过、未归档、不在当前环境的会话
  const sessions = useMemo(() => mentionableSessions(conversations, conversationId), [conversations, conversationId]);
  const sessionById = useMemo(() => new Map(sessions.map((s) => [String(s.conversationId), s])), [sessions]);
  const mentionItems = useMemo<Unstable_Mention[]>(
    () => sessions.map((s) => ({ id: String(s.conversationId), type: "session", label: `@${s.title}`, description: `${s.env} · #${s.conversationId}` })),
    [sessions],
  );
  const mentionFormatter = useMemo(() => ({
    // 选中后插入 `@title`（重名时 `@env/title`）；后面的空格由 TriggerPopover 自动补
    serialize(item: { id: string; label: string }) {
      const s = sessionById.get(item.id);
      if (!s) return `@${item.label}`;
      const dup = sessions.some((o) => o.title === s.title && o.conversationId !== s.conversationId);
      return `@${dup ? `${s.env}/${s.title}` : s.title}`;
    },
    parse(text: string) {
      return [{ kind: "text" as const, text }];
    },
  }), [sessionById, sessions]);
  const mention = unstable_useMentionAdapter({ items: mentionItems, includeModelContextTools: false, formatter: mentionFormatter });

  const [aborting, setAborting] = useState(false);
  const [abortError, setAbortError] = useState<string | null>(null);
  const running = useAuiState((s) => s.thread.isRunning);
  const isEmpty = useAuiState((s) => s.composer.isEmpty);

  const runText = slash.runText;
  const handleSubmit = useCallback(() => {
    const text = aui.composer.getState().text;
    if (!text.trim()) return;
    if (isSlashText(text)) {
      aui.composer.setText("", { origin: "external" });
      void runText(text);
      return;
    }
    // @名字：发送前解析成宿主注释，让 agent 用 ask_peer 精确提问
    const expanded = expandMentions(text, mentionableSessions(conversations, conversationId), envName);
    if (!expanded.ok) {
      notify({ tone: "warn", title: "无法解析 @会话", detail: expanded.error });
      return;
    }
    if (expanded.targets.length > 0) {
      aui.composer.setText("", { origin: "external" });
      api.sendMessage(conversationId, expanded.text).catch((e) => {
        notify({ tone: "bad", title: "发送失败", detail: e instanceof Error ? e.message : String(e) });
      });
      return;
    }
    aui.composer.send();
  }, [aui, runText, conversations, conversationId, envName, notify]);

  const submitRef = useRef(handleSubmit);
  useEffect(() => { submitRef.current = handleSubmit; }, [handleSubmit]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.shiftKey) return;
      if (e.target !== inputRef.current) return;
      if (e.defaultPrevented) return;
      if (e.isComposing) return;
      e.preventDefault();
      submitRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const onAbort = useCallback(async () => {
    setAborting(true);
    setAbortError(null);
    try {
      await api.abort(conversationId);
    } catch (e) {
      setAbortError(e instanceof Error ? e.message : String(e));
    } finally {
      setAborting(false);
    }
  }, [conversationId]);

  return (
    <div className="flex flex-col gap-1.5">
      {abortError && (
        <p role="alert" className="text-bad bg-bad/8 border-bad/25 rounded border px-2 py-1 text-[11px]">
          中止失败：{abortError}
        </p>
      )}

      <ComposerPrimitive.TriggerPopoverRoot>
        <div className="relative">
          <ComposerPrimitive.TriggerPopover
            char="/"
            adapter={slash.adapter}
            aria-label="斜杠命令"
            className={cn(
              "border-line-strong bg-popover absolute bottom-full left-0 z-30 mb-1.5",
              "w-[min(100%,28rem)] overflow-hidden rounded-lg border",
              "shadow-[0_18px_48px_-18px_rgba(0,0,0,0.85)]",
              "data-open:animate-in data-open:fade-in-0 data-open:slide-in-from-bottom-1",
              "duration-150 motion-reduce:animate-none",
            )}
          >
            <ComposerPrimitive.TriggerPopover.Action
              onExecute={slash.action.onExecute}
              removeOnExecute
            />
            <TriggerItems
              emptyText="没有匹配的命令 · 输入 /help 看全部"
              footer="!命令 进上下文 · !!命令 仅输出"
            />
          </ComposerPrimitive.TriggerPopover>

          {/* @ 候选弹层：选中即插入 @名字，发送时由 expandMentions 解析 */}
          <ComposerPrimitive.TriggerPopover
            char="@"
            adapter={mention.adapter}
            aria-label="提及会话"
            className={cn(
              "border-line-strong bg-popover absolute bottom-full left-0 z-30 mb-1.5",
              "w-[min(100%,28rem)] overflow-hidden rounded-lg border",
              "shadow-[0_18px_48px_-18px_rgba(0,0,0,0.85)]",
              "data-open:animate-in data-open:fade-in-0 data-open:slide-in-from-bottom-1",
              "duration-150 motion-reduce:animate-none",
            )}
          >
            <ComposerPrimitive.TriggerPopover.Directive formatter={mention.directive.formatter} />
            <TriggerItems
              emptyText="没有可 @ 的会话 · 先在目标会话里 /name"
              footer="只能 @ 已 /name 命名、且不在当前环境的会话"
            />
          </ComposerPrimitive.TriggerPopover>

          <ComposerPrimitive.Root
            className={cn(
              "border-line bg-background focus-within:border-line-strong relative rounded-xl border",
              // 和用户气泡同一套：白底 + 发丝边 + whisper 阴影（深色模式只留顶部内描边）
              "shadow-[0_4px_6px_rgba(0,0,0,0.02)] dark:shadow-[0_1px_0_0_var(--pg-line)_inset]",
              "transition-[color,box-shadow] duration-150",
              offline && "opacity-70",
            )}
          >
            <ComposerPrimitive.Input
              ref={inputRef}
              rows={1}
              maxRows={8}
              autoFocus
              submitMode="none"
              disabled={offline}
              placeholder={
                offline
                  ? "环境离线，暂时无法发送"
                  : "发消息，/ 打开命令，@名字 问别的会话，!命令 直跑（!! 仅输出不进上下文）…（Enter 发送）"
              }
              className={cn(
                "text-foreground placeholder:text-muted-foreground/55 w-full resize-none bg-transparent",
                "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
                "px-3 pt-2.5 pb-1 text-[12.5px] leading-relaxed outline-none",
                "disabled:cursor-not-allowed",
              )}
            />

            <div className="flex items-center gap-1.5 px-2 pb-2">
              <ModelSwitcher conversationId={conversationId} entries={conv?.entries} agentModel={conv?.agent?.model} ghost />
              <span className="bg-line mx-0.5 h-3 w-px shrink-0" aria-hidden />
              <ContextMeter conversationId={conversationId} />

              <span className="flex-1" />

              {running ? (
                <Button
                  type="button"
                  variant="destructive"
                  size="xs"
                  onClick={onAbort}
                  disabled={aborting}
                  className="gap-1.5"
                >
                  {aborting ? (
                    <LoaderIcon className="size-3 animate-spin" />
                  ) : (
                    <SquareIcon className="size-2.5 fill-current" />
                  )}
                  {aborting ? "中止中" : "中止"}
                </Button>
              ) : (
                <Button
                  type="button"
                  size="xs"
                  onClick={handleSubmit}
                  disabled={offline || isEmpty}
                  className="bg-brand text-primary-foreground hover:bg-brand/85 gap-1.5"
                >
                  发送
                </Button>
              )}
            </div>
          </ComposerPrimitive.Root>
        </div>
      </ComposerPrimitive.TriggerPopoverRoot>
    </div>
  );
}

/** "/" 与 "@" 两个 TriggerPopover 共用的候选列表 */
function TriggerItems({ emptyText, footer }: { emptyText: string; footer: string }) {
  return (
    <ComposerPrimitive.TriggerPopoverItems>
      {(items: readonly TriggerItem[]) => (
        <>
          <div className="pg-scroll-y max-h-64 overflow-y-auto p-1">
            {items.length === 0 ? (
              <p className="text-muted-foreground px-2 py-3 text-center text-[11px]">{emptyText}</p>
            ) : (
              items.map((item, i) => (
                <ComposerPrimitive.TriggerPopoverItem
                  key={item.id}
                  item={item}
                  index={i}
                  className={cn(
                    "flex w-full cursor-pointer items-baseline gap-2 rounded-md px-2 py-1.5",
                    "text-left outline-none transition-colors",
                    "data-[highlighted]:bg-surface-3",
                  )}
                >
                  <span className="text-brand pg-num shrink-0 font-mono text-[11.5px] font-medium">
                    {item.label}
                  </span>
                  {item.description && (
                    <span className="text-muted-foreground min-w-0 flex-1 truncate text-[10.5px]">
                      {item.description}
                    </span>
                  )}
                </ComposerPrimitive.TriggerPopoverItem>
              ))
            )}
          </div>
          <div className="border-line bg-surface-2/60 text-muted-foreground/75 flex items-center gap-2 border-t px-2 py-1 text-[10px]">
            <span>↑↓ 选择</span>
            <span className="opacity-40">·</span>
            <span>Enter 执行</span>
            <span className="opacity-40">·</span>
            <span>Esc 关闭</span>
            <span className="flex-1" />
            <span>{footer}</span>
          </div>
        </>
      )}
    </ComposerPrimitive.TriggerPopoverItems>
  );
}

export function ScrollToBottomButton() {
  return (
    <ThreadPrimitive.ScrollToBottom
      className={cn(
        "border-line-strong bg-surface-2 text-muted-foreground hover:text-foreground",
        "absolute -top-11 left-1/2 z-10 flex size-7 -translate-x-1/2 items-center justify-center",
        "rounded-full border shadow-lg transition-all duration-150",
        "hover:border-brand/50",
        "disabled:pointer-events-none disabled:opacity-0",
      )}
      title="回到底部"
    >
      <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.6">
        <path d="M8 3v9M4 8.5l4 4 4-4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </ThreadPrimitive.ScrollToBottom>
  );
}
