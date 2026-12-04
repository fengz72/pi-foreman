/**
 * 服务端 DTO 契约（v2）。
 */

// ── 会话条目 ────────────────────────────────────────────────────────────────

export type EntryKind = "user" | "assistant" | "toolResult" | "system" | "reset" | "compaction" | "exec" | "intercom" | "other";

export type IntercomMode = "ask" | "followUp" | "steer" | "silent";

export interface IntercomEntryData {
  messageId?: string;
  mode: IntercomMode;
  fromConversationId?: number;
  fromEnv?: string;
  fromTitle?: string;
  toConversationId?: number;
  toEnv?: string;
  toTitle?: string;
  body?: string;
  sentAt?: number;
}

export interface ToolCallView {
  id: string;
  name: string;
  args: Record<string, unknown>;
  argsError?: string;
  namespace?: string;
}

export interface DiffView {
  text: string;
  patch: string;
  firstChangedLine?: number;
  lineCount: number;
}

export interface ToolResultView {
  callId: string;
  name: string;
  isError: boolean;
  text: string;
  durationMs?: number;
  diff?: DiffView;
  details?: unknown;
}

export interface EntryView {
  id: number;
  kind: EntryKind;
  rawKind: string;
  conversationId: number;
  at?: number;
  taskId?: number;
  text?: string;
  thinking?: string;
  toolCalls?: ToolCallView[];
  toolResult?: ToolResultView;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
  model?: string;
  provider?: string;
  usage?: UsageView;
  data?: unknown;
}

// ── 运行状态 ────────────────────────────────────────────────────────────────

export type ToolSlotStatus = "pending" | "running" | "sleeping" | "waiting" | "done";

export interface ToolSlotView {
  callId: string;
  name: string;
  status: ToolSlotStatus;
  output?: string;
  droppedBytes?: number;
  droppedLines?: number;
  details?: unknown;
  diff?: DiffView;
  taskId?: number;
  entryId?: number;
  unoffered: boolean;
  diagnostics?: unknown[];
}

export interface RunView {
  running: boolean;
  turns?: number;
  runTaskId?: number;
  generation?: {
    attempt: number;
    text?: string;
    thinking?: string;
    retryAt?: number;
    retryError?: string;
    pollAt?: number;
  };
  tools: ToolSlotView[];
  nestedTools: ToolSlotView[];
  compactions: {
    taskId: number;
    trigger: string;
    blocking: boolean;
    attempt: number;
    retryAt?: number;
    retryError?: string;
  }[];
  compactionFailure?: { taskId: number; trigger: string; error: string };
  failure?: { taskId: number; reason: string; detail?: string };
}

// ── 用量 ────────────────────────────────────────────────────────────────────

export interface UsageView {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  totalTokens: number;
  cost: number;
  costFromProvider: boolean;
}

export interface UsageStateView {
  models: ({ key: string } & UsageView)[];
  tools: ({ key: string } & UsageView)[];
  totals: Omit<UsageView, "costFromProvider">;
}

// ── 会话 ────────────────────────────────────────────────────────────────────

export interface ConversationView {
  conversation?: {
    id: number;
    owner?: { kind: string; taskId?: number; conversationId?: number };
  };
  entries: EntryView[];
  before?: number;
  run: RunView;
  usage: UsageStateView;
  agent?: {
    model?: { provider?: string; modelId?: string };
    thinkingLevel?: string;
    cwd?: string;
    instructions?: string;
  };
  provider?: unknown;
  inbox?: unknown;
}

// ── 主机与环境 ──────────────────────────────────────────────────────────────

export type LatencyGrade = "优秀" | "良好" | "可用" | "偏慢";
export type EnvKind = "local-host" | "local-docker" | "ssh-host" | "ssh-docker";

export interface HostConfig {
  type: "local" | "ssh";
  host?: string;
  user?: string;
  port?: number;
  identityFile?: string;
}

