/**
 * 全局应用状态（v2：单连接 WebSocket + Host/Env 拓扑 + 原生 Pi Pickers + 分屏）。
 */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState,
  type ReactNode,
} from "react";
import { api, ApiRequestError } from "@/api/client";
import { useWsChannel, type ChannelState, type WsStatus } from "@/api/ws";
import type {
  BootstrapResponse, ConversationMeta, EnvironmentRowView,
  EnvsSnapshot, EnvStatusView, ExecEntryData, ExecView, HostRowView, LocalSkillInfo, ModelsResponse,
  PromptTemplate, RoleName,
  WorkspaceConfig,
} from "@/api/types";
import { convStore } from "./conv-store";

export type DockPanel = "files";
export type ActivePicker = null | "login" | "model" | "thinking" | "resume";

const VALID_DOCKS = new Set<DockPanel>(["files"]);

export interface EnvRow {
  name: string;
  label: string;
  host: string;
  hostType: "local" | "ssh";
  runtime: "host" | "docker";
  kind: EnvironmentRowView["kind"];
  cwd: string | null;
  description?: string | null;
  fsGroup?: string | null;
  readOnly?: boolean;
  inspectAllowPrefixes?: string[];
  workspaces?: WorkspaceConfig[];
  config?: EnvironmentRowView["config"];
  status?: EnvStatusView;
}

export type NoticeTone = "ok" | "bad" | "warn" | "brand" | "peer";

export interface Notice {
  id: string;
  tone: NoticeTone;
  title: string;
  detail?: string;
  ttl?: number;
}

export interface PendingExec extends ExecEntryData {
  conversationId: number;
  entryId?: number | null;
}

export interface ResetRequest {
  conversationId: number;
  envLabel: string;
  handoff?: string;
}

export type FilesMode = "files" | "git" | "skills" | "asks";

interface AppStore {
  bootstrap: BootstrapResponse | null;
  bootstrapError: string | null;
  reloadBootstrap: () => void;

  // ── 模型 / Provider / Prompt 模板 ──
  models: ModelsResponse | null;
  modelsError: string | null;
  modelsLoadedAt: number | null;
  reloadModels: () => void;
  reloadAll: () => Promise<void>;
  prompts: PromptTemplate[];
  localSkills: LocalSkillInfo[];
  modelOverrides: Record<number, { provider: string; modelId: string }>;
  setModelOverride: (conversationId: number, provider: string, modelId: string) => void;
  thinkingOverrides: Record<number, string>;
  setThinkingOverride: (conversationId: number, level: string) => void;

  // ── 瞬时提示 ──
  notices: Notice[];
  notify: (n: Omit<Notice, "id">) => void;
  dismissNotice: (id: string) => void;

  // ── 聊天内联命令执行占位（落库前实时展示）──
  pendingExecs: PendingExec[];
  startPendingExec: (e: { execId: string; conversationId: number; command: string; includeInContext: boolean }) => void;
  finishPendingExec: (execId: string, result: ExecView) => void;
  prunePendingExecs: (conversationId: number, committedExecIds: Set<string>, committedEntryIds: Set<number>) => void;

  // ── /reset & /help ──
  resetRequest: ResetRequest | null;
  requestReset: (r: ResetRequest) => void;
  cancelReset: () => void;
  runReset: (handoffOverride?: string) => Promise<void>;
  resetting: boolean;
  helpOpen: boolean;
  setHelpOpen: (open: boolean) => void;

  // ── 原生 Pi 风格键盘 Picker ──
  activePicker: ActivePicker;
  pickerLoginProvider: string | null;
  openPicker: (p: ActivePicker, opts?: { loginProvider?: string; refocus?: () => void }) => void;
  closePicker: () => void;

  // ── 文件面板 ──
  filesMode: FilesMode;
  setFilesMode: (m: FilesMode) => void;
  openFilesGit: () => void;
  /** 让文件面板跳到某个环境 + 目录（左栏点目录用），Dock 自动展开 */
  filesJump: { env: string; cwd: string; n: number } | null;
  jumpToFiles: (env: string, cwd: string) => void;

