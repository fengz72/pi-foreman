import { useMemo, useState } from "react";
import {
  ArchiveIcon, ArchiveRestoreIcon, ChevronRightIcon, Columns2Icon, FolderIcon, FolderPlusIcon, MoreHorizontalIcon, PencilIcon, PlusIcon,
  Settings2Icon, Trash2Icon, UploadCloudIcon,
} from "lucide-react";
import { api } from "@/api/client";
import type { ConversationMeta, EnvStatusView } from "@/api/types";
import { StatusDot } from "@/components/common/status";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { ms, relTimeShort } from "@/lib/format";
import { type EnvRow, useApp } from "@/state/app-store";
import { useConvSummaries } from "@/state/conv-store";

const KIND_LABEL: Record<EnvRow["kind"], string> = {
  "local-host": "本机",
  "local-docker": "容器",
  "ssh-host": "SSH",
  "ssh-docker": "容器",
};

function describeHost(row: EnvRow): string {
  const cfg = row.config;
  if (row.kind === "local-host") return "本机宿主机";
  if (row.kind === "local-docker") return `docker:${cfg?.container ?? row.name}`;
  const target = [cfg?.user ? `${cfg.user}@` : "", cfg?.host ?? row.host].join("");
  if (row.kind === "ssh-docker") return `${target} ▸ ${cfg?.container ?? row.name}`;
  return cfg?.port ? `${target}:${cfg.port}` : target;
}

/** 自动起名之前建的会话标题就是环境名（或 env:cwd），列表里显示成「未命名会话」 */
/** 把冗长的底层错误压成一行：去掉 RemoteError 前缀和时间戳，抽出 exit code 与最后一句原因 */
export function shortError(err: string): string {
  let t = err
    .replace(/^RemoteError\s*\[[^\]]*\]:\s*/i, "")
    .replace(/\d{4}[/-]\d\d[/-]\d\d\s+\d\d:\d\d(:\d\d)?\s*/g, "")
    .replace(/^ssh\s+\S+\s+failed\s+with\s+/i, "")
    .replace(/^ssh-docker\s+连接失败\s*/i, "")
    .replace(/connect ws failed!\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const exit = /exit(?: code)?\s+(\d+)/i.exec(err);
  const code = exit ? `exit ${exit[1]}` : "";
  t = t.replace(/^\(exit \d+\):\s*/i, "").replace(/^exit code \d+:\s*/i, "").replace(/^:\s*/, "").trim();
  const parts = [code, t].filter(Boolean);
  const line = parts.join(" · ");
  return line.length > 72 ? `${line.slice(0, 71)}…` : line;
}

function displayTitle(c: ConversationMeta): string {
  const t = c.title?.trim();
  if (!t || t === c.env || t.startsWith(`${c.env}:`)) return "未命名会话";
  return t;
}

/** 来源判定：MCP 入口登记了 source，或标题带 [t3:<thread>] 前缀 */
function isT3Conversation(c: ConversationMeta): boolean {
  return c.source === "t3" || Boolean(c.title?.startsWith("[t3:"));
}

type SourceFilter = "all" | "t3" | "local";
const SOURCE_FILTERS: { id: SourceFilter; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "t3", label: "T3" },
  { id: "local", label: "本地" },
];

/** 会话行上的小徽章：来源（T3）/ 派生（spawn）/ 角色预设 / 模式（plan） */
function ConvBadges({ c }: { c: ConversationMeta }) {
  return (
    <>
      {c.source === "spawn" && (
        <span
          className="bg-surface-3 text-muted-foreground shrink-0 rounded px-1 py-px text-[9.5px] font-medium"
          title={c.parentConversationId !== undefined ? `由会话 #${c.parentConversationId} 的 spawn 派发` : "由 Agent 的 spawn 派发"}
        >
          spawn
        </span>
      )}
      {c.role && (
        <span
          className="bg-brand/12 text-brand shrink-0 rounded px-1 py-px text-[9.5px] font-medium"
          title={c.role === "worker" ? "角色预设 worker（编码实现）" : `角色预设 ${c.role}（只读：没有 write / edit）`}
        >
          {c.role}
        </span>
      )}
      {isT3Conversation(c) && (
        <span
          className="bg-peer/12 text-peer shrink-0 rounded px-1 py-px text-[9.5px] font-medium"
          title={c.sourceThread ? `T3 Code 线程 ${c.sourceThread}` : "来自 T3 Code 编排者"}
        >
          T3
        </span>
      )}
      {c.mode === "plan" && (
        <span className="bg-warn/12 text-warn shrink-0 rounded px-1 py-px text-[9.5px] font-medium" title="mode=plan：write / edit 已锁定">
          plan
        </span>
      )}
    </>
  );
}

