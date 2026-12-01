/**
 * 工具调用卡片。
 *
 * 取代 CLI 生成的 tool-fallback.aui.tsx —— 那 1337 行里约 800 行是
 * 工具审批 / human-input 机制，我们的后端永远不会走那条路。
 * 这里只保留有用的部分：可折叠外壳 + 状态图标 + 时长，
 * 并把 result 从裸 <pre> 换成真正需要的东西：
 *   - 运行中：实时流式输出（自动跟随尾部）
 *   - 有 diff：统一的差异视图（绿/红行背景 + 行号）
 *   - 被 spill 窗口截断：如实说明丢了多少
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRightLeftIcon, CheckIcon, ChevronDownIcon, CopyIcon, FileDiffIcon,
  FilePlus2Icon, FileTextIcon, FolderTreeIcon, LoaderIcon, SearchIcon,
  TerminalIcon, TriangleAlertIcon, WorkflowIcon, WrenchIcon, XCircleIcon,
} from "lucide-react";
import { useScrollLock, type ToolCallMessagePartComponent } from "@assistant-ui/react";
import type { DiffView, ToolSlotStatus } from "@/api/types";
import { cn } from "@/lib/utils";
import { duration as fmtDuration, ellipsize, prettyJson } from "@/lib/format";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import {
  CollapsibleRoot as Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/assistant-ui/elements/collapsible-root";
import { ToolDiff } from "@/components/common/diff";
import { Markdown } from "@/components/common/markdown";

const ANIMATION_DURATION = 180;

/** convert.ts 塞进 part.artifact 的两种形状 */
interface LiveArtifact {
  live: true;
  status?: ToolSlotStatus;
  output?: string;
  droppedBytes?: number;
  droppedLines?: number;
  diff?: DiffView;
}
interface DoneArtifact {
  diff?: DiffView;
  durationMs?: number;
}

function readArtifact(artifact: unknown): { live?: LiveArtifact; done?: DoneArtifact } {
  if (!artifact || typeof artifact !== "object") return {};
  const a = artifact as Record<string, unknown>;
  if (a.live === true) return { live: a as unknown as LiveArtifact };
  return { done: a as unknown as DoneArtifact };
}

function isShellTool(name: string): boolean {
  const n = name.toLowerCase();
  return /(^|[^a-z])(bash|shell|exec|command|run)([^a-z]|$)/.test(n) || n.includes("terminal");
}

/** 工具名 → 图标。覆盖 pi 常见工具，其余落到扳手。 */
function toolIcon(name: string) {
  const n = name.toLowerCase();
  if (isShellTool(n)) return TerminalIcon;
  if (n.includes("ask") || n.includes("peer")) return ArrowRightLeftIcon;
  if (n.includes("edit") || n.includes("patch") || n.includes("replace")) return FileDiffIcon;
  if (n.includes("write") || n.includes("create")) return FilePlus2Icon;
  if (n.includes("read") || n.includes("cat") || n.includes("view")) return FileTextIcon;
  if (n.includes("grep") || n.includes("search") || n.includes("find")) return SearchIcon;
  if (n.includes("glob") || n.includes("list") || n.includes("ls") || n.includes("tree")) return FolderTreeIcon;
  if (n.includes("task") || n.includes("agent") || n.includes("spawn")) return WorkflowIcon;
  return WrenchIcon;
}

/** 参数里最值得放在标题行上的那一个字段 */
const SUMMARY_KEYS = [
  "command", "cmd", "path", "filePath", "file_path", "filename", "target",
  "pattern", "regex", "query", "url", "peerEnv", "toEnv", "question", "description", "name",
];

function summarizeArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  for (const key of SUMMARY_KEYS) {
    const v = args[key];
    if (typeof v === "string" && v.trim()) return ellipsize(v.trim(), 90);
  }
  // 退而求其次：第一个字符串值
  for (const v of Object.values(args)) {
    if (typeof v === "string" && v.trim()) return ellipsize(v.trim(), 90);
  }
  const keys = Object.keys(args);
  return keys.length > 0 ? ellipsize(keys.join(", "), 60) : "";
}