  // ── 主机与环境 ──
  hostRows: HostRowView[];
  envs: ChannelState<EnvsSnapshot>;
  envRows: EnvRow[];
  envByName: (name: string | undefined) => EnvRow | undefined;
  envLabel: (name: string | undefined) => string;
  selectedEnv: string | null;
  setSelectedEnv: (name: string | null) => void;
  probingEnvs: Record<string, true>;
  probeEnv: (name: string) => Promise<void>;
  probeAllEnvs: () => Promise<void>;

  // ── 会话 ──
  conversations: ConversationMeta[];
  archivedConversations: ConversationMeta[];
  // ── 导航：没有标签，左栏就是导航；当前会话 + 可选的右侧分屏 ──
  activeConvId: number | null;
  splitConvId: number | null;
  /** 切走时仍在运行的会话：保持数据流，侧栏显示运行中 */
  backgroundConvIds: number[];
  setSplitConvId: (id: number | null) => void;
  openConversation: (meta: { conversationId: number; env: string; title?: string; cwd?: string }, opts?: { split?: boolean }) => void;
  closeConversation: (conversationId: number) => void;
  renameConversationTitle: (conversationId: number, title: string) => Promise<void>;
  /** 服务端自动起名后同步到侧栏（不发 PATCH） */
  applyAutoTitle: (conversationId: number, title: string) => void;
  archiveConversation: (conversationId: number, archived: boolean) => Promise<void>;
  deleteConversation: (conversationId: number) => Promise<void>;
  createConversation: (env: string, cwd?: string, title?: string, role?: RoleName) => Promise<number | null>;
  createError: string | null;
  creating: boolean;

  // ── 布局 ──
  dock: DockPanel;
  setDock: (p: DockPanel) => void;
  dockOpen: boolean;
  setDockOpen: (open: boolean) => void;
  railOpen: boolean;
  setRailOpen: (open: boolean) => void;

  // ── 弹窗 ──
  newConvOpen: boolean;
  setNewConvOpen: (open: boolean) => void;
  newConvEnv: string | null;
  newConvCwd: string | null;
  openNewConv: (env?: string | null, cwd?: string | null) => void;
  addEnvOpen: boolean;
  setAddEnvOpen: (open: boolean) => void;
  editEnvTarget: EnvRow | null;
  addEnvInitialHost: string | null;
  openAddEnv: (opts?: { edit?: EnvRow; hostName?: string }) => void;
  workspaceModalTarget: { env: string; workspace?: WorkspaceConfig } | null;
  openWorkspaceSettings: (env: string, workspace?: WorkspaceConfig) => void;
  closeWorkspaceSettings: () => void;
  intercomOpen: boolean;
  setIntercomOpen: (open: boolean) => void;
  openIntercom: () => void;
  closeIntercom: () => void;

  globalStatus: WsStatus;
}

const Ctx = createContext<AppStore | null>(null);

const ACTIVE_KEY = "pi-foreman:active-conv";
const DOCK_KEY = "pi-foreman:dock";
const DOCK_OPEN_KEY = "pi-foreman:dock-open";

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* ignore */ }
}

function describeError(e: unknown): string {
  if (e instanceof ApiRequestError) return e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}

