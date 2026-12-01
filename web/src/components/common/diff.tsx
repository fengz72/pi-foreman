/**
 * Diff / git 输出的渲染。
 *
 * 三种完全不同的输入，别混为一谈：
 *
 *  1. `DiffView.text` —— edit 工具产出的【展示用】格式，每行是
 *     `<+|-|空格><右对齐行号><空格><内容>`，省略行是 `<空格...> ...`。
 *     🔴 行号语义不统一：`+` 行是【新文件】行号，`-` 和上下文行是【旧文件】行号
 *        （见上游 generateDiffString）。单列行号，如实呈现，不假装是双列。
 *
 *  2. `DiffView.patch` —— 标准 unified diff，双列行号。
 *
 *  3. `git diff --stat` 的输出 —— 🔴 服务端传的是 --stat，不是完整补丁！
 *     形如 ` src/a.ts | 12 +++---`，所以这里渲染的是变更统计表 + 加减条，
 *     而不是逐行 diff。
 */
import { useMemo, useState } from "react";
import { cn } from "@/lib/utils";
import type { DiffView } from "@/api/types";

// ── 1. 展示用 diff（DiffView.text）──────────────────────────────────────────

type NumberedLine =
  | { kind: "add" | "del" | "ctx"; num: string; text: string }
  | { kind: "skip" };

function parseNumberedDiff(text: string): NumberedLine[] {
  if (!text) return [];
  return text.split("\n").map((raw) => {
    if (raw.length === 0) return { kind: "ctx", num: "", text: "" };
    const marker = raw[0];
    const rest = raw.slice(1);
    if (rest.trim() === "...") return { kind: "skip" as const };
    const m = /^(\s*\d+) ?(.*)$/.exec(rest);
    const kind = marker === "+" ? "add" : marker === "-" ? "del" : "ctx";
    return {
      kind,
      num: m ? m[1].trim() : "",
      text: m ? m[2] : rest,
    } as NumberedLine;
  });
}

const numberedRowStyle: Record<"add" | "del" | "ctx", string> = {
  add: "bg-diff-add/12 text-diff-add",
  del: "bg-diff-del/12 text-diff-del",
  ctx: "text-muted-foreground",
};

const numberedMarker: Record<"add" | "del" | "ctx", string> = {
  add: "+",
  del: "−",
  ctx: " ",
};