/** 只保留尾部 maxLines 行，返回 [文本, 被裁掉的行数] */
function tailLines(text: string, maxLines: number): [string, number] {
  if (!text) return ["", 0];
  const lines = text.split("\n");
  if (lines.length <= maxLines) return [text, 0];
  return [lines.slice(-maxLines).join("\n"), lines.length - maxLines];
}

/** 运行中工具的计时器：从「组件第一次看到它在跑」开始计 */
function useLiveElapsed(active: boolean): number | null {
  const startRef = useRef<number | null>(null);
  const [elapsed, setElapsed] = useState<number | null>(null);

  useEffect(() => {
    if (!active) {
      startRef.current = null;
      setElapsed(null);
      return;
    }
    if (startRef.current === null) startRef.current = Date.now();
    setElapsed(Date.now() - startRef.current);
    const id = setInterval(() => {
      if (startRef.current !== null) setElapsed(Date.now() - startRef.current);
    }, 500);
    return () => clearInterval(id);
  }, [active]);

  return elapsed;
}

/** 实时输出容器：跟随尾部，但用户往上滚了就停手 */
function usePinnedScroll(deps: unknown) {
  const ref = useRef<HTMLPreElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onScroll = () => {
      pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [deps]);

  return ref;
}

const MAX_OUTPUT_LINES = 400;

