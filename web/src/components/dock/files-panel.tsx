/**
 * 面板 5：远端文件浏览 + git。
 *
 * 🔴 目录【懒加载】：展开时才 listDir，否则一进面板就要把整棵远端树拉回来。
 *    服务端已经把 entries 排好序（目录优先，再按名字），这里不再重排。
 *
 * 🔴 readFile 的 truncated 表示撞上了 maxLines 上限，不是文件就这么长 —— 必须说出来。
 *
 * 🔴 git 视图：列表用 `git status --porcelain` + `git diff --numstat`（每文件精确加减），
 *    点文件再按需拉 `git diff -- <file>` 的逐行补丁，在浮层里看。
 */
import { useCallback, useEffect, useState } from "react";
import {
  ArrowLeftIcon, ChevronDownIcon, ChevronRightIcon, FileIcon, FilePlus2Icon, FileTextIcon,
  FolderIcon, FolderOpenIcon, GitBranchIcon, LoaderIcon, Maximize2Icon, PencilIcon,
  ArrowUpIcon, RefreshCwIcon, SaveIcon, TriangleAlertIcon, XIcon,
} from "lucide-react";
import { api, ApiRequestError } from "@/api/client";
import type { ExecView, FileEntryView, ListDirResponse, ReadFileResponse } from "@/api/types";
import { cn } from "@/lib/utils";
import { bytes as fmtBytes, dateTime, dirname as dirOf } from "@/lib/format";
import { type GitFileState, gitStateMeta, parseGitStatus, UnifiedDiff } from "@/components/common/diff";
import { useApp } from "@/state/app-store";
import { AsksPanel } from "./asks-panel";
import { SkillsManager } from "./skills-manager";
import { Placeholder } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, TextInput } from "@/components/ui/field";

const READ_MAX_LINES = 2000;