/** 展示用 diff 视图（单列行号） */
export function NumberedDiff({ text, className }: { text: string; className?: string }) {
  const lines = useMemo(() => parseNumberedDiff(text), [text]);
  if (lines.length === 0) {
    return <p className="text-muted-foreground px-3 py-2 text-[11px]">没有可显示的差异内容</p>;
  }

  return (
    <div className={cn("pg-scroll-y font-mono text-[11.5px] leading-[1.65]", className)}>
      <table className="w-full border-separate border-spacing-0">
        <tbody>
          {lines.map((line, i) =>
            line.kind === "skip" ? (
              <tr key={i}>
                <td colSpan={3} className="bg-surface-2 text-muted-foreground/70 px-2 py-0.5 text-center text-[10px] tracking-widest">
                  ··· 未改动的行已省略 ···
                </td>
              </tr>
            ) : (
              <tr key={i} className={cn("group/row", numberedRowStyle[line.kind])}>
                <td
                  className={cn(
                    "w-6 select-none px-1 text-right align-top opacity-60",
                    line.kind === "add" && "text-diff-add",
                    line.kind === "del" && "text-diff-del",
                  )}
                  title={
                    line.kind === "add"
                      ? "新文件行号"
                      : line.kind === "del"
                        ? "旧文件行号"
                        : "旧文件行号"
                  }
                >
                  {line.num}
                </td>
                <td className="w-4 select-none px-0.5 text-center align-top font-semibold opacity-70">
                  {numberedMarker[line.kind]}
                </td>
                <td className="whitespace-pre-wrap break-all pr-2 align-top">{line.text || "\u00a0"}</td>
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
}

// ── 2. 标准 unified diff（DiffView.patch / 任意补丁文本）─────────────────────

type PatchLine =
  | { kind: "hunk"; header: string; oldStart: number; newStart: number }
  | { kind: "add" | "del" | "ctx"; oldNum: string; newNum: string; text: string }
  | { kind: "meta"; text: string };

function parseUnifiedPatch(patch: string): PatchLine[] {
  if (!patch) return [];
  const out: PatchLine[] = [];
  let oldNum = 0;
  let newNum = 0;

  for (const raw of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw);
    if (hunk) {
      oldNum = Number(hunk[1]);
      newNum = Number(hunk[2]);
      out.push({ kind: "hunk", header: raw, oldStart: oldNum, newStart: newNum });
      continue;
    }
    if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff ") || raw.startsWith("index ")) {
      out.push({ kind: "meta", text: raw });
      continue;
    }
    if (raw.startsWith("+")) {
      out.push({ kind: "add", oldNum: "", newNum: String(newNum++), text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      out.push({ kind: "del", oldNum: String(oldNum++), newNum: "", text: raw.slice(1) });
    } else {
      out.push({ kind: "ctx", oldNum: String(oldNum++), newNum: String(newNum++), text: raw.replace(/^ /, "") });
    }
  }
  return out;
}

/** 标准 unified diff 视图（双列行号） */
export function UnifiedDiff({ patch, className }: { patch: string; className?: string }) {
  const lines = useMemo(() => parseUnifiedPatch(patch), [patch]);
  if (lines.length === 0) {
    return <p className="text-muted-foreground px-3 py-2 text-[11px]">补丁为空</p>;
  }

  return (
    <div className={cn("pg-scroll-y font-mono text-[11.5px] leading-[1.65]", className)}>
      <table className="w-full border-separate border-spacing-0">
        <tbody>
          {lines.map((line, i) => {
            if (line.kind === "meta") {
              return (
                <tr key={i}>
                  <td colSpan={3} className="text-muted-foreground/70 bg-surface-2 px-2 py-0.5 text-[10.5px] break-all">
                    {line.text}
                  </td>
                </tr>
              );
            }
            if (line.kind === "hunk") {
              return (
                <tr key={i}>
                  <td colSpan={3} className="bg-brand/10 text-brand border-y border-brand/20 px-2 py-0.5 text-[10.5px]">
                    {line.header}
                  </td>
                </tr>
              );
            }
            const tone =
              line.kind === "add"
                ? "bg-diff-add/12 text-diff-add"
                : line.kind === "del"
                  ? "bg-diff-del/12 text-diff-del"
                  : "text-muted-foreground";
            return (
              <tr key={i} className={tone}>
                <td className="w-8 select-none px-1 text-right align-top opacity-50">{line.oldNum}</td>
                <td className="w-8 select-none px-1 text-right align-top opacity-50">{line.newNum}</td>
                <td className="whitespace-pre-wrap break-all pr-2 align-top">
                  <span className="mr-1 inline-block w-2 select-none text-center opacity-70">
                    {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                  </span>
                  {line.text || "\u00a0"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ── 3. 工具 diff 卡片：展示视图 / 补丁 双模式 ───────────────────────────────

export function ToolDiff({ diff, className }: { diff: DiffView; className?: string }) {
  const [mode, setMode] = useState<"text" | "patch">("text");
  const hasPatch = diff.patch.trim().length > 0;
  const hasText = diff.text.trim().length > 0;
  const effective = mode === "patch" && hasPatch ? "patch" : hasText ? "text" : "patch";

  const stats = useMemo(() => countDiffStats(diff), [diff]);

  return (
    <div className={cn("border-line-strong bg-background/40 overflow-hidden rounded-md border", className)}>
      <div className="bg-surface-2 border-line flex items-center gap-2 border-b px-2 py-1">
        <span className="pg-num text-diff-add text-[10.5px] font-semibold">+{stats.add}</span>
        <span className="pg-num text-diff-del text-[10.5px] font-semibold">−{stats.del}</span>
        {diff.firstChangedLine !== undefined && (
          <span className="text-muted-foreground pg-num text-[10.5px]">
            首个改动在第 {diff.firstChangedLine} 行
          </span>
        )}
        <div className="flex-1" />
        {hasText && hasPatch && (
          <div className="flex overflow-hidden rounded border border-line">
            {(["text", "patch"] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={cn(
                  "px-1.5 py-0.5 text-[10px] transition-colors",
                  effective === m
                    ? "bg-brand/20 text-brand"
                    : "text-muted-foreground hover:bg-surface-3 hover:text-foreground",
                )}
              >
                {m === "text" ? "行号" : "补丁"}
              </button>
            ))}
          </div>
        )}
      </div>

      {effective === "patch" ? (
        <UnifiedDiff patch={diff.patch} className="max-h-72" />
      ) : (
        <NumberedDiff text={diff.text} className="max-h-72" />
      )}

      <p className="text-muted-foreground/70 border-line bg-surface-2/50 border-t px-2 py-1 text-[10px] leading-snug">
        这是 edit 工具自报的改动，不代表工作树的真实状态 —— 要确认请用文件面板的 git diff。
      </p>
    </div>
  );
}

function countDiffStats(diff: DiffView): { add: number; del: number } {
  const source = diff.text || diff.patch;
  let add = 0;
  let del = 0;
  for (const line of source.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) add++;
    else if (line.startsWith("-") && !line.startsWith("---")) del++;
  }
  return { add, del };
}

// ── 4. git diff --stat ─────────────────────────────────────────────────────

export type GitFileState = "modified" | "added" | "deleted" | "renamed" | "untracked" | "copied" | "other";

export interface GitStatusEntry {
  path: string;
  state: GitFileState;
  xy: string;
}

export interface GitStatus {
  branch?: string;
  upstream?: string;
  ahead: number;
  behind: number;
  entries: GitStatusEntry[];
  raw: string[];
}

const XY_TO_STATE: Record<string, GitFileState> = {
  M: "modified",
  A: "added",
  D: "deleted",
  R: "renamed",
  C: "copied",
  "?": "untracked",
  U: "other",
  T: "modified",
};

/** 状态字母按 VS Code 的 SCM 视图：M 修改、A 新增、D 删除、R 重命名、C 复制、U 未跟踪、! 冲突 */
export const gitStateMeta: Record<GitFileState, { label: string; title: string; className: string }> = {
  modified: { label: "M", title: "修改", className: "text-warn bg-warn/12" },
  added: { label: "A", title: "新增", className: "text-diff-add bg-diff-add/12" },
  deleted: { label: "D", title: "删除", className: "text-diff-del bg-diff-del/12" },
  renamed: { label: "R", title: "重命名", className: "text-ok bg-ok/12" },
  copied: { label: "C", title: "复制", className: "text-ok bg-ok/12" },
  untracked: { label: "U", title: "未跟踪", className: "text-diff-add bg-surface-3" },
  other: { label: "!", title: "冲突", className: "text-bad bg-bad/12" },
};

export function parseGitStatus(output: string): GitStatus {
  const entries: GitStatusEntry[] = [];
  const raw: string[] = [];
  let branch: string | undefined;
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;

  for (const line of output.split("\n")) {
    if (!line.trim()) continue;

    if (line.startsWith("## ")) {
      const body = line.slice(3);
      const tracking = /^(.+?)(?:\.\.\.(.+?))?(?:\s+\[(.+)\])?$/.exec(body);
      if (tracking) {
        branch = tracking[1];
        upstream = tracking[2];
        const flags = tracking[3] ?? "";
        ahead = Number(/ahead (\d+)/.exec(flags)?.[1] ?? 0);
        behind = Number(/behind (\d+)/.exec(flags)?.[1] ?? 0);
      } else {
        branch = body;
      }
      continue;
    }

    const m = /^([ MADRCU?!T]{2})\s+(.+)$/.exec(line);
    if (!m) {
      raw.push(line);
      continue;
    }
    const xy = m[1];
    const path = m[2];
    const code = xy[1] !== " " ? xy[1] : xy[0];
    entries.push({ path, state: XY_TO_STATE[code] ?? "other", xy: xy.trim() || "??" });
  }

  return {
    ...(branch ? { branch } : {}),
    ...(upstream ? { upstream } : {}),
    ahead,
    behind,
    entries,
    raw,
  };
}