export function AppStoreProvider({ children }: { children: ReactNode }) {
  const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
  const [bootstrapError, setBootstrapError] = useState<string | null>(null);
  const [bootstrapNonce, setBootstrapNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api.bootstrap().then(
      (data) => { if (!cancelled) { setBootstrap(data); setBootstrapError(null); } },
      (e: unknown) => { if (!cancelled) setBootstrapError(describeError(e)); },
    );
    return () => { cancelled = true; };
  }, [bootstrapNonce]);

  const reloadBootstrap = useCallback(() => setBootstrapNonce((n) => n + 1), []);

  // ── 提示栈 ─────────────────────────────────────────────────────────────
  const [notices, setNotices] = useState<Notice[]>([]);
  const dismissNotice = useCallback((id: string) => {
    setNotices((prev) => prev.filter((n) => n.id !== id));
  }, []);
  const notify = useCallback((n: Omit<Notice, "id">) => {
    const id = `n-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setNotices((prev) => [...prev.slice(-4), { ...n, id }]);
    const ttl = n.ttl ?? (n.tone === "ok" || n.tone === "brand" ? 4500 : 8000);
    setTimeout(() => { setNotices((prev) => prev.filter((x) => x.id !== id)); }, ttl);
  }, []);

  // ── 模型 / Provider / Prompts ──────────────────────────────────────────
  const [models, setModels] = useState<ModelsResponse | null>(null);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const [modelsLoadedAt, setModelsLoadedAt] = useState<number | null>(null);
  const [modelsNonce, setModelsNonce] = useState(0);
  const modelsWs = useWsChannel<ModelsResponse>("models");

  useEffect(() => {
    let cancelled = false;
    api.models().then(
      (data) => { if (!cancelled) { setModels(data); setModelsError(null); setModelsLoadedAt(Date.now()); } },
      (e: unknown) => { if (!cancelled) setModelsError(describeError(e)); },
    );
    return () => { cancelled = true; };
  }, [modelsNonce]);

  useEffect(() => {
    if (modelsWs.data) {
      setModels(modelsWs.data);
      setModelsError(null);
      setModelsLoadedAt(Date.now());
    }
  }, [modelsWs.data]);

  const reloadModels = useCallback(() => setModelsNonce((n) => n + 1), []);

  const reloadAll = useCallback(async () => {
    const r = await api.reload();
    reloadModels();
    reloadBootstrap();
    notify({
      tone: r.errors.length ? "warn" : "ok",
      title: "已热重载 Pi 扩展与配置",
      detail: `扩展 ${r.discoveredExtensions.length} 个 · 模板 ${r.promptsCount} 个${r.errors.length ? ` · 警告: ${r.errors[0]}` : ""}`,
    });
  }, [notify, reloadBootstrap, reloadModels]);

  const prompts = bootstrap?.prompts ?? [];

  const [modelOverrides, setModelOverrides] = useState<Record<number, { provider: string; modelId: string }>>({});
  const setModelOverride = useCallback((conversationId: number, provider: string, modelId: string) => {
    setModelOverrides((prev) => ({ ...prev, [conversationId]: { provider, modelId } }));
  }, []);

  const [thinkingOverrides, setThinkingOverrides] = useState<Record<number, string>>({});
  const setThinkingOverride = useCallback((conversationId: number, level: string) => {
    setThinkingOverrides((prev) => ({ ...prev, [conversationId]: level }));
  }, []);

  // ── 聊天内联命令执行占位 ─────────────────────────────────────────────────
  const [pendingExecs, setPendingExecs] = useState<PendingExec[]>([]);
  const startPendingExec = useCallback((e: {
    execId: string; conversationId: number; command: string; includeInContext: boolean;
  }) => {
    setPendingExecs((prev) => [
      ...prev.slice(-39),
      {
        execId: e.execId,
        conversationId: e.conversationId,
        command: e.command,
        includeInContext: e.includeInContext,
        ok: true,
        output: "",
        at: Date.now(),
        running: true,
      },
    ]);
  }, []);
  const finishPendingExec = useCallback((execId: string, result: ExecView) => {
    setPendingExecs((prev) => prev.map((p) => {
      if (p.execId !== execId) return p;
      return {
        ...p,
        ok: result.ok,
        exitCode: result.exitCode ?? null,
        output: result.output,
        truncated: result.truncated,
        spillPath: result.spillPath,
        error: result.error,
        cwd: result.cwd ?? p.cwd,
        durationMs: result.durationMs,
        entryId: result.entryId ?? null,
        queued: result.queued,
        running: false,
      };
    }));
  }, []);
  const prunePendingExecs = useCallback((
    conversationId: number,
    committedExecIds: Set<string>,
    committedEntryIds: Set<number>,
  ) => {
    setPendingExecs((prev) => {
      const next = prev.filter((p) => {
        if (p.conversationId !== conversationId) return true;
        if (p.running) return true;
        if (committedExecIds.has(p.execId)) return false;
        if (p.entryId !== undefined && p.entryId !== null && committedEntryIds.has(p.entryId)) return false;
        return true;
      });
      return next.length === prev.length ? prev : next;
    });
  }, []);

  // ── /help /reset /Pickers ────────────────────────────────────────────────
  const [helpOpen, setHelpOpen] = useState(false);
  const [filesMode, setFilesMode] = useState<FilesMode>("files");
  const [resetRequest, setResetRequest] = useState<ResetRequest | null>(null);
  const [resetting, setResetting] = useState(false);

  const requestReset = useCallback((r: ResetRequest) => setResetRequest(r), []);
  const cancelReset = useCallback(() => setResetRequest(null), []);
  const runReset = useCallback(async (handoffOverride?: string) => {
    const req = resetRequest;
    if (!req) return;
    const handoff = handoffOverride !== undefined ? handoffOverride.trim() : (req.handoff ?? "").trim();
    setResetting(true);
    try {
      const res = await api.reset(req.conversationId, handoff || undefined);
      if (res.ok) {
        notify({
          tone: "ok",
          title: `会话 #${req.conversationId} 上下文已清空`,
          detail: handoff ? "已把交接摘要作为新起点。" : "模型现在看不到之前的对话。",
        });
      }
      setResetRequest(null);
    } catch (e) {
      notify({ tone: "bad", title: "重置失败", detail: describeError(e) });
    } finally {
      setResetting(false);
    }
  }, [resetRequest, notify]);

  const [activePicker, setActivePicker] = useState<ActivePicker>(null);
  const [pickerLoginProvider, setPickerLoginProvider] = useState<string | null>(null);
  const pickerRefocusRef = useRef<(() => void) | undefined>(undefined);

  const openPicker = useCallback((p: ActivePicker, opts?: { loginProvider?: string; refocus?: () => void }) => {
    setPickerLoginProvider(opts?.loginProvider ?? null);
    pickerRefocusRef.current = opts?.refocus;
    setActivePicker(p);
  }, []);

  const closePicker = useCallback(() => {
    setActivePicker(null);
    setPickerLoginProvider(null);
    const fn = pickerRefocusRef.current;
    pickerRefocusRef.current = undefined;
    if (fn) setTimeout(fn, 0);
  }, []);

  // ── 单连接 WebSocket 多路频道 ─────────────────────────────────────────────
  const envs = useWsChannel<EnvsSnapshot>("envs");

  // ── 主机与环境 ───────────────────────────────────────────────────────────
  const hostRows = useMemo(() => bootstrap?.hosts ?? [], [bootstrap?.hosts]);

  const envRows = useMemo<EnvRow[]>(() => {
    const live = new Map<string, EnvStatusView>();
    for (const s of bootstrap?.envStatus ?? []) live.set(s.name, s);
    for (const s of envs.data?.envs ?? []) live.set(s.name, s);

    const configured = bootstrap?.environments ?? [];
    if (configured.length > 0) {
      return configured.map((e) => ({
        name: e.name,
        label: e.label,
        host: e.host,
        hostType: e.hostType,
        runtime: e.runtime,
        kind: e.kind,
        cwd: e.cwd,
        description: e.description,
        fsGroup: e.fsGroup,
        readOnly: e.readOnly,
        inspectAllowPrefixes: e.inspectAllowPrefixes,
        workspaces: e.workspaces,
        config: e.config,
        ...(live.has(e.name) ? { status: live.get(e.name) } : {}),
      }));
    }
    return [...live.values()].map((s) => ({
      name: s.name,
      label: s.label,
      host: s.host ?? s.name,
      hostType: s.hostType ?? "ssh",
      runtime: s.runtime ?? "host",
      kind: s.kind,
      cwd: s.cwd ?? null,
      status: s,
    }));
  }, [bootstrap, envs.data]);

  const envByName = useCallback(
    (name: string | undefined) => (name ? envRows.find((e) => e.name === name) : undefined),
    [envRows],
  );
  const envLabel = useCallback(
    (name: string | undefined) => envByName(name)?.label ?? name ?? "—",
    [envByName],
  );

  const [selectedEnv, setSelectedEnv] = useState<string | null>(null);
  const [probingEnvs, setProbingEnvs] = useState<Record<string, true>>({});

  const probeEnv = useCallback(async (name: string) => {
    setProbingEnvs((prev) => ({ ...prev, [name]: true }));
    try {
      await api.probeEnvironment(name);
      reloadBootstrap();
    } catch (e) {
      notify({ tone: "bad", title: `${name} 探测失败`, detail: describeError(e) });
    } finally {
      setProbingEnvs((prev) => {
        const next = { ...prev };
        delete next[name];
        return next;
      });
    }
  }, [notify, reloadBootstrap]);

  const probeAllEnvs = useCallback(async () => {
    setProbingEnvs((prev) => {
      const next = { ...prev };
      for (const e of envRows) next[e.name] = true;
      return next;
    });
    try {
      await api.probeAllEnvironments();
      reloadBootstrap();
    } catch (e) {
      notify({ tone: "bad", title: "探测失败", detail: describeError(e) });
    } finally {
      setProbingEnvs({});
    }
  }, [envRows, notify, reloadBootstrap]);

  // ── 会话与标签 ───────────────────────────────────────────────────────────
  const [extraConvs, setExtraConvs] = useState<ConversationMeta[]>([]);
  const [convOverrides, setConvOverrides] = useState<
    Record<number, { archived?: boolean; deleted?: true; title?: string; named?: boolean }>
  >({});
  const allConversations = useMemo<ConversationMeta[]>(() => {
    const base = bootstrap?.conversations ?? [];
    const known = new Set(base.map((c) => c.conversationId));
    return [...base, ...extraConvs.filter((c) => !known.has(c.conversationId))]
      .filter((c) => !convOverrides[c.conversationId]?.deleted)
      .map((c) => {
        const ov = convOverrides[c.conversationId];
        if (!ov) return c;
        return {
          ...c,
          ...(ov.archived !== undefined ? { archived: ov.archived } : {}),
          ...(ov.title !== undefined ? { title: ov.title } : {}),
          ...(ov.named !== undefined ? { named: ov.named } : {}),
        };
      });
  }, [bootstrap, extraConvs, convOverrides]);
  const conversations = useMemo(
    () => allConversations.filter((c) => !c.archived),
    [allConversations],
  );
  const archivedConversations = useMemo(
    () => allConversations.filter((c) => Boolean(c.archived)),
    [allConversations],
  );

  const [activeConvId, setActiveConvId] = useState<number | null>(() => load<number | null>(ACTIVE_KEY, null));
  const [splitConvId, setSplitConvId] = useState<number | null>(null);
  const [backgroundConvIds, setBackgroundConvIds] = useState<number[]>([]);
  const activeRef = useRef(activeConvId);
  useEffect(() => { activeRef.current = activeConvId; }, [activeConvId]);
  const conversationsRef = useRef(conversations);
  useEffect(() => { conversationsRef.current = conversations; }, [conversations]);
  useEffect(() => { save(ACTIVE_KEY, activeConvId); }, [activeConvId]);

  // 切走的会话如果还在跑，留着它的流（侧栏显示运行中）；跑完就撤
  useEffect(() => {
    const prune = () => {
      setBackgroundConvIds((prev) => {
        const next = prev.filter((id) => {
          if (id === activeRef.current) return false;
          const snap = convStore.get(id);
          return !snap.data || snap.data.run.running;
        });
        return next.length === prev.length ? prev : next;
      });
    };
    return convStore.subscribeGlobal(prune);
  }, []);

  const openConversation = useCallback(
    (meta: { conversationId: number; env: string; title?: string; cwd?: string }, opts?: { split?: boolean }) => {
      if (opts?.split) {
        setSplitConvId(meta.conversationId);
        return;
      }
      const prev = activeRef.current;
      if (prev !== null && prev !== meta.conversationId && convStore.get(prev).data?.run.running) {
        setBackgroundConvIds((ids) => (ids.includes(prev) ? ids : [...ids, prev]));
      }
      setSplitConvId((cur) => (cur === meta.conversationId ? null : cur));
      setActiveConvId(meta.conversationId);
    },
    [],
  );

  const closeConversation = useCallback((conversationId: number) => {
    convStore.delete(conversationId);
    setBackgroundConvIds((ids) => ids.filter((id) => id !== conversationId));
    setSplitConvId((cur) => (cur === conversationId ? null : cur));
    setActiveConvId((cur) => {
      if (cur !== conversationId) return cur;
      // 关掉当前的 → 退到最近的另一个会话（没有就空着）
      const rest = conversationsRef.current
        .filter((c) => c.conversationId !== conversationId && !c.archived)
        .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      return rest[0]?.conversationId ?? null;
    });
  }, []);

  const applyAutoTitle = useCallback((conversationId: number, title: string) => {
    setExtraConvs((prev) => prev.map((c) => (c.conversationId === conversationId ? { ...c, title } : c)));
    reloadBootstrap();
  }, [reloadBootstrap]);

  const renameConversationTitle = useCallback(async (conversationId: number, title: string) => {
    const clean = title.trim();
    if (!clean) return;
    await api.renameConversation(conversationId, clean);
    setExtraConvs((prev) => prev.map((c) => (c.conversationId === conversationId ? { ...c, title: clean, named: true } : c)));
    setConvOverrides((prev) => ({
      ...prev,
      [conversationId]: { ...prev[conversationId], title: clean, named: true },
    }));
    reloadBootstrap();
  }, [reloadBootstrap]);

  const archiveConversation = useCallback(async (conversationId: number, archived: boolean) => {
    await api.archiveConversation(conversationId, archived);
    setConvOverrides((prev) => ({
      ...prev,
      [conversationId]: { ...prev[conversationId], archived },
    }));
    if (archived) closeConversation(conversationId);
    reloadBootstrap();
    notify({
      tone: "ok",
      title: archived ? `已归档会话 #${conversationId}` : `已恢复会话 #${conversationId}`,
    });
  }, [closeConversation, notify, reloadBootstrap]);

  const deleteConversation = useCallback(async (conversationId: number) => {
    await api.deleteConversation(conversationId);
    setConvOverrides((prev) => ({
      ...prev,
      [conversationId]: { ...prev[conversationId], deleted: true },
    }));
    setExtraConvs((prev) => prev.filter((c) => c.conversationId !== conversationId));
    closeConversation(conversationId);
    reloadBootstrap();
    notify({ tone: "ok", title: `已删除会话 #${conversationId}` });
  }, [closeConversation, notify, reloadBootstrap]);

  // ── 新建会话 ─────────────────────────────────────────────────────────────
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const createConversation = useCallback(
    async (env: string, cwd?: string, title?: string, role?: RoleName) => {
      setCreating(true);
      setCreateError(null);
      try {
        const created = await api.createConversation(env, {
          ...(cwd ? { cwd } : {}),
          ...(title?.trim() ? { title: title.trim() } : {}),
          ...(role ? { role } : {}),
        });
        // 标题用服务端的默认值（env:cwd），首条消息会被自动起名
        setExtraConvs((prev) => [...prev, {
          conversationId: created.conversationId,
          env: created.env,
          cwd: created.cwd ?? undefined,
          title: created.title,
          ...(created.named ? { named: true } : {}),
          ...(created.role ? { role: created.role } : {}),
          createdAt: Date.now(),
        }]);
        openConversation({ conversationId: created.conversationId, env: created.env, cwd: created.cwd ?? undefined });
        return created.conversationId;
      } catch (e) {
        setCreateError(describeError(e));
        return null;
      } finally {
        setCreating(false);
      }
    },
    [openConversation],
  );

  // ── 布局与弹窗 ───────────────────────────────────────────────────────────
  const [dock, setDockState] = useState<DockPanel>(() => {
    const saved = load<string>(DOCK_KEY, "files");
    return VALID_DOCKS.has(saved as DockPanel) ? (saved as DockPanel) : "files";
  });
  const [dockOpen, setDockOpenState] = useState<boolean>(() => load<boolean>(DOCK_OPEN_KEY, false));
  const [railOpen, setRailOpen] = useState(true);

  const setDockOpen = useCallback((open: boolean) => {
    setDockOpenState(open);
    save(DOCK_OPEN_KEY, open);
  }, []);

  const setDock = useCallback((p: DockPanel) => {
    setDockState(p);
    save(DOCK_KEY, p);
    setDockOpen(true);
  }, [setDockOpen]);

  const [filesJump, setFilesJump] = useState<{ env: string; cwd: string; n: number } | null>(null);
  const jumpToFiles = useCallback((env: string, cwd: string) => {
    setFilesMode("files");
    setFilesJump((j) => ({ env, cwd, n: (j?.n ?? 0) + 1 }));
    setDockOpen(true);
  }, [setDockOpen]);

  const openFilesGit = useCallback(() => {
    setFilesMode("git");
    setDockState("files");
    save(DOCK_KEY, "files");
    setDockOpen(true);
  }, [setDockOpen]);

  const [newConvOpen, setNewConvOpen] = useState(false);
  const [newConvEnv, setNewConvEnv] = useState<string | null>(null);
  const [newConvCwd, setNewConvCwd] = useState<string | null>(null);
  const [addEnvOpen, setAddEnvOpen] = useState(false);
  const [editEnvTarget, setEditEnvTarget] = useState<EnvRow | null>(null);
  const [addEnvInitialHost, setAddEnvInitialHost] = useState<string | null>(null);
  const [workspaceModalTarget, setWorkspaceModalTarget] = useState<{ env: string; workspace?: WorkspaceConfig } | null>(null);
  const [intercomOpen, setIntercomOpen] = useState(false);

  const openNewConv = useCallback((env?: string | null, cwd?: string | null) => {
    setNewConvEnv(env ?? null);
    setNewConvCwd(cwd ?? null);
    setNewConvOpen(true);
  }, []);

  const openAddEnv = useCallback((opts?: { edit?: EnvRow; hostName?: string }) => {
    setEditEnvTarget(opts?.edit ?? null);
    setAddEnvInitialHost(opts?.hostName ?? null);
    setAddEnvOpen(true);
  }, []);

  const openWorkspaceSettings = useCallback((env: string, workspace?: WorkspaceConfig) => {
    setWorkspaceModalTarget({ env, workspace });
  }, []);

  const closeWorkspaceSettings = useCallback(() => {
    setWorkspaceModalTarget(null);
  }, []);

  const openIntercom = useCallback(() => setIntercomOpen(true), []);
  const closeIntercom = useCallback(() => setIntercomOpen(false), []);

  const globalStatus = envs.status;

  const localSkills = useMemo(() => bootstrap?.localSkills ?? [], [bootstrap?.localSkills]);

  const value = useMemo<AppStore>(() => ({
    bootstrap, bootstrapError, reloadBootstrap,
    models, modelsError, modelsLoadedAt, reloadModels, reloadAll, prompts, localSkills,
    modelOverrides, setModelOverride, thinkingOverrides, setThinkingOverride,
    notices, notify, dismissNotice,
    pendingExecs, startPendingExec, finishPendingExec, prunePendingExecs,
    resetRequest, requestReset, cancelReset, runReset, resetting,
    helpOpen, setHelpOpen,
    activePicker, pickerLoginProvider, openPicker, closePicker,
    filesMode, setFilesMode, openFilesGit, filesJump, jumpToFiles,
    hostRows, envs, envRows, envByName, envLabel, selectedEnv, setSelectedEnv,
    probingEnvs, probeEnv, probeAllEnvs,
    conversations, archivedConversations, activeConvId, splitConvId, backgroundConvIds, setSplitConvId,
    openConversation, closeConversation, renameConversationTitle, applyAutoTitle, archiveConversation, deleteConversation,
    createConversation, createError, creating,
    dock, setDock, dockOpen, setDockOpen, railOpen, setRailOpen,
    newConvOpen, setNewConvOpen, newConvEnv, newConvCwd, openNewConv,
    addEnvOpen, setAddEnvOpen, editEnvTarget, addEnvInitialHost, openAddEnv,
    workspaceModalTarget, openWorkspaceSettings, closeWorkspaceSettings,
    intercomOpen, setIntercomOpen, openIntercom, closeIntercom,
    globalStatus,
  }), [
    bootstrap, bootstrapError, reloadBootstrap,
    models, modelsError, modelsLoadedAt, reloadModels, reloadAll, prompts, localSkills,
    modelOverrides, setModelOverride, thinkingOverrides, setThinkingOverride,
    notices, notify, dismissNotice,
    pendingExecs, startPendingExec, finishPendingExec, prunePendingExecs,
    resetRequest, requestReset, cancelReset, runReset, resetting,
    helpOpen, activePicker, pickerLoginProvider, openPicker, closePicker,
    filesMode, openFilesGit, filesJump, jumpToFiles,
    hostRows, envs, envRows, envByName, envLabel, selectedEnv,
    probingEnvs, probeEnv, probeAllEnvs,
    conversations, archivedConversations, activeConvId, splitConvId, backgroundConvIds,
    openConversation, closeConversation, renameConversationTitle, applyAutoTitle, archiveConversation, deleteConversation,
    createConversation, createError, creating,
    dock, setDock, dockOpen, setDockOpen, railOpen,
    newConvOpen, newConvEnv, newConvCwd, openNewConv,
    addEnvOpen, editEnvTarget, addEnvInitialHost, openAddEnv,
    workspaceModalTarget, openWorkspaceSettings, closeWorkspaceSettings,
    intercomOpen, openIntercom, closeIntercom,
    globalStatus,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useApp(): AppStore {
  const v = useContext(Ctx);
  if (!v) throw new Error("useApp 必须在 AppStoreProvider 内调用");
  return v;
}