export function FilesPanel() {
  const { envRows, conversations, activeConvId, filesMode: mode, bootstrap, notify, reloadBootstrap, openWorkspaceSettings, filesJump } = useApp();
  const activeConv = conversations.find((c) => c.conversationId === activeConvId);
  const localOnly = bootstrap?.localOnly ?? true;

  const [env, setEnv] = useState<string>(activeConv?.env ?? envRows[0]?.name ?? "");
  const [rootPath, setRootPath] = useState<string>("");
  const [pathInput, setPathInput] = useState<string>("");
  const [selected, setSelected] = useState<FileEntryView | null>(null);
  const [openInEdit, setOpenInEdit] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const [newFileOpen, setNewFileOpen] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");
  const [creatingFile, setCreatingFile] = useState(false);
  const [newFileErr, setNewFileErr] = useState<string | null>(null);

  // 切换环境时把工作目录重置成该环境的 cwd。
  // 🔴 reloadKey 故意不在依赖里：「刷新」应该重读当前路径，
  //    而不是把用户导航过的位置弹回默认目录（重挂载由下面的 key 负责）。
  const envRow = envRows.find((e) => e.name === env);
  const envCwd = envRow?.cwd ?? envRow?.status?.cwd ?? "/";

  // Skills 页：启停状态存在目录配置里（config.json 的 workspaces），改即保存；
  // 本地先记一份覆盖值，避免等 bootstrap 回来前闪回旧状态
  const [skillOverride, setSkillOverride] = useState<{ key: string; skills: string[]; disabled: string[] } | null>(null);
  const normPath = (p: string | undefined | null) => {
    const v = (p ?? "").trim();
    return !v || v === "/" ? "/" : v.replace(/\/+$/, "") || "/";
  };
  // Skills 跟随当前会话的目录（没有会话就用环境默认目录）
  const skillsCwd = normPath(activeConv?.cwd || envRow?.cwd || rootPath);
  const wsKey = `${env}:${skillsCwd}`;
  const wsConfig = envRows.find((e) => e.name === env)?.workspaces?.find((w) => normPath(w.cwd) === skillsCwd);
  const skillState = skillOverride?.key === wsKey
    ? skillOverride
    : { key: wsKey, skills: wsConfig?.skills ?? [], disabled: wsConfig?.disabledSkills ?? [] };

  const saveSkillState = async (next: { skills: string[]; disabled: string[] }) => {
    setSkillOverride({ key: wsKey, ...next });
    try {
      await api.saveWorkspace(env, {
        cwd: skillsCwd,
        ...(wsConfig?.name ? { name: wsConfig.name } : {}),
        ...(wsConfig?.model ? { model: wsConfig.model } : {}),
        ...(wsConfig?.thinkingLevel ? { thinkingLevel: wsConfig.thinkingLevel } : {}),
        ...(wsConfig?.role ? { role: wsConfig.role } : {}),
        ...(wsConfig?.instructions ? { instructions: wsConfig.instructions } : {}),
        ...(next.skills.length > 0 ? { skills: next.skills } : {}),
        ...(next.disabled.length > 0 ? { disabledSkills: next.disabled } : {}),
      });
      reloadBootstrap();
    } catch (e) {
      notify({ tone: "bad", title: "保存 Skills 配置失败", detail: e instanceof Error ? e.message : String(e) });
    }
  };
  useEffect(() => {
    setRootPath(envCwd || "/");
    setPathInput(envCwd || "/");
    setSelected(null);
    setOpenInEdit(false);
    setNewFileOpen(false);
    setNewFileErr(null);
  }, [env, envCwd]);

  // 切换会话时跟随其环境与目录（锚点跟随，之后可自由浏览，下次切会话再跳回）。
  // 🔴 依赖里只放 activeConvId / cwd：envRows 会随探测结果变化，
  //    放进去的话用户手动选的环境会被下一次探测结果抢回去。
  const activeEnv = activeConv?.env;
  const activeCwd = activeConv?.cwd;
  useEffect(() => {
    if (activeEnv && envRows.some((e) => e.name === activeEnv)) {
      setEnv(activeEnv);
      if (activeCwd) {
        setRootPath(activeCwd);
        setPathInput(activeCwd);
        setSelected(null);
        setOpenInEdit(false);
      }
    }
    // eslint 未启用，这里显式只跟随会话切换
  }, [activeConvId, activeCwd]); // eslint-disable-line
  // 左栏点目录 → 跳到那个环境 + 目录
  useEffect(() => {
    if (!filesJump) return;
    setEnv(filesJump.env);
    setRootPath(filesJump.cwd);
    setPathInput(filesJump.cwd);
    setSelected(null);
    setOpenInEdit(false);
  }, [filesJump]);

  // 首屏：会话列表来自 bootstrap（异步），env 可能先是空串，等有了再定；空串不去请求
  useEffect(() => {
    if (env) return;
    const first = activeEnv ?? envRows[0]?.name;
    if (first) setEnv(first);
  }, [env, activeEnv, envRows]);

  const offline = envRow?.status ? !envRow.status.ok : false;

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = newFilePath.trim();
    if (!raw || creatingFile) return;
    const base = (rootPath || "/").replace(/\/+$/, "") || "/";
    const fullPath = raw.startsWith("/") ? raw : `${base === "/" ? "" : base}/${raw.replace(/^\/+/, "")}`;
    const name = fullPath.split("/").filter(Boolean).pop() ?? fullPath;

    setCreatingFile(true);
    setNewFileErr(null);
    try {
      await api.writeFile(env, {
        path: fullPath,
        content: "",
        createOnly: true,
        createParents: true,
      });
      setNewFileOpen(false);
      setNewFilePath("");
      setReloadKey((k) => k + 1);
      setOpenInEdit(true);
      setSelected({
        name,
        path: fullPath,
        kind: "file",
        isDir: false,
        size: 0,
        mtimeMs: Date.now(),
      });
      notify({ tone: "ok", title: `已创建 ${name}` });
    } catch (err) {
      setNewFileErr(err instanceof Error ? err.message : String(err));
    } finally {
      setCreatingFile(false);
    }
  };

  // 当前目录的上一级（根目录时与自己相同，按钮就不显示）
  const parentPath = dirOf(rootPath);
  const canGoUp = parentPath !== rootPath;

  const go = (p: string) => {
    setRootPath(p);
    setPathInput(p);
    setSelected(null);
    setOpenInEdit(false);
  };

  // 协作时间线：只读本地 AsksDoc，不依赖环境选择 / 在线状态，所以不套文件面板的工具栏与离线占位
  if (mode === "asks") return <AsksPanel />;

  return (
    // Dock 已经有「文件」标题行，这里不再套一层标题；只有 工具栏 → 位置栏 → 内容
    <section className="flex min-h-0 flex-1 flex-col">
      {/* 工具栏：环境在左，动作统一靠右，整行撑满 */}
      <div className="border-line flex h-9 shrink-0 items-center gap-1.5 border-b px-2">
        {/* 限宽要套在外层：select 自己按最长 option 撑开，再限 max-w 会把箭头留在原处 */}
        <div className="min-w-0 max-w-[55%]">
          <Select
            value={env}
            onChange={(e) => setEnv(e.target.value)}
            className="h-6 py-0 text-[11px]"
            aria-label="选择环境"
          >
            {envRows.map((e) => (
              <option key={e.name} value={e.name}>
                {e.label}
                {e.status && !e.status.ok ? "（离线）" : ""}
              </option>
            ))}
          </Select>
        </div>

        <span className="flex-1" />

        {mode === "files" && localOnly && !offline && envRows.length > 0 && (
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={() => {
              setNewFileErr(null);
              setNewFileOpen((v) => !v);
            }}
            title="在当前目录新建文件"
            aria-label="新建文件"
            className={cn("text-muted-foreground hover:text-foreground", newFileOpen && "bg-brand/15 text-brand")}
          >
            <FilePlus2Icon className="size-3" />
          </Button>
        )}
        {mode !== "skills" && (
          <Button
            variant="ghost"
            size="icon-xs"
            onClick={() => setReloadKey((k) => k + 1)}
            title="重新加载"
            aria-label="重新加载"
            className="text-muted-foreground hover:text-foreground"
          >
            <RefreshCwIcon className="size-3" />
          </Button>
        )}
      </div>

      {/* 位置栏：↑ 上一级 + 可编辑路径 + 前往。只保留这一处路径 */}
      {mode === "files" && (
        <form
          className="border-line flex shrink-0 items-center gap-1 border-b px-2 py-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            go(pathInput.trim() || "/");
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            disabled={!canGoUp}
            onClick={() => go(parentPath)}
            title="上一级"
            aria-label="上一级"
            className="text-muted-foreground hover:text-foreground shrink-0"
          >
            <ArrowUpIcon className="size-3" />
          </Button>
          <TextInput
            value={pathInput}
            onChange={(e) => setPathInput(e.target.value)}
            placeholder="/path/on/remote"
            className="pg-num h-6 min-w-0 flex-1 py-0 font-mono text-[11px]"
            aria-label="目录路径"
          />
          {selected ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="h-6 shrink-0"
              onClick={() => { setSelected(null); setOpenInEdit(false); }}
            >
              <ArrowLeftIcon className="size-3" />
              返回
            </Button>
          ) : (
            <Button type="submit" variant="ghost" size="xs" className="h-6 shrink-0">
              前往
            </Button>
          )}
        </form>
      )}

      {mode === "files" && newFileOpen && (
        <form onSubmit={handleCreateFile} className="border-line bg-surface-2/60 flex shrink-0 flex-col gap-1.5 border-b p-2">
          <div className="flex items-center justify-between text-[10.5px]">
            <span className="text-foreground/85 font-medium">新建文件</span>
            <span className="text-muted-foreground truncate font-mono" title={rootPath}>
              {rootPath}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <TextInput
              value={newFilePath}
              onChange={(e) => setNewFilePath(e.target.value)}
              placeholder="例如 notes.md 或 dir/app.ts"
              autoFocus
              className="pg-num h-7 flex-1 py-0 font-mono text-[11px]"
              aria-label="新文件路径"
            />
            <Button type="submit" size="xs" className="h-7 shrink-0" disabled={creatingFile || !newFilePath.trim()}>
              {creatingFile ? "创建中…" : "创建"}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="h-7 w-7 shrink-0"
              onClick={() => {
                setNewFileOpen(false);
                setNewFileErr(null);
              }}
              aria-label="取消新建"
            >
              <XIcon className="size-3" />
            </Button>
          </div>
          {newFileErr && <p className="text-bad text-[10.5px] break-all">{newFileErr}</p>}
        </form>
      )}

      <div className="flex min-h-0 flex-1 flex-col">
        {envRows.length === 0 ? (
          <Placeholder title="还没有可用环境" detail="等引导快照或环境流返回后再试。" />
        ) : !env ? (
          <Placeholder title="正在选择环境…" />
        ) : offline ? (
          <Placeholder
            tone="bad"
            icon={<TriangleAlertIcon className="size-5" />}
            title={`${envRow?.label ?? env} 当前离线`}
            detail={envRow?.status?.error ?? "无法访问远端文件系统。"}
          />
        ) : mode === "skills" ? (
          <div className="pg-scroll-y min-h-0 flex-1 p-2">
            {/* 上下文：跟随当前会话的目录；点一下打开该目录的完整设置 */}
            <button
              type="button"
              onClick={() => openWorkspaceSettings(env, wsConfig ?? { cwd: skillsCwd, implicit: true })}
              className="border-line bg-surface-2/50 hover:bg-surface-2 mb-2 flex w-full items-center gap-1.5 rounded-md border px-2 py-1.5 text-left transition-colors"
              title="打开目录设置（模型 / 思考强度 / 指令）"
            >
              <FolderIcon className="text-muted-foreground size-3 shrink-0" />
              <span className="text-muted-foreground shrink-0 text-[10.5px]">{envRow?.label ?? env}</span>
              <span className="text-muted-foreground/50">·</span>
              <span className="pg-num text-foreground/85 min-w-0 flex-1 truncate text-[10.5px]">{skillsCwd}</span>
              <span className="text-muted-foreground/60 shrink-0 text-[10px]">跟随当前会话</span>
            </button>
            <SkillsManager
              key={`${env}:${skillsCwd}`}
              env={env}
              cwd={skillsCwd}
              enabledLocalSkills={skillState.skills}
              disabledRemoteSkills={skillState.disabled}
              onEnabledLocalSkillsChange={(skills) => void saveSkillState({ skills, disabled: skillState.disabled })}
              onDisabledRemoteSkillsChange={(disabled) => void saveSkillState({ skills: skillState.skills, disabled })}
              fallbackLocalSkills={bootstrap?.localSkills}
              compact
            />
          </div>
        ) : mode === "files" ? (
          selected ? (
            <FileViewer
              key={`${env}:${selected.path}`}
              env={env}
              file={selected}
              localOnly={localOnly}
              initialEdit={openInEdit}
              onSaved={() => setReloadKey((k) => k + 1)}
              onBack={() => {
                setSelected(null);
                setOpenInEdit(false);
              }}
            />
          ) : (
            <DirTree
              key={`${env}:${rootPath}:${reloadKey}`}
              env={env}
              path={rootPath}
              onOpenFile={(f) => {
                setOpenInEdit(false);
                setSelected(f);
              }}
              onNavigate={go}
            />
          )
        ) : (
          <GitView key={`${env}:${rootPath}:${reloadKey}:${mode}`} env={env} cwd={rootPath} />
        )}
      </div>
    </section>
  );
}

