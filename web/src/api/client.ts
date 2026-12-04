/**
 * REST 客户端（v2）。
 */
import type {
  ApiError, BootstrapResponse, CompactResponse, ConfigureRequest,
  ConfigureResponse, ConversationAsksResponse, CreateConversationResponse, DeployResponse,
  EnvironmentConfig, EnvironmentListResponse, EnvironmentMutationResponse,
  EnvStatusView, EntryView, ExecView, ForkResponse, HostConfig, HostRowView,
  IntercomRosterResponse, IntercomSendResponse, ListDirResponse, LocalSkillInfo, LoginStartResponse, ModelsResponse, PromptTemplate,
  ProviderAuthView, ReadFileResponse, ReadRawFileResponse, ResetResponse, RoleName, SshConfigHost,
  SubmitResponse, TrustScanResponse, UsageStateView, WorkspaceConfig, WorkspaceSkillsResponse, WriteFileResponse,
} from "./types";

export class ApiRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiRequestError";
    this.status = status;
  }
}

export const API_BASE = "";

async function request<T>(method: string, path: string, body?: unknown, opts?: { timeoutMs?: number }): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    ...(opts?.timeoutMs ? { signal: AbortSignal.timeout(opts.timeoutMs) } : {}),
  });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    throw new ApiRequestError(res.status, `响应不是合法 JSON (HTTP ${res.status}): ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    const message = (parsed as ApiError | null)?.error ?? `HTTP ${res.status}`;
    throw new ApiRequestError(res.status, message);
  }
  return parsed as T;
}

const q = (params: Record<string, string | number | undefined | null>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") sp.set(k, String(v));
  }
  const s = sp.toString();
  return s ? `?${s}` : "";
};

export const api = {
  bootstrap: () => request<BootstrapResponse>("GET", "/api/bootstrap"),
  usage: () => request<UsageStateView>("GET", "/api/usage"),
  prompts: () => request<{ prompts: PromptTemplate[] }>("GET", "/api/prompts"),

  // ── Provider / 登录 / 重载 ──
  models: () => request<ModelsResponse>("GET", "/api/models"),
  providers: () => request<{ providers: ProviderAuthView[]; localOnly: boolean }>("GET", "/api/auth/providers"),
  loginStart: (providerId: string, authType?: "oauth" | "api_key") =>
    request<LoginStartResponse>("POST", "/api/auth/login/start", { providerId, authType }),
  loginReply: (loginId: string, value: string) =>
    request<{ ok: boolean }>("POST", `/api/auth/login/${encodeURIComponent(loginId)}/reply`, { value }),
  loginCancel: (loginId: string) =>
    request<{ ok: boolean }>("POST", `/api/auth/login/${encodeURIComponent(loginId)}/cancel`, {}),
  logout: (providerId: string) =>
    request<{ ok: boolean }>("POST", "/api/auth/logout", { providerId }),
  reload: () =>
    request<{ ok: boolean; discoveredExtensions: { label: string }[]; promptsCount: number; errors: string[] }>("POST", "/api/reload", {}),

  // ── 会话 ──
  createConversation: (env: string, opts?: {
    cwd?: string; title?: string; model?: { provider: string; modelId: string }; thinkingLevel?: string;
    /** 角色预设（scout / worker / reviewer），缺省沿用目录默认角色 */
    role?: RoleName;
  }) =>
    request<CreateConversationResponse>("POST", "/api/conversations", { env, ...opts }),
  renameConversation: (conversationId: number, title: string) =>
    request<{ ok: boolean }>("PATCH", `/api/conversations/${conversationId}`, { title }),
  archiveConversation: (conversationId: number, archived: boolean) =>
    request<{ ok: boolean }>("PATCH", `/api/conversations/${conversationId}`, { archived }),
  deleteConversation: (conversationId: number) =>
    request<{ ok: boolean }>("DELETE", `/api/conversations/${conversationId}`),
  loadEntries: (conversationId: number, opts?: { before?: number; limit?: number }) =>
    request<{ ok: boolean; entries: EntryView[]; hasMore: boolean }>("GET", `/api/conversations/${conversationId}/entries${q(opts ?? {})}`),
  sendMessage: (conversationId: number, content: string) =>
    request<SubmitResponse>("POST", `/api/conversations/${conversationId}/messages`, { content }),
  abort: (conversationId: number) =>
    request<{ ok: boolean }>("POST", `/api/conversations/${conversationId}/abort`),
  /** 会话的协作时间线（intercom / ask_teacher / spawn 账本） */
  fetchConversationAsks: (conversationId: number) =>
    request<ConversationAsksResponse>("GET", `/api/conversations/${conversationId}/asks`),

  // ── Intercom 会话间通信 ──
  intercomRoster: (opts?: { env?: string; selfId?: number }) =>
    request<IntercomRosterResponse>("GET", `/api/intercom/roster${q(opts ?? {})}`),
  intercomSend: (params: { fromConversationId?: number; to: string; message: string; delivery?: "followUp" | "steer" | "silent" }) =>
    request<IntercomSendResponse>("POST", "/api/intercom/send", params),
  intercomCancel: (messageId: string) =>
    request<{ ok: boolean; messageId: string; outcome: string; error?: string }>("POST", "/api/intercom/cancel", { messageId }),
  compact: (conversationId: number, instructions?: string) =>
    request<CompactResponse>("POST", `/api/conversations/${conversationId}/compact`, instructions === undefined ? {} : { instructions }),
  reset: (conversationId: number, handoff?: string) =>
    request<ResetResponse>("POST", `/api/conversations/${conversationId}/reset`, handoff === undefined ? {} : { handoff }),
  fork: (conversationId: number, atEntryId?: number) =>
    request<ForkResponse>("POST", `/api/conversations/${conversationId}/fork`, atEntryId === undefined ? {} : { atEntryId }),
  configure: (conversationId: number, change: ConfigureRequest) =>
    request<ConfigureResponse>("POST", `/api/conversations/${conversationId}/configure`, change),
  execInConversation: (
    conversationId: number,
    command: string,
    opts?: { cwd?: string; timeoutSec?: number; includeInContext?: boolean; execId?: string },
  ) =>
    request<ExecView>("POST", `/api/conversations/${conversationId}/exec`, { command, ...opts }),

  // ── 主机与容器发现 ──
  listContainers: (host: string) =>
    request<{ containers: { name: string; id: string; status: string }[] }>("GET", `/api/hosts/${encodeURIComponent(host)}/containers`, undefined, { timeoutMs: 30_000 }),
  sshConfigHosts: () =>
    request<{ ok: boolean; configFile: string; hosts: SshConfigHost[] }>("GET", "/api/ssh/config-hosts"),
  hosts: () => request<{ hosts: HostRowView[]; localOnly: boolean }>("GET", "/api/hosts"),
  saveHost: (name: string, config: HostConfig) =>
    request<{ ok: boolean; name: string; hosts: HostRowView[] }>("POST", "/api/hosts", { name, ...config }),
  deleteHost: (name: string) =>
    request<{ ok: boolean }>("DELETE", `/api/hosts/${encodeURIComponent(name)}`),
  trustHost: (name: string, lines?: string[]) =>
    request<TrustScanResponse>("POST", `/api/hosts/${encodeURIComponent(name)}/trust`,
      lines === undefined ? {} : { lines }, { timeoutMs: 60_000 }),
  resetTrustHost: (name: string) =>
    request<{ ok: boolean; reset: boolean }>("POST", `/api/hosts/${encodeURIComponent(name)}/trust`, { reset: true }, { timeoutMs: 20_000 }),

  // ── 环境管理 ──
  environments: () => request<EnvironmentListResponse>("GET", "/api/environments"),
  saveEnvironment: (name: string, config: EnvironmentConfig & { probe?: boolean; hostName?: string }) =>
    request<EnvironmentMutationResponse>("POST", "/api/environments", { name, ...config }),
  deleteEnvironment: (name: string) =>
    request<EnvironmentMutationResponse>("DELETE", `/api/environments/${encodeURIComponent(name)}`),
  trustEnvironment: (name: string, lines?: string[]) =>
    request<TrustScanResponse>("POST", `/api/environments/${encodeURIComponent(name)}/trust`,
      lines === undefined ? {} : { lines }, { timeoutMs: 60_000 }),
  deployEnvironment: (name: string) =>
    request<DeployResponse>("POST", `/api/environments/${encodeURIComponent(name)}/deploy`, undefined, { timeoutMs: 200_000 }),
  probeEnvironment: (name: string) =>
    request<EnvStatusView>("POST", `/api/environments/${encodeURIComponent(name)}/probe`, undefined, { timeoutMs: 30_000 }),
  probeAllEnvironments: () =>
    request<{ ok: boolean; envs: EnvStatusView[] }>("POST", "/api/environments/probe", undefined, { timeoutMs: 60_000 }),

  // ── 目录与 Skills ──
  localSkills: () => request<{ skills: LocalSkillInfo[] }>("GET", "/api/skills/local"),
  saveWorkspace: (env: string, ws: WorkspaceConfig & { applyToOpen?: boolean; createIfMissing?: boolean }) =>
    request<{ ok: boolean; workspace: WorkspaceConfig; workspaces: WorkspaceConfig[]; environments: EnvironmentListResponse["environments"] }>(
      "POST", `/api/environments/${encodeURIComponent(env)}/workspaces`, ws,
    ),
  deleteWorkspace: (env: string, cwd: string) =>
    request<{ ok: boolean; workspaces: WorkspaceConfig[]; environments: EnvironmentListResponse["environments"] }>(
      "DELETE", `/api/environments/${encodeURIComponent(env)}/workspaces${q({ cwd })}`,
    ),
  workspaceSkills: (env: string, cwd: string, refresh = false) =>
    request<WorkspaceSkillsResponse>(
      "GET", `/api/environments/${encodeURIComponent(env)}/workspace-skills${q({ cwd, refresh: refresh ? 1 : undefined })}`,
      undefined, { timeoutMs: 25_000 },
    ),
  installWorkspaceSkill: (env: string, params: { cwd: string; name: string; fromLocal?: string; content?: string }) =>
    request<{ ok: boolean; name: string; path: string }>(
      "POST", `/api/environments/${encodeURIComponent(env)}/workspace-skills/install`, params, { timeoutMs: 45_000 },
    ),
  removeWorkspaceSkill: (env: string, cwd: string, skill: string) =>
    request<{ ok: boolean; removed: boolean }>(
      "DELETE", `/api/environments/${encodeURIComponent(env)}/workspace-skills${q({ cwd, skill })}`, undefined, { timeoutMs: 20_000 },
    ),

  // ── 远端文件系统 & git ──
  listDir: (env: string, path?: string) =>
    request<ListDirResponse>("GET", `/api/fs/${encodeURIComponent(env)}/list${q({ path })}`),
  readFile: (env: string, path: string, maxLines?: number) =>
    request<ReadFileResponse>("GET", `/api/fs/${encodeURIComponent(env)}/read${q({ path, maxLines })}`),
  readFileRaw: (env: string, path: string) =>
    request<ReadRawFileResponse>("GET", `/api/fs/${encodeURIComponent(env)}/read${q({ path, raw: 1 })}`),
  writeFile: (
    env: string,
    params: {
      path: string;
      content: string;
      createOnly?: boolean;
      createParents?: boolean;
      expectedSha256?: string;
    },
  ) =>
    request<WriteFileResponse>("POST", `/api/fs/${encodeURIComponent(env)}/write`, params, { timeoutMs: 30_000 }),
  gitStatus: (env: string, cwd?: string) =>
    request<ExecView>("GET", `/api/git/${encodeURIComponent(env)}/status${q({ cwd })}`),
  gitDiff: (env: string, opts?: { cwd?: string; file?: string; mode?: "stat" | "numstat" | "patch" }) =>
    request<ExecView>("GET", `/api/git/${encodeURIComponent(env)}/diff${q(opts ?? {})}`),
  gitLog: (env: string, opts?: { cwd?: string; limit?: number }) =>
    request<ExecView>("GET", `/api/git/${encodeURIComponent(env)}/log${q(opts ?? {})}`),
};