export interface SshConfigHost {
  alias: string;
  hostName?: string;
  user?: string;
  port?: number;
  proxyJump?: string;
  identityFile?: string;
}

export interface HostRowView {
  name: string;
  type: "local" | "ssh";
  label: string;
  config?: HostConfig;
}

/** 角色预设：scout（只读快速探查）/ worker（编码实现）/ reviewer（只读深度审阅） */
export type RoleName = "scout" | "worker" | "reviewer";

/** 服务端 roles.<role> 的生效预设（默认值 + config 覆盖） */
export interface RolePresetView {
  role: RoleName;
  label: string;
  model: { provider: string; modelId: string };
  thinkingLevel: string;
  readOnly: boolean;
  instructions: string;
}

export interface WorkspaceConfig {
  cwd: string;
  name?: string;
  model?: { provider: string; modelId: string };
  thinkingLevel?: string;
  /** 目录默认角色：该目录下新建的会话自动应用（只读角色会锁定 write / edit） */
  role?: RoleName;
  skills?: string[];
  disabledSkills?: string[];
  instructions?: string;
  implicit?: boolean;
}

export interface LocalSkillInfo {
  name: string;
  description: string;
  source: "local";
  dir: string | null;
  file: string;
  hasScripts: boolean;
}

export interface RemoteSkillInfo {
  name: string;
  dirName?: string;
  description: string;
  path: string;
  source: "remote";
}

export interface WorkspaceSkillsResponse {
  ok: boolean;
  cwd: string;
  agentsMd: string | null;
  remoteSkills: RemoteSkillInfo[];
  remoteError?: string | null;
  localSkills: LocalSkillInfo[];
  workspace: WorkspaceConfig | null;
}

export interface EnvironmentConfig {
  host?: string;
  runtime?: "host" | "docker";
  type?: "ssh" | "local";
  user?: string;
  port?: number;
  identityFile?: string;
  container?: string;
  containerUser?: string;
  daemonPath?: string;
  cwd?: string;
  binDir?: string;
  shellEnv?: Record<string, string>;
  fsGroup?: string;
  description?: string;
  workspaces?: WorkspaceConfig[];
  readOnly?: boolean;
  inspectAllowPrefixes?: string[];
}

export interface EnvironmentRowView {
  name: string;
  label: string;
  host: string;
  hostType: "local" | "ssh";
  runtime: "host" | "docker";
  kind: EnvKind;
  cwd: string | null;
  description?: string | null;
  fsGroup?: string | null;
  workspaces?: WorkspaceConfig[];
  /** 只读环境：会话物理移除 write / edit 工具 */
  readOnly?: boolean;
  /** op=exec 允许的命令前缀白名单（空数组 = 不限制） */
  inspectAllowPrefixes?: string[];
  config?: EnvironmentConfig;
}

export interface EnvStatusView {
  name: string;
  label: string;
  host?: string;
  hostType?: "local" | "ssh";
  runtime?: "host" | "docker";
  kind: EnvKind;
  checkedAt?: number;
  cwd: string | null;
  readOnly?: boolean;
  ok: boolean;
  mode?: string;
  os?: string;
  arch?: string;
  home?: string;
  tmpdir?: string;
  pid?: number;
  protocol?: number;
  version?: string;
  separator?: string;
  features?: string[];
  connectMs?: number;
  opMs?: number;
  latencyGrade?: LatencyGrade;
  error?: string;
  ms?: number;
}

export interface EnvsSnapshot {
  envs: EnvStatusView[];
  at: number;
  initial?: boolean;
  error?: string;
}

// ── Provider / 模型 / 登录 / Prompt 模板 ────────────────────────────────────

export interface ProviderAuthView {
  id: string;
  name: string;
  baseUrl: string | null;
  authTypes: ("oauth" | "api_key")[];
  canLogin: boolean;
  loggedIn: boolean;
  authType: "oauth" | "api_key" | null;
  authSource: string | null;
  modelCount: number;
  extension: string | null;
}