// ── 目录树 ──────────────────────────────────────────────────────────────────

function DirTree({
  env,
  path,
  onOpenFile,
}: {
  env: string;
  path: string;
  onOpenFile: (f: FileEntryView) => void;
  /** 子目录在 DirNode 内部自行展开；根级跳转由位置栏负责 */
  onNavigate?: (p: string) => void;
}) {
  const [state, setState] = useState<{
    loading: boolean;
    data: ListDirResponse | null;
    error: string | null;
  }>({ loading: true, data: null, error: null });

  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, data: null, error: null });
    api.listDir(env, path).then(
      (r) => { if (!cancelled) setState({ loading: false, data: r, error: null }); },
      (e: unknown) => {
        if (!cancelled) setState({ loading: false, data: null, error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => { cancelled = true; };
  }, [env, path]);

  if (state.loading) {
    return (
      <div className="text-muted-foreground flex items-center gap-2 px-3 py-3 text-[11px]">
        <LoaderIcon className="size-3 animate-spin" />
        正在列出 {path}
      </div>
    );
  }

  if (state.error) {
    return (
      <Placeholder
        tone="bad"
        icon={<TriangleAlertIcon className="size-5" />}
        title="列目录失败"
        detail={state.error}
      />
    );
  }

  const res = state.data;
  if (!res || !res.ok) {
    return (
      <Placeholder
        tone="bad"
        icon={<TriangleAlertIcon className="size-5" />}
        title="远端返回失败"
        detail={res?.error ?? "未知错误"}
      />
    );
  }

  const entries = res.entries ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <ul className="divide-line pg-scroll-y min-h-0 flex-1 divide-y">
        {entries.map((entry) =>
          entry.isDir ? (
            <DirNode key={entry.path} env={env} entry={entry} onOpenFile={onOpenFile} />
          ) : (
            <li key={entry.path}>
              <button
                type="button"
                onClick={() => onOpenFile(entry)}
                className="hover:bg-surface-2 group/file flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors"
              >
                <span className="w-3 shrink-0" />
                {entry.kind === "symlink" ? (
                  <FileIcon className="text-peer/70 size-3.5 shrink-0" />
                ) : (
                  <FileTextIcon className="text-muted-foreground/70 group-hover/file:text-brand size-3.5 shrink-0 transition-colors" />
                )}
                <span className="text-foreground/85 min-w-0 flex-1 truncate font-mono text-[11.5px]">
                  {entry.name}
                </span>
                <span className="text-muted-foreground/55 pg-num shrink-0 text-[10px]">
                  {fmtBytes(entry.size)}
                </span>
                <span className="text-muted-foreground/40 pg-num hidden shrink-0 text-[10px] xl:inline">
                  {dateTime(entry.mtimeMs)}
                </span>
              </button>
            </li>
          ),
        )}

        {entries.length === 0 && (
          <li className="text-muted-foreground px-3 py-4 text-center text-[11px]">空目录</li>
        )}
      </ul>
    </div>
  );
}