export const ToolCallCard: ToolCallMessagePartComponent = ({
  toolName, args, argsText, result, isError, isPreliminary, artifact,
}) => {
  const { live, done } = useMemo(() => readArtifact(artifact), [artifact]);
  const [open, setOpen] = useState(false);
  const [showAllOutput, setShowAllOutput] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const lockScroll = useScrollLock(rootRef, ANIMATION_DURATION);

  const running = live !== undefined;
  const liveElapsed = useLiveElapsed(running);
  const durationMs = done?.durationMs;

  const Icon = toolIcon(toolName);
  const summary = useMemo(() => summarizeArgs(args), [args]);

  const handleOpenChange = useCallback(
    (next: boolean) => {
      lockScroll();
      setOpen(next);
    },
    [lockScroll],
  );

  // 有 diff、正在跑的命令或工具报错时自动展开一次，像 pi 原生那样在聊天里直出过程与结果。
  const isShell = isShellTool(toolName);
  const autoOpened = useRef(false);
  useEffect(() => {
    if (autoOpened.current) return;
    if (done?.diff || live?.diff || (running && isShell) || isError) {
      autoOpened.current = true;
      setOpen(true);
    }
  }, [done?.diff, live?.diff, running, isShell, isError]);

  const rawOutput = live?.output ?? "";
  const [output, hiddenLines] = useMemo(
    () => (showAllOutput ? [rawOutput, 0] as [string, number] : tailLines(rawOutput, MAX_OUTPUT_LINES)),
    [rawOutput, showAllOutput],
  );
  const outputRef = usePinnedScroll(output);

  const resultText = typeof result === "string" ? result : "";
  const [resultBody, resultHidden] = useMemo(
    () => tailLines(resultText, MAX_OUTPUT_LINES),
    [resultText],
  );
  const [inlinePreview, inlineOmitted] = useMemo(
    () => (!open && !running && isShell && resultText.trim() ? tailLines(resultText, 6) : ["", 0] as [string, number]),
    [open, running, isShell, resultText],
  );
  const [resultExpanded, setResultExpanded] = useState(false);

  const droppedBytes = live?.droppedBytes ?? 0;
  const droppedLines = live?.droppedLines ?? 0;
  const diff = done?.diff ?? live?.diff;

  // 参数解析失败（convert.ts 会把 argsError 写进 argsText）
  const argsBroken = useMemo(() => {
    if (!argsText) return false;
    try {
      JSON.parse(argsText);
      return false;
    } catch {
      return Object.keys(args ?? {}).length === 0;
    }
  }, [argsText, args]);

  const accent = isError
    ? "before:bg-bad"
    : running
      ? "before:bg-brand"
      : diff
        ? "before:bg-diff-add"
        : "before:bg-line-strong";

  return (
    <Collapsible
      ref={rootRef}
      open={open}
      onOpenChange={handleOpenChange}
      style={{ "--animation-duration": `${ANIMATION_DURATION}ms` } as React.CSSProperties}
      className={cn(
        "border-line bg-surface/60 group/tool relative my-1.5 w-full overflow-hidden rounded-md border",
        "before:absolute before:inset-y-0 before:left-0 before:w-0.5 before:content-['']",
        accent,
        isError && "border-bad/30 bg-bad/[0.04]",
        running && "border-brand/30",
      )}
    >
      <CollapsibleTrigger
        className={cn(
          "hover:bg-surface-2/70 flex w-full items-center gap-2 py-1.5 pr-2 pl-2.5 text-left",
          "transition-colors duration-150",
        )}
      >
        <span className="relative flex size-3.5 shrink-0 items-center justify-center">
          {running ? (
            <LoaderIcon className="text-brand size-3.5 animate-spin [animation-duration:900ms]" />
          ) : isError ? (
            <XCircleIcon className="text-bad size-3.5" />
          ) : (
            <CheckIcon className="text-ok size-3.5" />
          )}
        </span>

        <Icon className="text-muted-foreground size-3.5 shrink-0" />

        <span className="text-foreground/90 shrink-0 font-mono text-[11.5px] font-medium">
          {toolName}
        </span>

        {summary && (
          <span className="text-muted-foreground min-w-0 flex-1 truncate font-mono text-[11px]" title={summary}>
            {summary}
          </span>
        )}
        {!summary && <span className="flex-1" />}

        {(droppedBytes > 0 || droppedLines > 0) && (
          <span
            className="text-warn flex shrink-0 items-center gap-0.5 text-[10px]"
            title="服务端 spill 窗口只保留输出尾部，前面的内容已丢弃"
          >
            <TriangleAlertIcon className="size-3" />
            已截断
          </span>
        )}

        {diff && diff.lineCount > 0 && (
          <span
            className="text-diff-add pg-num shrink-0 text-[10px]"
            title={`差异 ${diff.lineCount} 行`}
          >
            {diff.lineCount} 行
          </span>
        )}

        <span className="text-muted-foreground pg-num shrink-0 text-[10.5px] tabular-nums">
          {running
            ? liveElapsed !== null
              ? `已运行 ${fmtDuration(liveElapsed)}`
              : "运行中"
            : durationMs !== undefined
              ? fmtDuration(durationMs)
              : isPreliminary
                ? "未完成"
                : ""}
        </span>

        <ChevronDownIcon
          className={cn(
            "text-muted-foreground size-3.5 shrink-0 transition-transform ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:transition-none",
            "group-data-open/tool:rotate-0 -rotate-90",
          )}
        />
      </CollapsibleTrigger>

      {inlinePreview && (
        <button
          type="button"
          onClick={() => handleOpenChange(true)}
          className="border-line/70 bg-background/55 hover:bg-background/85 block w-full border-t px-2.5 py-1.5 text-left transition-colors"
          title="点击展开完整命令输出与参数"
        >
          {inlineOmitted > 0 && (
            <span className="text-muted-foreground/70 mb-0.5 block text-[10px]">
              …已省略前 {inlineOmitted.toLocaleString("zh-CN")} 行（点击展开全部）
            </span>
          )}
          <pre className="text-foreground/80 overflow-x-auto font-mono text-[11px] leading-[1.5] whitespace-pre-wrap">
            {inlinePreview}
          </pre>
        </button>
      )}

      <CollapsibleContent
        className={cn(
          "overflow-hidden outline-none",
          "ease-[cubic-bezier(0.32,0.72,0,1)] motion-reduce:animate-none",
          "data-closed:animate-collapsible-up data-open:animate-collapsible-down",
          "data-closed:fill-mode-forwards data-closed:pointer-events-none",
          "[--tw-duration:var(--animation-duration)]",
        )}
      >
        <div className="border-line flex flex-col gap-2 border-t p-2.5">
          {/* 参数 */}
          <ArgsBlock args={args} argsText={argsText} broken={argsBroken} />

          {/* 运行中的实时输出 */}
          {running && (
            <section className="flex flex-col gap-1">
              <SectionLabel
                tone="brand"
                text={`实时输出${live?.status ? ` · ${live.status}` : ""}`}
                right={
                  output ? (
                    <CopyButton text={rawOutput} label="复制当前输出" />
                  ) : undefined
                }
              />
              {output ? (
                <>
                  <pre
                    ref={outputRef}
                    className="bg-background/70 border-brand/20 pg-scroll-y text-foreground/85 max-h-56 overflow-x-auto rounded border p-2 font-mono text-[11px] leading-[1.6] whitespace-pre-wrap"
                  >
                    {output}
                  </pre>
                  {hiddenLines > 0 && (
                    <TruncationNote
                      hidden={hiddenLines}
                      onExpand={() => setShowAllOutput(true)}
                      expanded={showAllOutput}
                    />
                  )}
                </>
              ) : (
                <p className="text-muted-foreground bg-background/40 border-line rounded border border-dashed px-2 py-1.5 text-[11px]">
                  还没有输出。上游对运行不足 100ms 的命令不推中间态 ——
                  命令结束后完整输出会落到会话记录里。
                </p>
              )}
            </section>
          )}

          {/* 截断说明 */}
          {(droppedBytes > 0 || droppedLines > 0) && (
            <p className="text-warn bg-warn/8 border-warn/25 rounded border px-2 py-1.5 text-[11px] leading-snug">
              服务端 spill 窗口只保留输出尾部，已丢弃
              {droppedLines > 0 ? ` ${droppedLines.toLocaleString("zh-CN")} 行` : ""}
              {droppedLines > 0 && droppedBytes > 0 ? " / " : ""}
              {droppedBytes > 0 ? ` ${(droppedBytes / 1024).toFixed(1)} KB` : ""}
              。这里看到的不是全部输出。
            </p>
          )}

          {/* diff */}
          {diff && <ToolDiff diff={diff} />}

          {/* 完成后的结果 */}
          {!running && resultText && (
            <section className="flex flex-col gap-1">
              <SectionLabel
                tone={isError ? "bad" : "muted"}
                text={isError ? "工具报错" : "返回给模型的结果"}
                right={<CopyButton text={resultText} label="复制结果" />}
              />
              {isError ? (
                <pre className="bg-bad/[0.06] border-bad/25 text-bad pg-scroll-y max-h-56 overflow-x-auto rounded border p-2 font-mono text-[11px] leading-[1.6] whitespace-pre-wrap">
                  {resultText}
                </pre>
              ) : looksLikeProse(resultText) ? (
                <div className="bg-background/50 border-line max-h-72 overflow-y-auto rounded border p-2">
                  <Markdown text={resultText} dense />
                </div>
              ) : (
                <pre className="bg-background/70 border-line pg-scroll-y text-foreground/85 max-h-56 overflow-x-auto rounded border p-2 font-mono text-[11px] leading-[1.6] whitespace-pre-wrap">
                  {resultExpanded ? resultText : resultBody}
                </pre>
              )}
              {!isError && !looksLikeProse(resultText) && resultHidden > 0 && (
                <TruncationNote
                  hidden={resultHidden}
                  expanded={resultExpanded}
                  onExpand={() => setResultExpanded(true)}
                />
              )}
            </section>
          )}

          {/* 既没结果也没 live slot：任务被中断过 */}
          {!running && !resultText && isPreliminary && (
            <p className="text-muted-foreground bg-background/40 border-line rounded border border-dashed px-2 py-1.5 text-[11px]">
              这个调用没有留下结果 —— 通常是任务被中断或会话被重置。
            </p>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
};

// ── 子部件 ──────────────────────────────────────────────────────────────────

function SectionLabel({
  text,
  tone = "muted",
  right,
}: {
  text: string;
  tone?: "muted" | "brand" | "bad";
  right?: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-2">
      <span
        className={cn(
          "text-[10px] font-semibold tracking-[0.12em] uppercase",
          tone === "brand" && "text-brand",
          tone === "bad" && "text-bad",
          tone === "muted" && "text-muted-foreground",
        )}
      >
        {text}
      </span>
      <span className="bg-line h-px flex-1" />
      {right}
    </div>
  );
}

function ArgsBlock({
  args,
  argsText,
  broken,
}: {
  args: Record<string, unknown> | undefined;
  argsText: string | undefined;
  broken: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const pretty = useMemo(() => prettyJson(args ?? {}), [args]);
  const lineCount = pretty.split("\n").length;
  const body = expanded || lineCount <= 6 ? pretty : pretty.split("\n").slice(0, 6).join("\n");

  if (broken && argsText) {
    return (
      <section className="flex flex-col gap-1">
        <SectionLabel text="参数" tone="bad" />
        <p className="text-bad bg-bad/8 border-bad/25 rounded border px-2 py-1.5 font-mono text-[11px] leading-snug break-words">
          {argsText}
        </p>
      </section>
    );
  }

  if (!args || Object.keys(args).length === 0) return null;

  return (
    <section className="flex flex-col gap-1">
      <SectionLabel text="参数" right={<CopyButton text={pretty} label="复制参数" />} />
      <pre className="bg-background/70 border-line pg-scroll-y text-foreground/80 max-h-56 overflow-x-auto rounded border p-2 font-mono text-[11px] leading-[1.6] whitespace-pre-wrap">
        {body}
      </pre>
      {lineCount > 6 && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="text-brand hover:text-brand/80 w-fit text-[10.5px] transition-colors"
        >
          {expanded ? "收起" : `展开全部 ${lineCount} 行`}
        </button>
      )}
    </section>
  );
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  return (
    <button
      type="button"
      onClick={() => copyToClipboard(text)}
      title={label}
      aria-label={label}
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded transition-colors",
        isCopied ? "text-ok" : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
      )}
    >
      {isCopied ? <CheckIcon className="size-3" /> : <CopyIcon className="size-3" />}
    </button>
  );
}

function TruncationNote({
  hidden,
  expanded,
  onExpand,
}: {
  hidden: number;
  expanded: boolean;
  onExpand: () => void;
}) {
  return (
    <p className="text-muted-foreground text-[10.5px]">
      {expanded ? (
        <>已显示全部内容</>
      ) : (
        <>
          为保持流畅，这里只显示尾部内容，前面还有{" "}
          <span className="pg-num text-foreground/80">{hidden.toLocaleString("zh-CN")}</span> 行。
          <button
            type="button"
            onClick={onExpand}
            className="text-brand hover:text-brand/80 ml-1.5 transition-colors"
          >
            展开全部
          </button>
        </>
      )}
    </p>
  );
}

/**
 * 判断工具结果是不是「自然语言」而不是终端输出。
 * 命令输出通常有大量换行/缩进/路径，用等宽更合适；
 * 跨环境提问的答案是模型写的散文，用 Markdown 渲染。
 */
function looksLikeProse(text: string): boolean {
  if (text.length < 80) return false;
  const lines = text.split("\n");
  if (lines.length > 30) return false;
  const avg = text.length / lines.length;
  // 行很长（像段落）且不以典型的 shell 提示符/表格开头
  if (avg < 40) return false;
  if (/^[\s$#>]/.test(text)) return false;
  return /[。．.！？!?]$|[，,、]\s/.test(text) || /(^|\n)#{1,3}\s/.test(text);
}