export interface ModelInfo {
  provider: string;
  id: string;
  name: string;
  api?: string;
  contextWindow: number;
  maxTokens: number;
  vision: boolean;
  reasoning: boolean;
  supportedThinkingLevels?: string[];
}

export interface ModelsResponse {
  defaultModel: { provider: string | null; modelId: string | null };
  providers: ProviderAuthView[];
  models: ModelInfo[];
}

export interface AuthPrompt {
  type: "text" | "secret" | "select" | "manual_code";
  message: string;
  placeholder?: string;
  options?: { id: string; label: string; description?: string }[];
}

export type AuthEvent =
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string }
  | { type: "progress"; message: string };

export interface LoginStartResponse {
  ok: boolean;
  loginId: string;
  providerId: string;
  authType: "oauth" | "api_key";
  status: string;
  pendingPrompt: AuthPrompt | null;
  events: AuthEvent[];
  error: string | null;
}

export interface PromptTemplate {
  name: string;
  description: string;
  body: string;
}

// ── 文件系统 / 命令 ─────────────────────────────────────────────────────────

export type FileKind = "file" | "directory" | "symlink";

export interface FileEntryView {
  name: string;
  path: string;
  kind: FileKind;
  isDir: boolean;
  size: number;
  mtimeMs: number;
}

export interface ListDirResponse {
  ok: boolean;
  path?: string;
  entries?: FileEntryView[];
  error?: string;
}

export interface ReadFileResponse {
  ok: boolean;
  path?: string;
  lines?: string[];
  truncated?: boolean;
  error?: string;
}

export interface ReadRawFileResponse {
  ok: boolean;
  path?: string;
  content?: string;
  sha256?: string;
  size?: number;
  binary?: boolean;
  tooLarge?: boolean;
  error?: string;
}

export interface WriteFileResponse {
  ok: boolean;
  path: string;
  sha256: string;
  size: number;
}

export interface ExecView {
  ok: boolean;
  command: string;
  exitCode?: number;
  spillPath?: string;
  output: string;
  truncated?: boolean;
  error?: string;
  cwd?: string;
  durationMs?: number;
  at?: number;
  execId?: string;
  includeInContext?: boolean;
  entryId?: number | null;
  queued?: boolean;
}

export interface ExecEntryData {
  execId: string;
  command: string;
  cwd?: string;
  ok: boolean;
  exitCode?: number | null;
  output: string;
  truncated?: boolean;
  spillPath?: string;
  error?: string;
  includeInContext: boolean;
  at: number;
  durationMs?: number;
  running?: boolean;
  queued?: boolean;
}

// ── 引导快照 ────────────────────────────────────────────────────────────────

export interface ConversationMeta {
  conversationId: number;
  env: string;
  cwd?: string;
  title?: string;
  named?: boolean;
  createdAt?: number;
  archived?: boolean;
  /** 来源："t3"（T3 Code 编排者经 MCP）| "mcp" | "spawn"（Agent 的 spawn 工具派发）| 其他 */
  source?: string;
  /** T3 Code 的线程 id（source === "t3" 时存在） */
  sourceThread?: string;
  /** 引擎模式：plan 下 write / edit 被物理移除 */
  mode?: "plan" | "execute";
  /** 角色预设（scout / worker / reviewer） */
  role?: RoleName;
  /** spawn 派生关系：父会话 id */
  parentConversationId?: number;
  /** 会话独占的 git worktree 路径（foreman_run / spawn 的 worktree: true） */
  worktreePath?: string | null;
}

/** AsksDoc 账本记录（intercom / ask_teacher / spawn），按会话时间线展示 */
export type AskStatus = "queued" | "waiting" | "delivered" | "answered" | "cancelled" | "failed";