/** 一个可展开的目录节点 —— 展开时才发 listDir */
function DirNode({
  env,
  entry,
  onOpenFile,
  depth = 0,
}: {
  env: string;
  entry: FileEntryView;
  onOpenFile: (f: FileEntryView) => void;
  depth?: number;
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<{
    loading: boolean;
    entries: FileEntryView[] | null;
    error: string | null;
  }>({ loading: false, entries: null, error: null });

  const toggle = useCallback(() => {
    const next = !open;
    setOpen(next);
    if (next && state.entries === null && !state.loading) {
      setState({ loading: true, entries: null, error: null });
      api.listDir(env, entry.path).then(
        (r) => {
          if (r.ok) setState({ loading: false, entries: r.entries ?? [], error: null });
          else setState({ loading: false, entries: null, error: r.error ?? "列目录失败" });
        },
        (e: unknown) => {
          setState({ loading: false, entries: null, error: e instanceof Error ? e.message : String(e) });
        },
      );
    }
  }, [open, state.entries, state.loading, env, entry.path]);

  return (
    <li>
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        className="hover:bg-surface-2 flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left transition-colors"
        style={{ paddingInlineStart: `${10 + depth * 12}px` }}
      >
        {state.loading ? (
          <LoaderIcon className="text-muted-foreground size-3 shrink-0 animate-spin" />
        ) : open ? (
          <ChevronDownIcon className="text-muted-foreground/60 size-3 shrink-0" />
        ) : (
          <ChevronRightIcon className="text-muted-foreground/60 size-3 shrink-0" />
        )}
        {open ? (
          <FolderOpenIcon className="text-brand/80 size-3.5 shrink-0" />
        ) : (
          <FolderIcon className="text-muted-foreground/70 size-3.5 shrink-0" />
        )}
        <span className="text-foreground/85 min-w-0 flex-1 truncate font-mono text-[11.5px]">
          {entry.name}
        </span>
        <span className="text-muted-foreground/40 pg-num hidden shrink-0 text-[10px] xl:inline">
          {dateTime(entry.mtimeMs)}
        </span>
      </button>

      {open && (
        <ul className="divide-line divide-y">
          {state.error && (
            <li className="text-bad bg-bad/8 px-3 py-1.5 text-[10.5px]" style={{ paddingInlineStart: `${22 + depth * 12}px` }}>
              {state.error}
            </li>
          )}
          {state.entries?.map((child) =>
            child.isDir ? (
              <DirNode key={child.path} env={env} entry={child} onOpenFile={onOpenFile} depth={depth + 1} />
            ) : (
              <li key={child.path}>
                <button
                  type="button"
                  onClick={() => onOpenFile(child)}
                  className="hover:bg-surface-2 group/file flex w-full items-center gap-2 py-1.5 pr-2.5 text-left transition-colors"
                  style={{ paddingInlineStart: `${22 + depth * 12}px` }}
                >
                  <FileTextIcon className="text-muted-foreground/60 group-hover/file:text-brand size-3.5 shrink-0 transition-colors" />
                  <span className="text-foreground/80 min-w-0 flex-1 truncate font-mono text-[11.5px]">
                    {child.name}
                  </span>
                  <span className="text-muted-foreground/50 pg-num shrink-0 text-[10px]">
                    {fmtBytes(child.size)}
                  </span>
                </button>
              </li>
            ),
          )}
          {state.entries && state.entries.length === 0 && (
            <li className="text-muted-foreground/60 py-1.5 text-[10.5px] italic" style={{ paddingInlineStart: `${22 + depth * 12}px` }}>
              空目录
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

// ── 文件查看与轻量编辑 ────────────────────────────────────────────────────

function FileViewer({
  env,
  file,
  localOnly = true,
  initialEdit = false,
  onSaved,
  onBack,
}: {
  env: string;
  file: FileEntryView;
  localOnly?: boolean;
  initialEdit?: boolean;
  onSaved?: () => void;
  onBack: () => void;
}) {
  const { notify } = useApp();
  const [state, setState] = useState<{
    loading: boolean;
    data: ReadFileResponse | null;
    error: string | null;
  }>({ loading: !initialEdit, data: initialEdit ? { ok: true, path: file.path, lines: [], truncated: false } : null, error: null });

  const [fileSize, setFileSize] = useState(file.size);
  const [editing, setEditing] = useState(false);
  const [loadingRaw, setLoadingRaw] = useState(false);
  const [draft, setDraft] = useState("");
  const [originalContent, setOriginalContent] = useState("");
  const [sha256, setSha256] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [editErr, setEditErr] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [expandedModal, setExpandedModal] = useState(false);

  const dirty = editing && draft !== originalContent;

  const enterEdit = useCallback(async () => {
    setLoadingRaw(true);
    setEditErr(null);
    setConflict(false);
    try {
      const r = await api.readFileRaw(env, file.path);
      if (!r.ok) {
        setEditErr(r.error ?? "无法进入编辑模式");
        return;
      }
      const content = r.content ?? "";
      setOriginalContent(content);
      setDraft(content);
      setSha256(r.sha256 ?? null);
      if (typeof r.size === "number") setFileSize(r.size);
      setEditing(true);
    } catch (e) {
      setEditErr(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingRaw(false);
    }
  }, [env, file.path]);

  useEffect(() => {
    if (initialEdit) {
      void enterEdit();
      return;
    }
    let cancelled = false;
    setState({ loading: true, data: null, error: null });
    api.readFile(env, file.path, READ_MAX_LINES).then(
      (r) => { if (!cancelled) setState({ loading: false, data: r, error: null }); },
      (e: unknown) => {
        if (!cancelled) setState({ loading: false, data: null, error: e instanceof Error ? e.message : String(e) });
      },
    );
    return () => { cancelled = true; };
  }, [env, file.path, initialEdit, enterEdit]);

  const handleSave = async (force = false) => {
    if (saving) return;
    setSaving(true);
    setEditErr(null);
    setConflict(false);
    try {
      const res = await api.writeFile(env, {
        path: file.path,
        content: draft,
        ...(!force && sha256 ? { expectedSha256: sha256 } : {}),
      });
      setOriginalContent(draft);
      setSha256(res.sha256);
      setFileSize(res.size);
      setState({
        loading: false,
        data: {
          ok: true,
          path: file.path,
          lines: draft === "" ? [] : draft.split("\n"),
          truncated: false,
        },
        error: null,
      });
      onSaved?.();
      notify({ tone: "ok", title: `已保存 ${file.name}` });
    } catch (e) {
      if (e instanceof ApiRequestError && e.status === 409) {
        setConflict(true);
      }
      setEditErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const handleLeaveEdit = () => {
    if (dirty && !window.confirm("当前修改尚未保存，确定放弃更改吗？")) return;
    setEditing(false);
    setExpandedModal(false);
    setEditErr(null);
    setConflict(false);
  };

  const handleBack = () => {
    if (dirty && !window.confirm("当前修改尚未保存，确定返回并放弃更改吗？")) return;
    onBack();
  };

  const handleEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
      e.preventDefault();
      void handleSave(false);
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      const el = e.currentTarget;
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const next = `${draft.slice(0, start)}  ${draft.slice(end)}`;
      setDraft(next);
      requestAnimationFrame(() => {
        el.selectionStart = el.selectionEnd = start + 2;
      });
    }
  };

  const lines = state.data?.lines ?? [];

  const renderEditorSurface = (inModal: boolean) => (
    <div className={cn("flex min-h-0 flex-1 flex-col gap-2", inModal ? "h-[68vh]" : "p-2")}>
      {editErr && (
        <div className="border-bad/35 bg-bad/10 text-bad flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11px]">
          <span className="min-w-0 flex-1 break-all">{editErr}</span>
          {conflict && (
            <div className="flex shrink-0 items-center gap-1.5">
              <Button type="button" size="xs" variant="outline" onClick={() => void enterEdit()}>
                重新加载
              </Button>
              <Button type="button" size="xs" variant="destructive" onClick={() => void handleSave(true)}>
                强制覆盖
              </Button>
            </div>
          )}
        </div>
      )}
      <textarea
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={handleEditorKeyDown}
        spellCheck={false}
        autoFocus
        placeholder="输入文件内容…（Cmd/Ctrl+S 保存）"
        className={cn(
          "border-line bg-background/75 text-foreground/95 focus-visible:border-brand/50 pg-scroll-y min-h-0 w-full flex-1 resize-none rounded-md border p-2.5 font-mono leading-[1.55] outline-none",
          inModal ? "text-[12.5px]" : "text-[11.5px]",
        )}
      />
      <div className="text-muted-foreground/75 flex items-center justify-between text-[10px]">
        <span>Cmd/Ctrl+S 保存 · Tab 插入 2 空格</span>
        <span className="pg-num">
          {draft.split("\n").length} 行 · {fmtBytes(new Blob([draft]).size)}
        </span>
      </div>
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-line bg-surface/40 flex shrink-0 items-center gap-1.5 border-b px-2.5 py-1.5">
        <button
          type="button"
          onClick={handleBack}
          className="text-muted-foreground hover:text-brand flex items-center gap-1 text-[10.5px] transition-colors"
        >
          <ArrowLeftIcon className="size-3" />
          返回
        </button>
        <span className="text-foreground/85 min-w-0 flex-1 truncate font-mono text-[11px]" title={file.path}>
          {file.name}
        </span>

        {editing ? (
          <>
            {dirty && (
              <span className="text-warn shrink-0 text-[10px]" title="有未保存更改">
                ● 未保存
              </span>
            )}
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              onClick={() => setExpandedModal(true)}
              title="放大弹窗编辑"
              aria-label="放大编辑"
            >
              <Maximize2Icon className="size-3" />
            </Button>
            <Button
              type="button"
              size="xs"
              variant="default"
              onClick={() => void handleSave(false)}
              disabled={saving || (!dirty && sha256 !== null)}
              className="h-6 gap-1 px-2 text-[10.5px]"
            >
              <SaveIcon className="size-3" />
              {saving ? "保存中…" : "保存"}
            </Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={handleLeaveEdit}
              className="h-6 px-1.5 text-[10.5px]"
            >
              退出
            </Button>
          </>
        ) : (
          <>
            <span className="text-muted-foreground/60 pg-num shrink-0 text-[10px]">
              {fmtBytes(fileSize)}
            </span>
            {localOnly && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => void enterEdit()}
                disabled={loadingRaw}
                className="h-6 gap-1 px-2 text-[10.5px]"
                title="编辑此文件（512 KB 以内文本文件）"
              >
                <PencilIcon className="size-3" />
                {loadingRaw ? "读取中…" : "编辑"}
              </Button>
            )}
          </>
        )}
      </div>

      {!editing && editErr && (
        <div className="border-bad/30 bg-bad/10 text-bad flex items-center justify-between gap-2 border-b px-2.5 py-1.5 text-[11px]">
          <span className="min-w-0 flex-1 break-all">{editErr}</span>
          <button type="button" onClick={() => setEditErr(null)} className="shrink-0 opacity-70 hover:opacity-100">
            <XIcon className="size-3" />
          </button>
        </div>
      )}

      {editing ? (
        expandedModal ? (
          <div className="text-muted-foreground flex flex-1 flex-col items-center justify-center gap-2 p-4 text-center text-[11.5px]">
            <p>正在放大弹窗中编辑 <span className="text-foreground font-mono">{file.name}</span></p>
            <Button type="button" size="xs" variant="outline" onClick={() => setExpandedModal(false)}>
              切回侧栏继续编辑
            </Button>
          </div>
        ) : (
          renderEditorSurface(false)
        )
      ) : (
        <>
          {state.loading && (
            <div className="text-muted-foreground flex items-center gap-2 px-3 py-3 text-[11px]">
              <LoaderIcon className="size-3 animate-spin" />
              正在读取…
            </div>
          )}

          {state.error && (
            <Placeholder tone="bad" icon={<TriangleAlertIcon className="size-5" />} title="读取失败" detail={state.error} />
          )}

          {!state.loading && !state.error && state.data && !state.data.ok && (
            <Placeholder
              tone="bad"
              icon={<TriangleAlertIcon className="size-5" />}
              title="远端返回失败"
              detail={state.data.error ?? "未知错误"}
            />
          )}

          {state.data?.ok && (
            <>
              {state.data.truncated && (
                <p className="text-warn bg-warn/8 border-warn/25 flex items-start gap-1.5 border-b px-2.5 py-1.5 text-[10.5px] leading-snug">
                  <TriangleAlertIcon className="mt-px size-3 shrink-0" />
                  只显示前 {READ_MAX_LINES} 行 —— 这是读取上限，不是文件的全部长度
                  （远端报告 {fmtBytes(fileSize)}）。
                </p>
              )}
              <div className="pg-scroll-y min-h-0 flex-1">
                <table className="w-full border-separate border-spacing-0">
                  <tbody>
                    {lines.map((line, i) => (
                      <tr key={i} className="group/line hover:bg-surface-2/60">
                        <td className="text-muted-foreground/40 bg-surface/40 w-10 min-w-10 select-none px-1.5 py-0 text-right align-top font-mono text-[10px] leading-[1.6]">
                          {i + 1}
                        </td>
                        <td className="text-foreground/85 px-2 py-0 font-mono text-[11px] leading-[1.6] whitespace-pre-wrap break-all">
                          {line || "\u00a0"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                {lines.length === 0 && (
                  <p className="text-muted-foreground px-3 py-4 text-center text-[11px] italic">空文件</p>
                )}
              </div>
            </>
          )}
        </>
      )}

      <Dialog open={expandedModal && editing} onOpenChange={(o) => !o && setExpandedModal(false)}>
        <DialogContent className="max-h-[90vh] sm:max-w-4xl">
          <DialogHeader className="flex-row items-center justify-between gap-2 space-y-0 pr-6">
            <DialogTitle className="min-w-0 truncate font-mono text-sm" title={file.path}>
              {file.path}
            </DialogTitle>
            <div className="flex shrink-0 items-center gap-2">
              {dirty && <span className="text-warn text-[11px]">● 未保存</span>}
              <Button
                type="button"
                size="xs"
                variant="default"
                onClick={() => void handleSave(false)}
                disabled={saving || (!dirty && sha256 !== null)}
                className="gap-1"
              >
                <SaveIcon className="size-3" />
                {saving ? "保存中…" : "保存"}
              </Button>
            </div>
          </DialogHeader>
          {renderEditorSurface(true)}
        </DialogContent>
      </Dialog>
    </div>
  );
}

// ── git ─────────────────────────────────────────────────────────────────────

/** 解析 `git diff --numstat`：每行 `加\t减\t路径`；重命名会写成 `old => new` 或 `{old => new}/rest` */
function parseNumStat(output: string): Map<string, { add: number; del: number; binary: boolean }> {
  const m = new Map<string, { add: number; del: number; binary: boolean }>();
  for (const line of output.split("\n")) {
    const t = line.split("\t");
    if (t.length < 3) continue;
    const [a, d, ...rest] = t;
    let path = rest.join("\t").trim();
    path = path
      .replace(/\{([^}]*) => ([^}]*)\}/g, (_m, x: string, y: string) => `${x ? `${x}/` : ""}${y}`)
      .replace(/^(.*?) => (.*)$/, "$2");
    m.set(path, { add: a === "-" ? 0 : Number(a), del: d === "-" ? 0 : Number(d), binary: a === "-" });
  }
  return m;
}

/**
 * git 视图：一张合并的列表（状态 + 每个文件的精确加减），点文件在近全屏浮层里看逐行 diff。
 */
function GitView({ env, cwd }: { env: string; cwd: string }) {
  const [status, setStatus] = useState<ExecView | null>(null);
  const [statusErr, setStatusErr] = useState<string | null>(null);
  const [numstat, setNumstat] = useState<ExecView | null>(null);
  const [loading, setLoading] = useState(true);
  const [patch, setPatch] = useState<{ file: string; exec: ExecView | null; loading: boolean } | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    const statusP = api.gitStatus(env, cwd).then(
      (r) => { setStatus(r); setStatusErr(null); },
      (e: unknown) => setStatusErr(e instanceof Error ? e.message : String(e)),
    );
    const statP = api.gitDiff(env, { cwd, mode: "numstat" }).then(
      (r) => setNumstat(r),
      () => setNumstat(null),
    );
    void Promise.allSettled([statusP, statP]).then(() => setLoading(false));
  }, [env, cwd]);

  useEffect(() => { load(); }, [load]);

  const openPatch = useCallback((file: string) => {
    setPatch({ file, exec: null, loading: true });
    api.gitDiff(env, { cwd, mode: "patch", file }).then(
      (r) => setPatch((p) => (p && p.file === file ? { file, exec: r, loading: false } : p)),
      (e: unknown) => setPatch((p) => (p && p.file === file
        ? { file, exec: { ok: false, command: `git diff -- ${file}`, output: "", error: e instanceof Error ? e.message : String(e) }, loading: false }
        : p)),
    );
  }, [env, cwd]);

  const parsed = status ? parseGitStatus(status.output) : null;
  const stats = numstat?.ok ? parseNumStat(numstat.output) : new Map<string, { add: number; del: number; binary: boolean }>();
  const entries = parsed?.entries ?? [];
  const totals = entries.reduce(
    (acc, e) => {
      const st = stats.get(e.path);
      if (st) { acc.add += st.add; acc.del += st.del; }
      return acc;
    },
    { add: 0, del: 0 },
  );
  // 加减数一列：未跟踪 / 二进制 / 无数据时留空，状态由行尾字母表达
  const fmtStat = (path: string, state: GitFileState) => {
    const st = stats.get(path);
    if (state === "untracked" || !st || st.binary) return <span className="w-12" />;
    return (
      <span className="pg-num w-12 shrink-0 text-[10px] tabular-nums">
        <span className="text-ok">+{st.add}</span> <span className="text-bad">−{st.del}</span>
      </span>
    );
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-line bg-surface/40 flex shrink-0 items-center gap-2 border-b px-2.5 py-1.5">
        <GitBranchIcon className="text-muted-foreground/70 size-3 shrink-0" />
        {parsed?.branch && (
          <span className="text-brand bg-brand/12 shrink-0 rounded px-1.5 py-px text-[10px] font-medium">
            {parsed.branch}
            {(parsed.ahead > 0 || parsed.behind > 0) && (
              <span className="pg-num ml-1 opacity-75">
                {parsed.ahead > 0 ? `↑${parsed.ahead}` : ""}
                {parsed.behind > 0 ? `↓${parsed.behind}` : ""}
              </span>
            )}
          </span>
        )}
        <span className="text-muted-foreground pg-num min-w-0 flex-1 truncate text-[10.5px]" title={cwd}>
          {entries.length > 0
            ? `${entries.length} 个文件 · +${totals.add} −${totals.del}`
            : cwd}
        </span>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={load}
          disabled={loading}
          title="刷新 git 状态"
          aria-label="刷新 git 状态"
          className="text-muted-foreground hover:text-foreground"
        >
          <RefreshCwIcon className={cn("size-3", loading && "animate-spin")} />
        </Button>
      </div>

      <div className="pg-scroll-y min-h-0 flex-1">
        {statusErr && (
          <p className="text-bad bg-bad/8 border-bad/25 border-b px-2.5 py-1.5 text-[10.5px]">git status 失败：{statusErr}</p>
        )}
        {status && !status.ok && (
          <p className="text-bad bg-bad/8 border-bad/25 border-b px-2.5 py-1.5 text-[10.5px]">
            {status.error ?? `git 退出码 ${status.exitCode ?? "?"}`}
            {status.command && <span className="pg-num ml-1 opacity-70">$ {status.command}</span>}
          </p>
        )}

        {entries.length > 0 && (
          <ul className="divide-line divide-y">
            {entries.map((e) => {
              const meta = gitStateMeta[e.state];
              return (
                <li key={`${e.xy}-${e.path}`}>
                  <button
                    type="button"
                    onClick={() => openPatch(e.path)}
                    className="hover:bg-surface-2 flex w-full items-center gap-2 px-2.5 py-1.5 text-left transition-colors"
                    title="点击查看逐行 diff"
                  >
                    <span className="text-foreground/85 min-w-0 flex-1 truncate font-mono text-[11px]">{e.path}</span>
                    {fmtStat(e.path, e.state)}
                    <span
                      className={cn("ml-2 inline-flex w-4 shrink-0 justify-center rounded px-1 py-px font-mono text-[10px] font-bold", meta.className)}
                      title={meta.title}
                    >
                      {meta.label}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}

        {parsed && entries.length === 0 && !loading && !statusErr && status?.ok && (
          <p className="text-muted-foreground px-3 py-4 text-center text-[11px]">工作树干净，没有未提交的改动。</p>
        )}
      </div>

      {/* 逐行 diff：近全屏浮层 */}
      <Dialog open={patch !== null} onOpenChange={(o) => !o && setPatch(null)}>
        <DialogContent className="flex h-[88vh] w-[min(96vw,72rem)] max-w-none flex-col gap-0 p-0 sm:max-w-none">
          <DialogHeader className="border-line flex-row items-center gap-3 border-b px-4 py-2.5 pr-10 text-left">
            <GitBranchIcon className="text-muted-foreground size-3.5 shrink-0" />
            <DialogTitle className="min-w-0 flex-1 truncate font-mono text-xs" title={patch?.file}>
              {patch?.file}
            </DialogTitle>
            {patch?.file && (
              <span className="pg-num shrink-0 text-[11px] tabular-nums">
                {fmtStat(patch.file, entries.find((e) => e.path === patch.file)?.state ?? "modified")}
              </span>
            )}
          </DialogHeader>
          <div className="pg-scroll-y min-h-0 flex-1">
            {!patch ? null : patch.loading ? (
              <div className="text-muted-foreground flex items-center gap-2 px-4 py-6 text-[11px]">
                <LoaderIcon className="size-3 animate-spin" /> 正在加载逐行 diff…
              </div>
            ) : patch.exec?.ok && patch.exec.output.trim() ? (
              <UnifiedDiff patch={patch.exec.output} />
            ) : (
              <p className="text-muted-foreground px-4 py-6 text-[11px]">
                {patch.exec && !patch.exec.ok
                  ? `${patch.exec.error ?? `git 退出码 ${patch.exec.exitCode ?? "?"}`}`
                  : "没有逐行差异（二进制文件、未跟踪的新文件，或需要先 git add）。"}
              </p>
            )}
          </div>
          {patch?.exec && !patch.loading && (
            <div className="border-line text-muted-foreground/70 border-t px-4 py-1">
              <ExecMeta exec={patch.exec} />
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** ExecView 的元信息：实际执行的命令、退出码、落盘路径 */
function ExecMeta({ exec }: { exec: ExecView }) {
  return (
    <div className="text-muted-foreground/65 border-line bg-surface/30 pg-num flex flex-wrap items-center gap-x-2 border-t px-2.5 py-1 text-[10px]">
      {exec.command && (
        <span className="min-w-0 flex-1 truncate font-mono" title={exec.command}>
          $ {exec.command}
        </span>
      )}
      <span className={cn("shrink-0", exec.exitCode !== 0 && "text-bad")}>
        退出码 {exec.exitCode ?? "—"}
      </span>
      {exec.spillPath && (
        <span className="text-warn shrink-0" title="输出超过阈值，完整内容已写到远端这个路径">
          溢出文件 {exec.spillPath}
        </span>
      )}
    </div>
  );
}