/**
 * 左栏：新建会话 + 环境平铺（Codex 侧栏的两层结构：环境 → 会话）。
 * Host 不再分组（它是配置细节，进 tooltip）；连接质量只用环境行上的一个四色点。
 */
export function EnvList() {
  const {
    envRows, envs, setSelectedEnv, openNewConv, conversations,
    archivedConversations, archiveConversation, deleteConversation,
    openConversation, bootstrapError, reloadBootstrap,
    openAddEnv, openWorkspaceSettings, probingEnvs, probeEnv, activeConvId, notify, jumpToFiles,
  } = useApp();
  const summaries = useConvSummaries();

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [menuEnv, setMenuEnv] = useState<string | null>(null);
  const [trustHostState, setTrustHostState] = useState<{
    host: string; lines: string[]; fingerprints: string[]; loading?: boolean;
  } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [confirmDeleteConv, setConfirmDeleteConv] = useState<number | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");

  // 本机固定在最前，其余按显示名排序
  const ordered = useMemo(
    () => [...envRows].sort((a, b) => {
      if (a.kind === "local-host" && b.kind !== "local-host") return -1;
      if (b.kind === "local-host" && a.kind !== "local-host") return 1;
      return a.label.localeCompare(b.label);
    }),
    [envRows],
  );

  const activeConvEnv = useMemo(() => {
    if (activeConvId === null) return null;
    return conversations.find((c) => c.conversationId === activeConvId)?.env ?? null;
  }, [activeConvId, conversations]);

  const byEnv = useMemo(() => {
    const m = new Map<string, ConversationMeta[]>();
    for (const c of conversations) {
      if (sourceFilter === "t3" && !isT3Conversation(c)) continue;
      if (sourceFilter === "local" && isT3Conversation(c)) continue;
      const list = m.get(c.env) ?? [];
      list.push(c);
      m.set(c.env, list);
    }
    for (const list of m.values()) {
      list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    }
    return m;
  }, [conversations, sourceFilter]);

  const toggle = (name: string, currentOpen: boolean) =>
    setExpanded((e) => ({ ...e, [name]: !currentOpen }));

  const handleArchiveConv = async (conversationId: number, archived: boolean) => {
    setBusyAction(`conv:${conversationId}`);
    try {
      await archiveConversation(conversationId, archived);
      setConfirmDeleteConv((cur) => (cur === conversationId ? null : cur));
    } catch (e) {
      notify({
        tone: "bad",
        title: archived ? "归档会话失败" : "取消归档失败",
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteConv = async (conversationId: number) => {
    setBusyAction(`conv:${conversationId}`);
    try {
      await deleteConversation(conversationId);
      setConfirmDeleteConv(null);
    } catch (e) {
      notify({
        tone: "bad",
        title: "删除会话失败",
        detail: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setBusyAction(null);
    }
  };

  /** 会话行：28px 节奏；标题 + 右对齐的相对时间；选中 = 浅灰胶囊，不加粗 */
  const renderConvRow = (c: ConversationMeta, opts?: { isArchived?: boolean; showEnvTag?: boolean }) => {
    const isArchived = Boolean(opts?.isArchived);
    const isActive = activeConvId === c.conversationId;
    const busy = busyAction === `conv:${c.conversationId}`;
    const envTitle = ordered.find((e) => e.name === c.env)?.label ?? c.env;
    const running = summaries.get(c.conversationId)?.running ?? false;

    if (confirmDeleteConv === c.conversationId) {
      return (
        <div
          key={c.conversationId}
          className="border-bad/30 bg-bad/8 flex h-7 items-center justify-between gap-1.5 rounded-md border px-2 text-[11px]"
        >
          <span className="text-bad truncate font-medium">删除 #{c.conversationId}？</span>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDeleteConv(c.conversationId)}
              className="bg-bad/15 text-bad hover:bg-bad/25 rounded px-1.5 py-0.5 font-medium disabled:opacity-50"
            >
              {busy ? "…" : "确认"}
            </button>
            <button
              type="button"
              onClick={() => setConfirmDeleteConv(null)}
              className="text-muted-foreground hover:text-foreground rounded px-1 py-0.5"
            >
              取消
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        key={c.conversationId}
        className={cn(
          "group/conv flex h-7 items-center gap-1 rounded-md pr-1 pl-10 transition-colors",
          isActive ? "bg-surface-2 text-foreground" : "text-foreground/75 hover:bg-surface-2/60 hover:text-foreground",
          isArchived && "opacity-70",
        )}
        aria-current={isActive ? "page" : undefined}
      >
        <button
          type="button"
          onClick={() => {
            setSelectedEnv(c.env);
            openConversation(c);
          }}
          className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left"
          title={`${displayTitle(c)} (#${c.conversationId}${c.cwd ? ` · ${c.cwd}` : ""}${c.parentConversationId !== undefined ? ` · 派生自 #${c.parentConversationId}` : ""})`}
        >
          {opts?.showEnvTag && (
            <span className="bg-surface-3 text-muted-foreground max-w-16 shrink-0 truncate rounded px-1 py-px text-[9.5px]">
              {envTitle}
            </span>
          )}
          {running && <StatusDot tone="ok" live size="sm" className="shrink-0" />}
          <ConvBadges c={c} />
          <span className={cn("truncate text-[13px]", running && "text-foreground")}>{displayTitle(c)}</span>
        </button>

        <span className="pg-num shrink-0 text-[11px] text-muted-foreground/70 tabular-nums group-hover/conv:hidden group-focus-within/conv:hidden">
          {c.createdAt ? relTimeShort(c.createdAt) : `#${c.conversationId}`}
        </span>

        <div className="hidden shrink-0 items-center gap-0.5 group-hover/conv:flex group-focus-within/conv:flex">
          {!isArchived && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                openConversation(c, { split: true });
              }}
              title="在右侧分屏打开"
              aria-label="在右侧分屏打开"
              className="text-muted-foreground hover:bg-surface-3 hover:text-foreground rounded p-0.5"
            >
              <Columns2Icon className="size-3.5" />
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              void handleArchiveConv(c.conversationId, !isArchived);
            }}
            title={isArchived ? "恢复会话" : "归档会话"}
            aria-label={isArchived ? "恢复会话" : "归档会话"}
            className="text-muted-foreground hover:bg-surface-3 hover:text-foreground rounded p-0.5 disabled:opacity-50"
          >
            {isArchived ? <ArchiveRestoreIcon className="size-3.5" /> : <ArchiveIcon className="size-3.5" />}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={(e) => {
              e.stopPropagation();
              setConfirmDeleteConv(c.conversationId);
            }}
            title="删除会话"
            aria-label="删除会话"
            className="text-muted-foreground hover:bg-bad/15 hover:text-bad rounded p-0.5 disabled:opacity-50"
          >
            <Trash2Icon className="size-3.5" />
          </button>
        </div>
      </div>
    );
  };

  const handleTrustHost = async (hostName: string) => {
    setBusyAction(`trust-host:${hostName}`);
    try {
      const res = await api.trustHost(hostName);
      if (res.accepted) {
        notify({ tone: "ok", title: `主机 ${hostName} 已信任` });
      } else {
        setTrustHostState({
          host: hostName,
          lines: res.lines ?? [],
          fingerprints: res.fingerprints ?? [],
        });
      }
    } catch (e) {
      notify({ tone: "bad", title: "扫描 host key 失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleResetTrustHost = async (hostName: string) => {
    setBusyAction(`reset-trust:${hostName}`);
    try {
      await api.resetTrustHost(hostName);
      notify({ tone: "ok", title: `已重置 ${hostName} 的主机密钥，正在重新连接…` });
    } catch (e) {
      notify({ tone: "bad", title: "重置主机密钥失败", detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleConfirmTrustHost = async () => {
    if (!trustHostState) return;
    setTrustHostState((s) => (s ? { ...s, loading: true } : s));
    try {
      await api.trustHost(trustHostState.host, trustHostState.lines);
      notify({ tone: "ok", title: `已信任 ${trustHostState.host}` });
      setTrustHostState(null);
    } catch (e) {
      notify({ tone: "bad", title: "写入 known_hosts 失败", detail: e instanceof Error ? e.message : String(e) });
      setTrustHostState((s) => (s ? { ...s, loading: false } : s));
    }
  };

  const handleDeployEnv = async (name: string) => {
    setMenuEnv(null);
    setBusyAction(`deploy:${name}`);
    try {
      const res = await api.deployEnvironment(name);
      notify({ tone: "ok", title: `${name} 部署完成`, detail: `${res.mode} · ${res.path}` });
      await probeEnv(name);
    } catch (e) {
      notify({ tone: "bad", title: `${name} 部署失败`, detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDeleteEnv = async (name: string) => {
    setBusyAction(`delete:${name}`);
    try {
      const res = await api.deleteEnvironment(name);
      setConfirmDelete(null);
      setMenuEnv(null);
      notify({
        tone: "warn",
        title: `已删除环境 ${name}`,
        detail: res.orphanConversations ? `保留了 ${res.orphanConversations} 条历史会话记录` : undefined,
      });
      reloadBootstrap();
    } catch (e) {
      notify({ tone: "bad", title: `删除 ${name} 失败`, detail: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="flex h-full flex-col">
      <div className="px-2 pt-2 pb-1">
        <Button size="sm" variant="outline" className="w-full justify-start gap-2" onClick={() => openNewConv(null)}>
          <PlusIcon className="size-3.5" />
          新建会话
        </Button>
      </div>
      <div className="border-line flex h-7 shrink-0 items-center justify-between border-b pr-2 pl-3">
        <span className="text-muted-foreground text-[11px] font-medium tracking-wide uppercase">环境</span>
        <button
          type="button"
          onClick={() => openAddEnv()}
          title="添加宿主机或容器环境"
          aria-label="添加环境"
          className="text-muted-foreground hover:text-foreground flex size-5 items-center justify-center rounded transition-colors"
        >
          <PlusIcon className="size-4" />
        </button>
      </div>

      {/* 来源筛选：全部 / T3（编排者经 MCP 发起）/ 本地（GUI 直接创建） */}
      {conversations.length > 0 && (
        <div className="border-line mx-2 mb-1 flex h-6 shrink-0 items-center gap-0.5 rounded-md border p-0.5" role="tablist" aria-label="会话来源筛选">
          {SOURCE_FILTERS.map((f) => {
            const active = sourceFilter === f.id;
            return (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSourceFilter(f.id)}
                className={cn(
                  "h-full flex-1 rounded px-2 text-[11px] transition-colors",
                  active ? "bg-surface-3 text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {f.label}
              </button>
            );
          })}
        </div>
      )}

      <div className="pg-scroll-y flex-1 space-y-2 px-2 py-2">
        {bootstrapError && (
          <div className="border-bad/35 bg-bad/10 text-bad rounded-lg border p-2.5 text-xs">
            <div>服务配置加载失败：{bootstrapError}</div>
            <button onClick={reloadBootstrap} className="mt-1 underline">重试</button>
          </div>
        )}

        {envs.data?.error && (
          <div className="border-warn/35 bg-warn/10 text-warn rounded-lg border p-2.5 text-xs">
            环境通道警告：{envs.data.error}
          </div>
        )}

        {envRows.length === 0 && !bootstrapError && (
          <div className="border-line text-muted-foreground rounded-lg border border-dashed p-4 text-center text-xs">
            还没有配置任何执行环境
            <div className="mt-2">
              <Button size="xs" variant="default" onClick={() => openAddEnv()}>
                <PlusIcon className="h-3 w-3" /> 添加第一个环境
              </Button>
            </div>
          </div>
        )}

        {(() => {
          // 同一台主机上的环境通常一起掉线、报同一个错：只在该主机的第一个环境下显示一次
          const seenHostErrors = new Set<string>();
          return ordered.map((row) => {
          const s: EnvStatusView | undefined = row.status;
          const convs = byEnv.get(row.name) ?? [];
          const isActiveTarget = activeConvEnv === row.name;
          const open = expanded[row.name] ?? isActiveTarget;
          const probing = !!probingEnvs[row.name];
          // 连接质量只用四色点：绿=在线且延迟正常，黄=在线但延迟可用/偏慢，红=离线，灰=未探测/探测中
          const tone = s === undefined || probing
            ? "muted"
            : s.ok
              ? s.latencyGrade === "可用" || s.latencyGrade === "偏慢" ? "warn" : "ok"
              : "bad";
          const dotTitle = probing
            ? "连接中…"
            : s === undefined
              ? "未探测"
              : s.ok
                ? `${s.latencyGrade ?? ""}${s.opMs !== undefined ? ` · ${ms(s.opMs)}` : ""}`
                : s.error ?? "离线";
          const cwd = s?.cwd ?? row.cwd;
          const keyChanged = Boolean(s?.error && /密钥已变更|HAS CHANGED/i.test(s.error));
          const needManualTrust = Boolean(s?.error && /尚未信任 host key|not trusted/i.test(s.error));
          const errShort = s && !s.ok && s.error ? shortError(s.error) : "";
          const errKey = `${row.host}:${errShort}`;
          const showBanner = Boolean(errShort) && !seenHostErrors.has(errKey);
          if (showBanner) seenHostErrors.add(errKey);
          const siblings = errShort ? ordered.filter((r) => r.host === row.host && r.status && !r.status.ok).length : 0;
          // 容器环境的显示名是 "主机 ▸ 容器"，拆成 名字 · 主机 两段
          const [namePart, hostPart] = row.label.split(" ▸ ");
          const rowTitle = [
            `${row.label} · ${KIND_LABEL[row.kind]}`,
            describeHost(row),
            cwd ? `cwd ${cwd}` : null,
            dotTitle,
          ].filter(Boolean).join("\n");

          return (
            <div key={row.name} className="group/env">
              <div className="flex h-7 items-center gap-0.5 rounded-md pr-1 hover:bg-surface-2/60">
                <button
                  type="button"
                  onClick={() => toggle(row.name, open)}
                  className="text-muted-foreground/70 hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded transition-colors"
                  title={open ? "收起" : "展开会话"}
                  aria-label={open ? "收起" : "展开会话"}
                >
                  <ChevronRightIcon className={cn("size-4 transition-transform", open && "rotate-90")} />
                </button>

                <button
                  type="button"
                  onClick={() => { setSelectedEnv(row.name); toggle(row.name, open); }}
                  className="flex h-7 min-w-0 flex-1 items-center gap-1.5 text-left"
                  title={rowTitle}
                >
                  <StatusDot tone={tone} live={probing} size="sm" title={dotTitle} />
                  <span className="truncate text-[13px]">
                    <span className={cn("font-medium", isActiveTarget ? "text-foreground" : "text-foreground/85")}>{namePart}</span>
                    {hostPart && <span className="text-muted-foreground font-normal"> · {hostPart}</span>}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => { setExpanded((e) => ({ ...e, [row.name]: true })); openWorkspaceSettings(row.name); }}
                  className="text-muted-foreground hover:bg-surface-3 hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded transition-colors lg:opacity-0 lg:group-hover/env:opacity-100"
                  title="添加目录"
                  aria-label="添加目录"
                >
                  <FolderPlusIcon className="size-3.5" />
                </button>

                <Popover open={menuEnv === row.name} onOpenChange={(o) => setMenuEnv(o ? row.name : null)}>
                  <PopoverTrigger
                    className="text-muted-foreground hover:bg-surface-3 hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded transition-colors lg:opacity-0 lg:group-hover/env:opacity-100"
                    title="环境操作"
                    aria-label="环境操作"
                  >
                    <MoreHorizontalIcon className="size-4" />
                  </PopoverTrigger>
                  <PopoverContent align="end" className="w-40 p-1 text-xs">
                    <button
                      type="button"
                      onClick={() => { setMenuEnv(null); setExpanded((e) => ({ ...e, [row.name]: true })); openWorkspaceSettings(row.name); }}
                      className="hover:bg-surface-2 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left"
                    >
                      <FolderPlusIcon className="size-3.5" />
                      添加目录
                    </button>
                    <button
                      type="button"
                      onClick={() => { setMenuEnv(null); openAddEnv({ edit: row }); }}
                      className="hover:bg-surface-2 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left"
                    >
                      <PencilIcon className="size-3.5" />
                      编辑配置
                    </button>
                    {(row.runtime === "docker" || row.hostType === "ssh") && (
                      <button
                        type="button"
                        onClick={() => void handleDeployEnv(row.name)}
                        disabled={busyAction === `deploy:${row.name}`}
                        className="hover:bg-surface-2 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left"
                      >
                        <UploadCloudIcon className="size-3.5" />
                        部署守护进程
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => void probeEnv(row.name)}
                      disabled={probing}
                      className="hover:bg-surface-2 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left"
                    >
                      <StatusDot tone={tone} size="sm" />
                      重新探测
                    </button>
                    <div className="border-line my-1 border-t" />
                    {confirmDelete === row.name ? (
                      <div className="flex items-center gap-1 px-1 py-1">
                        <button
                          type="button"
                          onClick={() => void handleDeleteEnv(row.name)}
                          disabled={busyAction === `delete:${row.name}`}
                          className="bg-bad/15 text-bad hover:bg-bad/25 flex-1 rounded px-2 py-1 text-center font-medium"
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDelete(null)}
                          className="text-muted-foreground hover:text-foreground rounded px-1.5 py-1"
                        >
                          取消
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDelete(row.name)}
                        className="text-bad hover:bg-bad/10 flex w-full items-center gap-2 rounded px-2 py-1.5 text-left"
                      >
                        <Trash2Icon className="size-3.5" />
                        删除环境
                      </button>
                    )}
                  </PopoverContent>
                </Popover>
              </div>

              {/* 离线：一行 11px 灰红字，同主机同错误只报一次；动作在右侧 */}
              {showBanner && (
                <div className="text-bad/90 flex h-7 items-center gap-2 pr-2 pl-7 text-[11px]">
                  <span className="min-w-0 truncate" title={s?.error}>
                    {errShort}
                    {siblings > 1 && <span className="text-muted-foreground ml-1.5">· 主机 {row.host} 下 {siblings} 个环境离线</span>}
                  </span>
                  <span className="flex-1" />
                  {row.hostType === "ssh" && keyChanged && (
                    <button
                      onClick={() => void handleResetTrustHost(row.host)}
                      disabled={busyAction === `reset-trust:${row.host}`}
                      className="shrink-0 font-medium underline hover:opacity-80 disabled:opacity-40"
                    >
                      重置密钥
                    </button>
                  )}
                  {row.hostType === "ssh" && !keyChanged && needManualTrust && (
                    <button
                      onClick={() => void handleTrustHost(row.host)}
                      disabled={busyAction === `trust-host:${row.host}`}
                      className="shrink-0 font-medium underline hover:opacity-80 disabled:opacity-40"
                    >
                      信任密钥
                    </button>
                  )}
                  <button
                    onClick={() => void probeEnv(row.name)}
                    disabled={probing}
                    className="shrink-0 font-medium underline hover:opacity-80 disabled:opacity-40"
                  >
                    重试
                  </button>
                </div>
              )}

              {/* 手动信任 host key 时的指纹确认（挂在触发它的那个环境下面） */}
              {trustHostState?.host === row.host && (
                <div className="border-warn/35 bg-warn/10 mb-1 ml-6 rounded-md border p-2 text-[11px]">
                  <div className="text-warn font-medium">确认信任 {row.host} 的主机指纹：</div>
                  <pre className="text-muted-foreground mt-1 overflow-x-auto font-mono text-[10px]">
                    {trustHostState.fingerprints.join("\n")}
                  </pre>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Button size="xs" variant="default" onClick={handleConfirmTrustHost} disabled={trustHostState.loading}>
                      {trustHostState.loading ? "写入中…" : "确认信任"}
                    </Button>
                    <Button size="xs" variant="ghost" onClick={() => setTrustHostState(null)}>取消</Button>
                  </div>
                </div>
              )}

              {open && (
                <div className="space-y-px">
                  {(() => {
                    const workspaces = row.workspaces && row.workspaces.length > 0
                      ? row.workspaces
                      : row.cwd
                        ? [{ cwd: row.cwd.replace(/\/+$/, "") || "/", name: row.cwd.split("/").filter(Boolean).pop() || "/", implicit: true }]
                        : [];
                    const norm = (p: string | undefined) => {
                      const v = (p ?? "").trim();
                      if (!v) return "";
                      return v === "/" ? "/" : v.replace(/\/+$/, "") || "/";
                    };
                    const buckets = new Map<string, ConversationMeta[]>();
                    for (const ws of workspaces) buckets.set(ws.cwd, []);
                    const ungrouped: ConversationMeta[] = [];

                    for (const c of convs) {
                      const targetCwd = norm(c.cwd || row.cwd || undefined);
                      const exact = workspaces.find((w) => w.cwd === targetCwd);
                      if (exact) {
                        buckets.get(exact.cwd)!.push(c);
                        continue;
                      }
                      let best: (typeof workspaces)[number] | null = null;
                      for (const w of workspaces) {
                        const prefix = w.cwd === "/" ? "/" : `${w.cwd}/`;
                        if (targetCwd.startsWith(prefix) && (!best || w.cwd.length > best.cwd.length)) {
                          best = w;
                        }
                      }
                      if (best) buckets.get(best.cwd)!.push(c);
                      else ungrouped.push(c);
                    }

                    const multi = workspaces.length > 1;
                    return (
                      <>
                        {workspaces.map((ws) => {
                          const wsConvs = buckets.get(ws.cwd) ?? [];
                          const wsLabel = ws.name || ws.cwd.split("/").filter(Boolean).pop() || "/";
                          return (
                            <div key={ws.cwd} className="space-y-px">
                              <div className="group/ws flex h-7 items-center gap-1.5 rounded-md pr-1 pl-7 hover:bg-surface-2/60">
                                <FolderIcon className="text-muted-foreground/70 size-4 shrink-0" />
                                <button
                                  type="button"
                                  onClick={() => jumpToFiles(row.name, ws.cwd)}
                                  className="text-muted-foreground min-w-0 flex-1 truncate text-left text-[12px] hover:text-foreground"
                                  title={`${ws.cwd} · 点击在文件面板打开${ws.model ? `\n模型: ${ws.model.provider}/${ws.model.modelId}` : ""}`}
                                >
                                  {multi || !ws.implicit ? wsLabel : row.cwd ?? wsLabel}
                                </button>
                                {multi && ws.model?.modelId && (
                                  <span className="bg-surface-3 text-muted-foreground max-w-20 shrink-0 truncate rounded px-1 py-px font-mono text-[9.5px]" title={`${ws.model.provider}/${ws.model.modelId}`}>
                                    {ws.model.modelId}
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openWorkspaceSettings(row.name, ws)}
                                  className="text-muted-foreground hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded opacity-0 group-hover/ws:opacity-100"
                                  title="目录设置（模型 / 思考强度 / 指令）"
                                >
                                  <Settings2Icon className="size-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => openNewConv(row.name, ws.cwd)}
                                  className="text-muted-foreground hover:text-foreground flex size-5 shrink-0 items-center justify-center rounded opacity-0 group-hover/ws:opacity-100"
                                  title={`在 ${wsLabel} 新建会话`}
                                >
                                  <PlusIcon className="size-3.5" />
                                </button>
                              </div>
                              <div className="space-y-px">
                                {wsConvs.map((c) => renderConvRow(c))}
                              </div>
                            </div>
                          );
                        })}

                        {ungrouped.length > 0 && (
                          <div className="space-y-px [&>div]:pl-7">
                            {ungrouped.map((c) => renderConvRow(c))}
                          </div>
                        )}

                        <button
                          type="button"
                          onClick={() => openWorkspaceSettings(row.name)}
                          className="text-muted-foreground/70 hover:bg-surface-2/60 hover:text-foreground flex h-7 w-full items-center gap-1 rounded-md pr-2 pl-7 text-left text-[12px] transition-colors"
                        >
                          <PlusIcon className="size-3.5" />
                          添加目录…
                        </button>
                      </>
                    );
                  })()}
                </div>
              )}
            </div>
          );
          });
        })()}

        {archivedConversations.length > 0 && (
          <div className="border-line/70 space-y-px border-t pt-2">
            <button
              type="button"
              onClick={() => setArchivedOpen((v) => !v)}
              className="text-muted-foreground hover:text-foreground flex h-7 w-full items-center gap-1.5 rounded-md px-1 text-left text-[12px] transition-colors"
            >
              <ChevronRightIcon className={cn("size-4 transition-transform", archivedOpen && "rotate-90")} />
              <ArchiveIcon className="size-3.5" />
              <span>已归档</span>
              <span className="pg-num ml-auto pr-1 text-[11px] tabular-nums text-muted-foreground/70">
                {archivedConversations.length}
              </span>
            </button>

            {archivedOpen && (
              <div className="space-y-px [&>div]:pl-7">
                {[...archivedConversations]
                  .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
                  .map((c) => renderConvRow(c, { isArchived: true, showEnvTag: true }))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