export interface AskRecordDto {
  id: string;
  kind: string;
  source: string;
  status: AskStatus | string;
  deliveryMode?: string;
  who?: string;
  /** spawn：子会话的角色预设 */
  role?: RoleName;
  toEnv?: string;
  fromEnv?: string;
  fromConversationId?: number;
  toConversationId?: number;
  submissionId?: number;
  targetSubmissionId?: number;
  /** spawn：子会话里被等待的那次提交 */
  childSubmissionId?: number;
  /** spawn：子会话独占的 git worktree */
  worktreePath?: string;
  question: string | null;
  answer?: string;
  error?: string;
  elapsedMs?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
}

export interface IntercomSessionView {
  conversationId: number;
  title: string;
  named: boolean;
  env: string;
  cwd: string | null;
  role: RoleName | null;
  mode: string;
  isSelf: boolean;
  state: string;
  turns: number;
  queuedCount: number;
  liveSummary: string;
  pendingInboundAsks: number;
  pendingOutgoingAsks: number;
}

export interface IntercomRosterResponse {
  ok: boolean;
  environments: {
    name: string;
    host: string;
    hostType: "local" | "ssh";
    runtime: "host" | "docker";
    container: string | null;
    cwd: string | null;
    description: string | null;
    readOnly: boolean;
    sessionCount: number;
  }[];
  sessions: IntercomSessionView[];
}

export interface IntercomSendResponse {
  ok: boolean;
  messageId?: string;
  targetSubmissionId?: number;
  delivery?: "followUp" | "steer" | "silent";
  status?: "queued" | "delivered";
  toConversationId?: number;
  toEnv?: string;
  toTitle?: string;
  code?: string;
  error?: string;
}

export interface ConversationAsksResponse {
  ok: boolean;
  conversationId: number;
  asks: AskRecordDto[];
}

export interface BootstrapResponse {
  version: string;
  defaultModel: { provider: string | null; modelId: string | null };
  localOnly: boolean;
  peer: { allowAgentTool: boolean; maxDepth: number; maxSpawnDepth?: number; maxSpawnsPerConv?: number };
  /** 三个角色的生效预设 */
  roles?: Record<RoleName, RolePresetView>;
  hosts: HostRowView[];
  environments: EnvironmentRowView[];
  conversations: ConversationMeta[];
  envStatus: EnvStatusView[];
  providers: ProviderAuthView[];
  prompts: PromptTemplate[];
  localSkills?: LocalSkillInfo[];
}

export interface CreateConversationResponse {
  conversationId: number;
  env: string;
  cwd: string | null;
  title: string;
  named?: boolean;
  role?: RoleName;
}

export interface SubmitResponse {
  submissionId: number;
  conversationId: number;
  /** 服务端自动起名时返回新标题（见 server.mjs isDefaultTitle） */
  title?: string;
}

export interface ApiError {
  error: string;
}

export interface ConfigureRequest {
  provider?: string;
  modelId?: string;
  setAsDefault?: boolean;
  thinkingLevel?: string | null;
  cwd?: string;
  instructions?: string;
  maxTurns?: number;
}

export interface ConfigureResponse { ok: boolean; changed: string[] }
export interface CompactResponse { ok: boolean; taskId?: number }
export interface ForkResponse { ok: boolean; conversationId?: number; env?: string | null }
export interface ResetResponse { ok: boolean }

export interface EnvironmentListResponse {
  environments: EnvironmentRowView[];
  writable: string[];
  localOnly: boolean;
}

export interface EnvironmentMutationResponse {
  ok: boolean;
  name: string;
  created?: boolean;
  orphanConversations?: number;
  hosts?: HostRowView[];
  environments: EnvironmentRowView[];
}

export interface TrustScanResponse {
  ok: boolean;
  accepted: boolean;
  lines?: string[];
  fingerprints?: string[];
}

export interface DeployResponse {
  ok: boolean;
  path: string;
  sha256: string;
  mode: string;
  platform?: { platform?: string; arch?: string };
}
