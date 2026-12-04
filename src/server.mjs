/**
 * HTTP + 单连接 WebSocket 多路复用服务（v2）。
 *
 * - 单连接 WS (/api/ws)：一条连接复用 envs / models / conv:<id> / login:<id> 等，
 *   彻底解决 HTTP/1.1 同源 6 连接上限阻塞问题。
 * - 所有数据读写经 projection.mjs DTO，所有配置/认证/reload 写操作默认限制 loopback；
 *   远程请求携带有效 Bearer FOREMAN_TOKEN 时与本机同等放行。
 * - /api/mcp：无状态 MCP 入口（Streamable HTTP），loopback 裸访问额外校验 Host/Origin 防 DNS rebinding。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer } from "ws";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/chord/context";
import { Hub } from "./hub.mjs";
import { handleMcpHttpRequest } from "./mcp.mjs";
import { AsksDoc, onAsksChanged } from "./docs.mjs";
import { cancelPeerMessage, getRoster, sendPeerMessage } from "./intercom.mjs";
import { applyModeToolsInTx } from "./tasks/mode-tools.mjs";
import {
  ENV_NAME_PATTERN, ENV_WRITABLE_FIELDS, HOST_WRITABLE_FIELDS, getEnvWorkspaces, isHostTrusted,
  listSshConfigHosts, loadConfig, normalizeWorkspaceCwd, removeEnvironment, removeHost, removeWorkspace,
  resolveEnvTarget, resolveWorkspaceFor, setDefaultModel, setEnvironment, setHost, sshTargetForHost, upsertWorkspace,
} from "./config.mjs";
import { describeError } from "./envs.mjs";
import {
  discoverRemoteWorkspaceContext, installSkillToWorkspace, invalidateAllWorkspaceCaches,
  invalidateWorkspaceCache, listLocalSkills, removeRemoteSkill,
} from "./skills.mjs";
import {
  entryToText, projectAskRecord, projectConversationView, projectEntries, projectEnvStatus,
  projectExec, projectFileInfo, projectModel, projectSubmission,
  projectUsageState, truncate,
} from "./projection.mjs";
import {
  LoginSessionManager, listAvailableModels, listProvidersWithAuth,
  loadPromptTemplates, reloadProviders, resolveDefaultModel,
} from "./providers.mjs";
import { getRolePreset, listRolePresets, resolveRoleModel, VALID_ROLES } from "./roles.mjs";
import { cleanupWorktree } from "./worktree.mjs";

const DEFAULT_PORT = 8788;
const DEFAULT_HOST = "127.0.0.1";
const WS_HEARTBEAT_MS = 25_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_EDIT_BYTES = 512 * 1024;
const PROBE_TIMEOUT_MS = 20_000;
const REMOTE_OP_TIMEOUT_MS = 45_000;
const DEPLOY_TIMEOUT_MS = 180_000;

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml",
  ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

// ── 鉴权（纯函数，便于单测）──────────────────────────────────────────────────

export function isLoopbackAddress(addr) {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function loopbackHostname(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

function bearerOk(req, authToken) {
  if (!authToken) return false;
  const header = req?.headers?.authorization;
  if (typeof header !== "string") return false;
  const m = /^\s*Bearer\s+(.+?)\s*$/i.exec(header);
  if (!m) return false;
  const provided = Buffer.from(m[1]);
  const expected = Buffer.from(authToken);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

export function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;
  try {
    return loopbackHostname(new URL(`http://${hostHeader.trim()}`).hostname);
  } catch {
    return false;
  }
}

export function isLoopbackOriginHeader(originHeader) {
  if (originHeader === undefined || originHeader === null || originHeader === "") return true;
  try {
    return loopbackHostname(new URL(String(originHeader)).hostname);
  } catch {
    return false;
  }
}

/**
 * HTTP 前置鉴权：
 *   - /api/* 非本机访问必须带有效 Bearer FOREMAN_TOKEN，否则 401；
 *   - /api/mcp 仅靠 loopback 放行时，还要求 Host 与 Origin 都是本机（防 DNS rebinding），否则 403。
 */
export function checkHttpAuth(req, path, authToken) {
  const local = isLoopbackAddress(req?.socket?.remoteAddress ?? "");
  const bearer = bearerOk(req, authToken);
  const requestPath = String(path ?? "");
  if (!requestPath.startsWith("/api/")) return { ok: true, local, bearer };
  if (!local && !bearer) {
    return { ok: false, status: 401, error: "未授权：非本机访问需要 Bearer FOREMAN_TOKEN" };
  }
  if (requestPath === "/api/mcp" && !bearer) {
    if (!isLoopbackHostHeader(req?.headers?.host) || !isLoopbackOriginHeader(req?.headers?.origin)) {
      return { ok: false, status: 403, error: "拒绝非法 Host/Origin 访问 /api/mcp" };
    }
  }
  return { ok: true, local, bearer };
}

export function checkWsAuth(req, url, authToken) {
  const local = isLoopbackAddress(req?.socket?.remoteAddress ?? "");
  const bearer = bearerOk(req, authToken);
  let queryTokenOk = false;
  if (authToken) {
    const provided = String(url?.searchParams?.get("token") ?? "");
    const a = Buffer.from(provided);
    const b = Buffer.from(authToken);
    queryTokenOk = a.length === b.length && timingSafeEqual(a, b);
  }
  if (local && !bearer && req?.headers?.origin !== undefined && !isLoopbackOriginHeader(req.headers.origin)) {
    return { ok: false, status: 403 };
  }
  if (local || bearer || queryTokenOk) return { ok: true, local, bearer };
  return { ok: false, status: 401 };
}

/** 会话标题是否还是创建时的默认值（环境名 / env:cwd / CLI 的 ask-xxx） */
function isDefaultTitle(rec) {
  const t = rec.title;
  if (!t) return true;
  if (t === rec.env || t.startsWith(`${rec.env}:`)) return true;
  return t.startsWith("ask-");
}

export async function startServer(deps) {
  const {
    cfg, dir, envs, harness, index, hostMcp = null,
    webRoot, host = DEFAULT_HOST, port = DEFAULT_PORT,
    remoteOpTimeoutMs = REMOTE_OP_TIMEOUT_MS,
    deployTimeoutMs = DEPLOY_TIMEOUT_MS,
    autoProbe = true,
    probeIntervalMs = 30_000,
    offlineBackoffMaxMs = 120_000,
  } = deps;

  let currentModels = typeof deps.models === "function" ? deps.models() : deps.models;
  let extensionProviders = deps.extensionProviders ?? new Map();
  let prompts = loadPromptTemplates();

  const authToken = String(deps.authToken ?? process.env.FOREMAN_TOKEN ?? "").trim();
  let serverOrigin = `http://${host}:${port}`;

  const hub = new Hub();
  const wss = new WebSocketServer({ noServer: true });
  /** @type {Set<import("ws").WebSocket>} */
  const wsClients = new Set();

  function sendWs(ws, msg) {
    if (ws.readyState !== 1) return;
    try { ws.send(JSON.stringify(msg)); } catch { /* closing */ }
  }

  function broadcastChannel(channel, data) {
    for (const ws of wsClients) {
      if (ws.__subs?.has(channel)) sendWs(ws, { type: "event", channel, data });
    }
  }

  const loginManager = new LoginSessionManager(currentModels, {
    onEvent: (loginId, payload) => {
      broadcastChannel(`login:${loginId}`, payload);
      if (payload.kind === "done") void pushProvidersAndModels();
    },
  });

  async function pushProvidersAndModels() {
    const [providers, avail] = await Promise.all([
      listProvidersWithAuth(currentModels, extensionProviders),
      listAvailableModels(currentModels),
    ]);
    broadcastChannel("models", {
      defaultModel: cfg.defaultModel,
      providers,
      models: avail.map(({ model, supportedThinkingLevels }) => projectModel(model, supportedThinkingLevels)),
      at: Date.now(),
    });
  }

  // ── 环境状态：客户端在线驱动的轻量自动探测（含离线指数退避） ──────────────────
  /** @type {Map<string, object>} */
  const envStatus = new Map();
  /** @type {Map<string, { failures: number, nextAt: number }>} */
  const probeSchedule = new Map();

  function hasEnvsSubscriber() {
    for (const ws of wsClients) {
      if (ws.readyState === 1 && ws.__subs?.has("envs")) return true;
    }
    return false;
  }

  function triggerDueProbes(onlyUnprobed = false) {
    if (!autoProbe) return;
    const now = Date.now();
    for (const name of Object.keys(cfg.environments ?? {})) {
      if (inFlightProbes.has(name)) continue;
      if (onlyUnprobed && envStatus.has(name)) continue;
      if ((probeSchedule.get(name)?.nextAt ?? 0) <= now) {
        void probeEnv(name);
      }
    }
  }

  function envSnapshot() {
    return Object.keys(cfg.environments ?? {})
      .map((name) => envStatus.get(name))
      .filter(Boolean);
  }

  function pushEnvs() {
    broadcastChannel("envs", { envs: envSnapshot(), at: Date.now() });
  }

  function envRowFor(name, probe) {
    const resolved = (() => {
      try { return resolveEnvTarget(name, cfg, dir); } catch { return null; }
    })();
    const e = resolved?.env ?? cfg.environments?.[name] ?? {};
    const hostCfg = resolved?.hostCfg;
    const label = e.container
      ? `${hostCfg?.type === "local" ? "local" : (hostCfg?.host ?? e.host)} ▸ ${e.container}`
      : (hostCfg?.type === "local" ? name : (hostCfg?.host ?? e.host ?? name));
    return {
      name,
      label,
      host: e.host,
      hostType: hostCfg?.type ?? "ssh",
      runtime: resolved?.runtime ?? (e.container ? "docker" : "host"),
      kind: resolved?.mode ?? (e.container ? "ssh-docker" : "ssh-host"),
      cwd: e.cwd ?? null,
      readOnly: Boolean(e.readOnly),
      checkedAt: Date.now(),
      ...projectEnvStatus(name, probe),
    };
  }

  const inFlightProbes = new Map();
  function probeEnv(name) {
    const running = inFlightProbes.get(name);
    if (running) return running;
    if (!cfg.environments?.[name]) return Promise.resolve(null);
    const task = (async () => {
      const probe = await envs
        .probe(name, { timeoutMs: PROBE_TIMEOUT_MS, cwd: cfg.environments[name].cwd })
        .catch((e) => ({ ok: false, error: describeError(e) }));
      const view = envRowFor(name, probe);
      envStatus.set(name, view);
      if (view.ok) {
        probeSchedule.set(name, { failures: 0, nextAt: Date.now() + probeIntervalMs });
      } else {
        const failures = (probeSchedule.get(name)?.failures ?? 0) + 1;
        const delay = Math.min(offlineBackoffMaxMs, probeIntervalMs * (2 ** Math.min(failures - 1, 2)));
        probeSchedule.set(name, { failures, nextAt: Date.now() + delay });
      }
      pushEnvs();
      return view;
    })().finally(() => inFlightProbes.delete(name));
    inFlightProbes.set(name, task);
    return task;
  }

  function noteEnvFailure(name, errorLike) {
    if (!name || !cfg.environments?.[name]) return;
    const text = describeError(errorLike);
    if (!/pi-env|spawn_error|connection|ECONN|daemon|not trusted|host key|exited with code 255|docker/i.test(text)) return;
    const prev = envStatus.get(name);
    envStatus.set(name, { ...(prev ?? envRowFor(name, { ok: false })), ok: false, error: text, checkedAt: Date.now() });
    pushEnvs();
  }

  /** 释放会话独占的 git worktree（foreman_run / spawn 的 worktree: true 创建）：实现在 worktree.mjs，best-effort */
  function cleanupConversationWorktree(rec) {
    return cleanupWorktree({ envs, cfg, rec, ctx });
  }

  function withTimeout(promise, ms, what) {
    let timer;
    const limit = ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`${what} 超时（${limit}）—— 目标可能卡在 DNS / 跳板机 / 未响应的 sshd 上`)),
        ms,
      );
      if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  }

  function hostRows(includeFields = true) {
    return Object.entries(cfg.hosts ?? {}).map(([name, h]) => ({
      name,
      type: h.type,
      label: h.type === "local" ? name : (h.host ?? name),
      ...(includeFields ? { config: h } : {}),
    }));
  }

  function environmentRows(includeFields = true) {
    return Object.entries(cfg.environments ?? {}).map(([name, e]) => {
      let resolved = null;
      try { resolved = resolveEnvTarget(name, cfg, dir); } catch { /* ignore */ }
      const hostCfg = resolved?.hostCfg;
      const runtime = resolved?.runtime ?? (e.container ? "docker" : "host");
      const mode = resolved?.mode ?? (e.container ? "ssh-docker" : "ssh-host");
      const label = e.container
        ? `${hostCfg?.type === "local" ? "local" : (hostCfg?.host ?? e.host)} ▸ ${e.container}`
        : (hostCfg?.type === "local" ? name : (hostCfg?.host ?? e.host ?? name));
      return {
        name,
        label,
        host: e.host,
        hostType: hostCfg?.type ?? "ssh",
        runtime,
        kind: mode,
        cwd: e.cwd ?? null,
        description: e.description ?? null,
        fsGroup: e.fsGroup ?? null,
        readOnly: Boolean(e.readOnly),
        inspectAllowPrefixes: Array.isArray(e.inspectAllowPrefixes) ? [...e.inspectAllowPrefixes] : [],
        workspaces: getEnvWorkspaces(cfg, name),
        ...(includeFields ? { config: e } : {}),
      };
    });
  }

  const isLoopback = (req) => isLoopbackAddress(req.socket.remoteAddress ?? "");

  const mcpDeps = {
    cfg, dir, envs, harness, index,
    models: () => currentModels,
    probeEnv,
    getOrigin: () => serverOrigin,
    noteEnvFailure,
  };

  const denyRemote = (res) => json(res, 403, {
    error: "写配置、认证登录与重载只允许本机（127.0.0.1）或携带有效 FOREMAN_TOKEN 的请求访问。",
  });

  async function readConversationAsks(convId) {
    const snap = await harness.snapshot(AsksDoc, ctx);
    const items = Object.values(snap?.items ?? {}).filter(Boolean);
    const order = new Map((Array.isArray(snap?.order) ? snap.order : []).map((id, i) => [String(id), i]));
    const rank = (a) => (a.createdAt ?? Number.MAX_SAFE_INTEGER) * 1000 + (order.get(String(a.id)) ?? 999);
    return items
      .filter((a) => Number(a.fromConversationId) === convId || Number(a.toConversationId) === convId)
      .sort((a, b) => rank(a) - rank(b))
      .map((a) => projectAskRecord(a, { answerLimit: 4000 }))
      .filter(Boolean);
  }

  // ── WebSocket 订阅处理 ──────────────────────────────────────────────────────
  async function subscribeWsChannel(ws, channel) {
    if (!channel || typeof channel !== "string") return;
    if (ws.__subs.has(channel)) return;

    if (channel === "envs") {
      ws.__subs.set(channel, () => {});
      sendWs(ws, { type: "event", channel: "envs", data: { envs: envSnapshot(), at: Date.now(), initial: true } });
      triggerDueProbes(false);
      return;
    }

    if (channel === "models") {
      ws.__subs.set(channel, () => {});
      return;
    }

    const asksChMatch = channel.match(/^asks:(\d+)$/);
    if (asksChMatch) {
      const convId = Number(asksChMatch[1]);
      let disposed = false;
      let seq = 0;
      const push = async () => {
        const cur = ++seq;
        try {
          const asks = await readConversationAsks(convId);
          if (!disposed && cur === seq) {
            sendWs(ws, { type: "event", channel, data: { ok: true, conversationId: convId, asks } });
          }
        } catch { /* ignore */ }
      };
      const offListener = onAsksChanged(() => { void push(); });
      ws.__subs.set(channel, () => {
        disposed = true;
        offListener();
      });
      await push();
      return;
    }

    const convMatch = channel.match(/^conv:(\d+)$/);
    if (convMatch) {
      const convId = Number(convMatch[1]);
      const conv = await harness.conversation(convId, ctx);
      if (!conv) {
        sendWs(ws, { type: "event", channel, data: { error: `会话 ${convId} 不存在` } });
        return;
      }
      const ch = hub.channel(channel, () => conv.watch(ctx), (v) => projectConversationView(v));
      const off = ch.subscribe((dto, meta) => sendWs(ws, {
        type: "event", channel, data: meta.error ? { error: meta.error } : dto,
      }));
      ws.__subs.set(channel, off);
      return;
    }

    if (channel.startsWith("login:")) {
      const loginId = channel.slice(6);
      ws.__subs.set(channel, () => {});
      const state = loginManager.getState(loginId);
      if (state) sendWs(ws, { type: "event", channel, data: { kind: "state", ...state } });
    }
  }

  // ── HTTP 服务 ───────────────────────────────────────────────────────────────
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const path = url.pathname;
    try {
      // ---- 全局前置鉴权 ----
      const auth = checkHttpAuth(req, path, authToken);
      if (!auth.ok) return json(res, auth.status, { error: auth.error });
      // 经 FOREMAN_TOKEN 鉴权的远程请求与本机请求同等具备写权限
      const canWrite = auth.local || auth.bearer;

      // ---- MCP（无状态 Streamable HTTP）----
      if (path === "/api/mcp") {
        const body = req.method === "POST" ? await readBody(req) : undefined;
        const mcpRes = await handleMcpHttpRequest(req, res, body, mcpDeps);
        if (mcpRes && mcpRes.status !== null) return json(res, mcpRes.status, mcpRes.body);
        return;
      }

      // ---- 首屏快照 ----
      if (path === "/api/bootstrap" && req.method === "GET") {
        const local = canWrite;
        const [providers] = await Promise.all([
          listProvidersWithAuth(currentModels, extensionProviders),
        ]);
        return json(res, 200, {
          version: "0.2.0",
          defaultModel: cfg.defaultModel,
          localOnly: local,
          peer: cfg.peer,
          roles: listRolePresets(cfg),
          hosts: hostRows(local),
          environments: environmentRows(local),
          conversations: index.all({ includeArchived: true }).map((c) => ({
            conversationId: c.conversationId,
            env: c.env,
            cwd: c.cwd,
            title: c.title,
            createdAt: c.createdAt,
            ...(c.named ? { named: true } : {}),
            ...(c.archived ? { archived: true } : {}),
            ...(c.source ? { source: c.source } : {}),
            ...(c.sourceThread ? { sourceThread: c.sourceThread } : {}),
            ...(c.mode ? { mode: c.mode } : {}),
            ...(c.role ? { role: c.role } : {}),
            ...(c.parentConversationId !== undefined ? { parentConversationId: c.parentConversationId } : {}),
            ...(c.worktreePath ? { worktreePath: c.worktreePath } : {}),
          })),
          envStatus: envSnapshot(),
          mcpServers: hostMcp ? hostMcp.status() : [],
          providers,
          prompts: prompts.map((p) => ({ name: p.name, description: p.description, body: p.body })),
          localSkills: listLocalSkills(),
        });
      }

      if (path === "/api/usage" && req.method === "GET") {
        return json(res, 200, projectUsageState(await harness.usage(ctx)));
      }

      if (path === "/api/prompts" && req.method === "GET") {
        return json(res, 200, { prompts });
      }

      // ---- Provider / 模型 / 认证 / 重载 ----
      if (path === "/api/models" && req.method === "GET") {
        const [providers, avail] = await Promise.all([
          listProvidersWithAuth(currentModels, extensionProviders),
          listAvailableModels(currentModels),
        ]);
        return json(res, 200, {
          defaultModel: cfg.defaultModel,
          providers,
          models: avail.map(({ model, supportedThinkingLevels }) => projectModel(model, supportedThinkingLevels)),
        });
      }

      if (path === "/api/auth/providers" && req.method === "GET") {
        return json(res, 200, {
          providers: await listProvidersWithAuth(currentModels, extensionProviders),
          localOnly: canWrite,
        });
      }

      if (path === "/api/auth/login/start" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        if (!body.providerId) return json(res, 400, { error: "providerId 必填" });
        try {
          const state = loginManager.start(String(body.providerId), body.authType);
          return json(res, 200, { ok: true, ...state });
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
      }

      const loginReplyMatch = path.match(/^\/api\/auth\/login\/([^/]+)\/reply$/);
      if (loginReplyMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        try {
          return json(res, 200, loginManager.reply(decodeURIComponent(loginReplyMatch[1]), body.value ?? ""));
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
      }

      const loginCancelMatch = path.match(/^\/api\/auth\/login\/([^/]+)\/cancel$/);
      if (loginCancelMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        return json(res, 200, loginManager.cancel(decodeURIComponent(loginCancelMatch[1])));
      }

      if (path === "/api/auth/logout" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        if (!body.providerId) return json(res, 400, { error: "providerId 必填" });
        await currentModels.logout(String(body.providerId), { signal: AbortSignal.timeout(5000) });
        await pushProvidersAndModels();
        return json(res, 200, { ok: true });
      }

      if (path === "/api/reload" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const freshCfg = loadConfig(dir);
        cfg.proxy = freshCfg.proxy;
        cfg.ssh = freshCfg.ssh;
        cfg.defaultModel = freshCfg.defaultModel;
        cfg.providerExtensions = freshCfg.providerExtensions;
        cfg.mcp = freshCfg.mcp;
        cfg.peer = freshCfg.peer;
        cfg.roles = freshCfg.roles;
        envs.replaceConfig(freshCfg.hosts, freshCfg.environments);
        const reloaded = await reloadProviders(currentModels, cfg);
        extensionProviders = reloaded.extensionProviders;
        const mcpServers = hostMcp ? await hostMcp.reload(cfg) : [];
        prompts = loadPromptTemplates();
        invalidateAllWorkspaceCaches();
        await pushProvidersAndModels();
        pushEnvs();
        return json(res, 200, {
          ok: true,
          discoveredExtensions: reloaded.discoveredExtensions,
          mcpServers,
          promptsCount: prompts.length,
          errors: reloaded.errors,
        });
      }

      // ---- 主机（Hosts）与容器发现 ----
      if (path === "/api/ssh/config-hosts" && req.method === "GET") {
        if (!canWrite) return denyRemote(res);
        return json(res, 200, {
          ok: true,
          configFile: cfg.ssh?.configFile ?? "~/.ssh/config",
          hosts: listSshConfigHosts(cfg),
        });
      }

      if (path === "/api/hosts" && req.method === "GET") {
        return json(res, 200, { hosts: hostRows(isLoopback(req)), writable: HOST_WRITABLE_FIELDS, localOnly: canWrite });
      }

      if (path === "/api/hosts" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        const name = String(body.name ?? "").trim();
        if (!name || !ENV_NAME_PATTERN.test(name)) {
          return json(res, 400, { error: `主机名非法：必须匹配 ${ENV_NAME_PATTERN}` });
        }
        try {
          const next = setHost(cfg, name, body, dir);
          cfg.hosts = next.hosts;
          envs.replaceConfig(next.hosts, cfg.environments);
          return json(res, 200, { ok: true, name, hosts: hostRows(true) });
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
      }

      const hostDeleteMatch = path.match(/^\/api\/hosts\/([^/]+)$/);
      if (hostDeleteMatch && req.method === "DELETE") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(hostDeleteMatch[1]);
        try {
          const next = removeHost(cfg, name, dir);
          cfg.hosts = next.hosts;
          envs.replaceConfig(next.hosts, cfg.environments);
          return json(res, 200, { ok: true, name, hosts: hostRows(true) });
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
      }

      const hostTrustMatch = path.match(/^\/api\/hosts\/([^/]+)\/trust$/);
      if (hostTrustMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(hostTrustMatch[1]);
        const h = cfg.hosts?.[name];
        if (!h) return json(res, 404, { error: `未知主机: ${name}` });
        if (h.type !== "ssh") return json(res, 400, { error: `${name} 不是 ssh 主机` });
        const body = await readBody(req);
        try {
          if (body.reset === true) {
            await withTimeout(envs.forgetTrust(name), 10_000, `重置 ${name} 的 known_hosts`);
            if (cfg.ssh?.autoTrust !== false) {
              for (const [envName, e] of Object.entries(cfg.environments ?? {})) {
                if (e?.host === name) void probeEnv(envName);
              }
            }
            return json(res, 200, { ok: true, reset: true, accepted: false });
          }
          const { target } = sshTargetForHost(name, cfg, dir);
          if (!Array.isArray(body.lines) || body.lines.length === 0) {
            if (body.force !== true && isHostTrusted(target)) {
              return json(res, 200, { ok: true, accepted: true });
            }
            const scan = await withTimeout(envs.scanTrust(name), remoteOpTimeoutMs, `扫描 ${name} 的 host key`);
            return json(res, 200, { ok: true, accepted: false, ...scan });
          }
          await withTimeout(envs.acceptTrust(name, body.lines.map(String)), 10_000, `写入 ${name} 的 known_hosts`);
          for (const [envName, e] of Object.entries(cfg.environments ?? {})) {
            if (e?.host === name) void probeEnv(envName);
          }
          return json(res, 200, { ok: true, accepted: true });
        } catch (e) {
          return json(res, 400, { error: describeError(e) });
        }
      }

      // ---- 环境管理 ----
      if (path === "/api/environments" && req.method === "GET") {
        return json(res, 200, {
          environments: environmentRows(isLoopback(req)),
          writable: ENV_WRITABLE_FIELDS,
          localOnly: canWrite,
        });
      }

      if (path === "/api/environments/probe" && req.method === "POST") {
        const names = Object.keys(cfg.environments ?? {});
        await Promise.all(names.map((n) => probeEnv(n)));
        return json(res, 200, { ok: true, envs: envSnapshot() });
      }

      if (path === "/api/environments" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        const name = String(body.name ?? "").trim();
        if (!name) return json(res, 400, { error: "name 必填" });
        if (!ENV_NAME_PATTERN.test(name)) {
          return json(res, 400, { error: `环境名非法：必须匹配 ${ENV_NAME_PATTERN}` });
        }
        const existed = Boolean(cfg.environments?.[name]);
        let next;
        try {
          next = setEnvironment(cfg, name, body, dir);
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
        cfg.hosts = next.hosts;
        cfg.environments = next.environments;
        envs.replaceConfig(next.hosts, next.environments);
        envStatus.delete(name);
        probeSchedule.delete(name);
        pushEnvs();
        if (body.probe === true) void probeEnv(name);
        return json(res, 200, { ok: true, name, created: !existed, hosts: hostRows(true), environments: environmentRows(true) });
      }

      const envNameMatch = path.match(/^\/api\/environments\/([^/]+)$/);
      if (envNameMatch && req.method === "DELETE") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envNameMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        let next;
        try {
          next = removeEnvironment(cfg, name, dir);
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
        cfg.environments = next.environments;
        envs.replaceConfig(cfg.hosts, next.environments);
        const orphanConversations = index.all().filter((c) => c.env === name).length;
        envStatus.delete(name);
        probeSchedule.delete(name);
        pushEnvs();
        return json(res, 200, { ok: true, name, orphanConversations, environments: environmentRows(true) });
      }

      const envTrustMatch = path.match(/^\/api\/environments\/([^/]+)\/trust$/);
      if (envTrustMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envTrustMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const resolved = resolveEnvTarget(name, cfg, dir);
        if (resolved.hostCfg.type !== "ssh") return json(res, 400, { error: `${name} 属于 local 主机，不需要信任 host key` });
        const body = await readBody(req);
        try {
          if (body.reset === true) {
            await withTimeout(envs.forgetTrust(resolved.hostName), 10_000, `重置 ${name} 的 known_hosts`);
            if (cfg.ssh?.autoTrust !== false) {
              for (const [envName, e] of Object.entries(cfg.environments ?? {})) {
                if (e?.host === resolved.hostName) void probeEnv(envName);
              }
            }
            return json(res, 200, { ok: true, reset: true, accepted: false });
          }
          if (!Array.isArray(body.lines) || body.lines.length === 0) {
            if (body.force !== true && isHostTrusted(resolved.target)) {
              return json(res, 200, { ok: true, accepted: true });
            }
            const scan = await withTimeout(envs.scanTrust(resolved.hostName), remoteOpTimeoutMs, `扫描 ${name} 的 host key`);
            return json(res, 200, { ok: true, accepted: false, ...scan });
          }
          await withTimeout(envs.acceptTrust(resolved.hostName, body.lines.map(String)), 10_000, `写入 ${name} 的 known_hosts`);
          for (const [envName, e] of Object.entries(cfg.environments ?? {})) {
            if (e?.host === resolved.hostName) void probeEnv(envName);
          }
          return json(res, 200, { ok: true, accepted: true });
        } catch (e) {
          return json(res, 400, { error: describeError(e) });
        }
      }

      const envDeployMatch = path.match(/^\/api\/environments\/([^/]+)\/deploy$/);
      if (envDeployMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envDeployMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        try {
          const result = await withTimeout(envs.deploy(name), deployTimeoutMs, `部署 ${name} 的 daemon`);
          void probeEnv(name);
          return json(res, 200, { ok: true, ...result });
        } catch (e) {
          return json(res, 400, { error: describeError(e) });
        }
      }

      const envProbeMatch = path.match(/^\/api\/environments\/([^/]+)\/probe$/);
      if (envProbeMatch && req.method === "POST") {
        const name = decodeURIComponent(envProbeMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const view = await probeEnv(name);
        return json(res, 200, view);
      }

      // ---- 目录与 Skills（Environment -> Workspace） ----
      if (path === "/api/skills/local" && req.method === "GET") {
        return json(res, 200, { skills: listLocalSkills() });
      }

      const envWorkspacesMatch = path.match(/^\/api\/environments\/([^/]+)\/workspaces$/);
      if (envWorkspacesMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envWorkspacesMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const body = await readBody(req);
        try {
          if (body?.createIfMissing === true) {
            const targetCwd = normalizeWorkspaceCwd(body?.cwd);
            if (targetCwd) {
              const execEnv = await envs.envAsync(name, cfg.environments[name].cwd ?? "/");
              const mk = await execEnv.createDir(targetCwd, { recursive: true }, ctx);
              if (!mk.ok) {
                noteEnvFailure(name, mk.error ?? "创建目录失败");
                return json(res, 400, { error: mk.error?.message ?? mk.error?.code ?? "创建目录失败" });
              }
            }
          }
          const next = upsertWorkspace(cfg, name, body, dir);
          cfg.environments = next.environments;
          envs.replaceConfig(cfg.hosts, cfg.environments);
          invalidateAllWorkspaceCaches();
          if (body.applyToOpen === true && (next.workspace.model || next.workspace.thinkingLevel)) {
            const patch = {
              ...(next.workspace.model ? { model: next.workspace.model } : {}),
              ...(next.workspace.thinkingLevel ? { thinkingLevel: next.workspace.thinkingLevel } : {}),
            };
            for (const c of index.forEnv(name)) {
              const convCwd = normalizeWorkspaceCwd(c.cwd || cfg.environments[name].cwd);
              if (convCwd === next.workspace.cwd) {
                const conv = await harness.conversation(c.conversationId, ctx);
                if (conv) await conv.configure(patch, ctx).catch(() => {});
              }
            }
          }
          return json(res, 200, {
            ok: true,
            workspace: next.workspace,
            workspaces: getEnvWorkspaces(cfg, name),
            environments: environmentRows(true),
          });
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
      }
      if (envWorkspacesMatch && req.method === "DELETE") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envWorkspacesMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const cwd = url.searchParams.get("cwd") ?? "";
        try {
          const next = removeWorkspace(cfg, name, cwd, dir);
          cfg.environments = next.environments;
          envs.replaceConfig(cfg.hosts, cfg.environments);
          invalidateAllWorkspaceCaches();
          return json(res, 200, {
            ok: true,
            workspaces: getEnvWorkspaces(cfg, name),
            environments: environmentRows(true),
          });
        } catch (e) {
          return json(res, 400, { error: String(e?.message ?? e) });
        }
      }

      const envWsSkillsMatch = path.match(/^\/api\/environments\/([^/]+)\/workspace-skills$/);
      if (envWsSkillsMatch && req.method === "GET") {
        const name = decodeURIComponent(envWsSkillsMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const cwd = url.searchParams.get("cwd") ?? cfg.environments[name].cwd ?? "/";
        const force = url.searchParams.get("refresh") === "1";
        let agentsMd = null;
        let remoteSkills = [];
        let remoteError = null;
        try {
          const execEnv = await withTimeout(envs.envAsync(name, cwd), remoteOpTimeoutMs, `连接 ${name}`);
          const remote = await withTimeout(
            discoverRemoteWorkspaceContext(execEnv, cwd, ctx, { force }),
            remoteOpTimeoutMs,
            `扫描 ${name}:${cwd} Skills`,
          );
          agentsMd = remote.agentsMd;
          remoteSkills = remote.skills;
        } catch (e) {
          remoteError = describeError(e);
        }
        return json(res, 200, {
          ok: true,
          cwd: normalizeWorkspaceCwd(cwd),
          agentsMd,
          remoteSkills,
          remoteError,
          localSkills: listLocalSkills(),
          workspace: resolveWorkspaceFor(cfg, name, cwd),
        });
      }
      if (envWsSkillsMatch && req.method === "DELETE") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envWsSkillsMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const cwd = url.searchParams.get("cwd") ?? cfg.environments[name].cwd ?? "/";
        const skill = url.searchParams.get("skill") ?? "";
        try {
          const execEnv = await withTimeout(envs.envAsync(name, cwd), remoteOpTimeoutMs, `连接 ${name}`);
          const result = await withTimeout(removeRemoteSkill(execEnv, cwd, skill, ctx), remoteOpTimeoutMs, `移除 Skill ${skill}`);
          invalidateWorkspaceCache(execEnv.id, cwd);
          return json(res, 200, result);
        } catch (e) {
          return json(res, 400, { error: describeError(e) });
        }
      }

      const envWsInstallMatch = path.match(/^\/api\/environments\/([^/]+)\/workspace-skills\/install$/);
      if (envWsInstallMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const name = decodeURIComponent(envWsInstallMatch[1]);
        if (!cfg.environments?.[name]) return json(res, 404, { error: `未知环境: ${name}` });
        const body = await readBody(req);
        const cwd = body.cwd ?? cfg.environments[name].cwd ?? "/";
        try {
          const execEnv = await withTimeout(envs.envAsync(name, cwd), remoteOpTimeoutMs, `连接 ${name}`);
          const result = await withTimeout(
            installSkillToWorkspace(execEnv, cwd, {
              name: body.name,
              fromLocal: body.fromLocal,
              content: body.content,
            }, ctx),
            remoteOpTimeoutMs,
            `安装 Skill 到 ${name}:${cwd}`,
          );
          invalidateWorkspaceCache(execEnv.id, cwd);
          return json(res, 200, result);
        } catch (e) {
          return json(res, 400, { error: describeError(e) });
        }
      }

      // ---- 会话 ----
      if (path === "/api/conversations" && req.method === "POST") {
        const body = await readBody(req);
        const envName = body.env;
        if (!cfg.environments?.[envName]) return json(res, 400, { error: `未知环境: ${envName}` });
        const cwd = body.cwd ?? cfg.environments[envName].cwd;
        const ws = resolveWorkspaceFor(cfg, envName, cwd);
        // 角色：显式 body.role（非法 → 400）> 目录默认角色；模型 / 思考强度 / 只读按角色预设补齐
        const requestedRole = body.role === undefined || body.role === null || body.role === "" ? null : String(body.role);
        if (requestedRole !== null && !VALID_ROLES.includes(requestedRole)) {
          return json(res, 400, { error: `role 必须是 ${VALID_ROLES.join(" / ")}` });
        }
        const role = requestedRole ?? ws?.role ?? null;
        const preset = getRolePreset(cfg, role);
        const requestedModel = body.model?.provider && body.model?.modelId
          ? body.model
          : (ws?.model?.provider && ws?.model?.modelId
            ? ws.model
            : resolveRoleModel(cfg, role, currentModels) ?? await resolveDefaultModel(currentModels, cfg));
        const thinkingLevel = body.thinkingLevel ?? ws?.thinkingLevel ?? preset?.thinkingLevel ?? undefined;
        const explicitTitle = typeof body.title === "string" ? body.title.trim() : "";
        const named = Boolean(explicitTitle && explicitTitle !== envName && !explicitTitle.startsWith(`${envName}:`));
        const title = explicitTitle || `${envName}`;
        const created = await deps.createConversationFn({ harness, index, ctx }, {
          env: envName,
          cwd,
          model: requestedModel,
          thinkingLevel,
          title,
          named,
          // readOnly 环境 / 只读角色（scout、reviewer）里创建的会话同样物理移除 write / edit
          readOnly: Boolean(cfg.environments[envName]?.readOnly || preset?.readOnly),
          role,
        });
        void probeEnv(envName);
        return json(res, 200, {
          conversationId: Number(created.id),
          env: envName,
          cwd: cwd ?? null,
          title,
          ...(named ? { named: true } : {}),
          ...(role ? { role } : {}),
        });
      }

      const convItemMatch = path.match(/^\/api\/conversations\/(\d+)$/);
      if (convItemMatch && req.method === "PATCH") {
        const convId = Number(convItemMatch[1]);
        const body = await readBody(req);
        const patch = {};
        if (typeof body.title === "string") {
          const clean = body.title.trim();
          if (clean) {
            patch.title = clean;
            patch.named = true;
          }
        }
        if (typeof body.archived === "boolean") patch.archived = body.archived;
        // 归档即释放会话独占的 worktree（best-effort），并清掉记录避免重复清理
        if (body.archived === true && index.get(convId)?.worktreePath) {
          await cleanupConversationWorktree(index.get(convId));
          patch.worktreePath = null;
          patch.worktreeBranch = null;
        }
        const updated = await index.patch(convId, patch);
        if (!updated) return json(res, 404, { error: `会话 ${convId} 不存在` });
        return json(res, 200, { ok: true, conversationId: convId, ...updated });
      }
      if (convItemMatch && req.method === "DELETE") {
        const convId = Number(convItemMatch[1]);
        const conv = await harness.conversation(convId, ctx);
        if (conv) await conv.abort(ctx).catch(() => {});
        await cleanupConversationWorktree(index.get(convId));
        const ok = await index.delete(convId);
        if (!ok) return json(res, 404, { error: `会话 ${convId} 不存在` });
        return json(res, 200, { ok: true, conversationId: convId });
      }

      // 会话的协作时间线（intercom / ask_teacher / spawn 账本）
      const asksMatch = path.match(/^\/api\/conversations\/(\d+)\/asks$/);
      if (asksMatch && req.method === "GET") {
        const convId = Number(asksMatch[1]);
        if (!index.get(convId) && !(await harness.conversation(convId, ctx))) {
          return json(res, 404, { error: `会话 ${convId} 不存在` });
        }
        const asks = await readConversationAsks(convId);
        return json(res, 200, { ok: true, conversationId: convId, asks });
      }

      // ---- Intercom 会话间通信（花名册 / 发送 / 撤回）----
      if (path === "/api/intercom/roster" && req.method === "GET") {
        const envFilter = url.searchParams.get("env") || null;
        const selfParam = url.searchParams.get("selfId");
        const selfId = selfParam !== null && selfParam !== "" ? Number(selfParam) : null;
        const roster = await getRoster({ cfg, harness, index, ctx, envFilter, selfId });
        return json(res, 200, { ok: true, ...roster });
      }

      if (path === "/api/intercom/send" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        const fromId = body?.fromConversationId !== undefined && body?.fromConversationId !== null
          ? Number(body.fromConversationId)
          : null;
        const result = await sendPeerMessage(
          { cfg, harness, index, models: currentModels, ctx },
          {
            fromConversationId: Number.isFinite(fromId) ? fromId : null,
            to: body?.to,
            message: body?.message,
            delivery: body?.delivery ?? "followUp",
            source: "human-ui",
          },
        );
        return json(res, result.ok ? 200 : 400, result);
      }

      if (path === "/api/intercom/cancel" && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const body = await readBody(req);
        const result = await cancelPeerMessage({ harness, ctx }, { messageId: body?.messageId });
        return json(res, 200, result);
      }

      const entriesMatch = path.match(/^\/api\/conversations\/(\d+)\/entries$/);
      if (entriesMatch && req.method === "GET") {
        const convId = Number(entriesMatch[1]);
        const conv = await harness.conversation(convId, ctx);
        if (!conv) return json(res, 404, { error: `会话 ${convId} 不存在` });
        const before = url.searchParams.get("before");
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
        const query = before ? { maxEntryId: Number(before) } : {};
        const page = await conv.entries(query, limit, undefined, ctx);
        const entries = projectEntries(page.items ?? []);
        return json(res, 200, {
          ok: true,
          entries,
          hasMore: Boolean(page.next),
        });
      }

      const msgMatch = path.match(/^\/api\/conversations\/(\d+)\/messages$/);
      if (msgMatch && req.method === "POST") {
        const convId = Number(msgMatch[1]);
        const conv = await harness.conversation(convId, ctx);
        if (!conv) return json(res, 404, { error: `会话 ${convId} 不存在` });
        const body = await readBody(req);
        if (!body.content || typeof body.content !== "string") return json(res, 400, { error: "content 必填" });
        // 自动起名：标题还是默认的环境名（或 ask-xxx）时，用第一条消息的首行当标题，侧栏才可读（不标 named，不进入 @ 列表）
        let autoTitle;
        const rec = index.get(convId);
        if (rec && !rec.named && isDefaultTitle(rec)) {
          const first = body.content.split("\n").map((l) => l.trim()).find(Boolean);
          if (first) {
            autoTitle = first.length > 40 ? `${first.slice(0, 40)}…` : first;
            await index.patch(convId, { title: autoTitle, named: false });
          }
        }
        const sub = await conv.submit({ type: "input", content: body.content }, ctx);
        return json(res, 202, { submissionId: Number(sub.id), conversationId: convId, ...(autoTitle ? { title: autoTitle } : {}) });
      }

      const abortMatch = path.match(/^\/api\/conversations\/(\d+)\/abort$/);
      if (abortMatch && req.method === "POST") {
        const convId = Number(abortMatch[1]);
        const conv = await harness.conversation(convId, ctx);
        if (!conv) return json(res, 404, { error: `会话 ${convId} 不存在` });
        await conv.abort(ctx);
        return json(res, 200, { ok: true });
      }

      const opMatch = path.match(/^\/api\/conversations\/(\d+)\/(compact|reset|fork|configure|exec)$/);
      if (opMatch && req.method === "POST") {
        const convId = Number(opMatch[1]);
        const op = opMatch[2];
        const conv = await harness.conversation(convId, ctx);
        if (!conv) return json(res, 404, { error: `会话 ${convId} 不存在` });
        const body = await readBody(req);

        if (op === "compact") {
          const taskId = await conv.compact(typeof body.instructions === "string" ? body.instructions : undefined, ctx);
          return json(res, 202, { ok: true, taskId: Number(taskId) });
        }
        if (op === "reset") {
          await conv.reset(typeof body.handoff === "string" ? body.handoff : undefined, ctx);
          return json(res, 200, { ok: true });
        }
        if (op === "fork") {
          const rec = index.get(convId);
          let at = body.atEntryId === undefined ? undefined : Number(body.atEntryId);
          if (at === undefined) {
            const page = await conv.entries({}, 200, undefined, ctx);
            const ids = (page.items ?? []).map((e) => Number(e.id)).filter(Number.isFinite);
            if (ids.length === 0) return json(res, 400, { error: "会话还没有任何 entry，无法 fork" });
            at = Math.max(...ids);
          }
          const forked = await conv.fork(at, { ownership: { kind: "ownerless" } }, ctx);
          if (rec) {
            // fork 的 SessionStateDoc 重置为 initial（mode="execute", worktreePath=null），元数据与工具锁同步对齐，绝不继承父会话的 worktreePath 以免误删
            // fork 是全新会话：不继承 worktree、来源、spawn 派生关系（parentConversationId / spawnDepth）与角色
            const {
              worktreePath: _wp, worktreeBranch: _wb, worktreeRepoRoot: _wr, source: _src, sourceThread: _st,
              archived: _arch, role: _role, parentConversationId: _parent, spawnDepth: _depth, ...baseRec
            } = rec;
            const forkReadOnly = Boolean(cfg.environments?.[rec.env]?.readOnly);
            await harness.commit(async (tx) => {
              await applyModeToolsInTx(tx, forked.id, { mode: "execute", readOnly: forkReadOnly });
              await index.setInTx(tx, Number(forked.id), {
                ...baseRec,
                mode: "execute",
                title: `${rec.title ?? rec.env} (fork)`,
                createdAt: Date.now(),
              });
            }, ctx);
          }
          return json(res, 200, { ok: true, conversationId: Number(forked.id), env: rec?.env ?? null });
        }
        if (op === "configure") {
          const change = {};
          if (body.modelId !== undefined) {
            const provider = body.provider ?? cfg.defaultModel?.provider;
            if (!provider) return json(res, 400, { error: "切换模型需要 provider" });
            change.model = { provider, modelId: body.modelId };
            // 把最近选中的模型也记住为默认（loopback 下）
            if (canWrite && body.setAsDefault) {
              const next = setDefaultModel(cfg, change.model, dir);
              cfg.defaultModel = next.defaultModel;
            }
          }
          if (body.thinkingLevel !== undefined) change.thinkingLevel = body.thinkingLevel;
          if (body.cwd !== undefined) change.cwd = body.cwd;
          if (body.instructions !== undefined) change.instructions = body.instructions;
          if (body.maxTurns !== undefined) change.maxTurns = Number(body.maxTurns);
          if (Object.keys(change).length === 0) return json(res, 400, { error: "没有任何要修改的字段" });
          await conv.configure(change, ctx);
          // 🔴 /cd 同步更新 DurableConvIndex，保证文件树、/exec 与面板头同步
          if (body.cwd !== undefined) await index.patch(convId, { cwd: body.cwd });
          return json(res, 200, { ok: true, changed: Object.keys(change) });
        }
        if (op === "exec") {
          const rec = index.get(convId);
          if (!rec || !cfg.environments?.[rec.env]) return json(res, 400, { error: "该会话没有绑定有效环境" });
          const command = body.command;
          if (typeof command !== "string" || !command.trim()) return json(res, 400, { error: "command 必填" });
          const includeInContext = body.includeInContext === true;
          const execId = typeof body.execId === "string" && body.execId.trim()
            ? body.execId.trim()
            : `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const cwd = body.cwd ?? rec.cwd ?? cfg.environments[rec.env]?.cwd ?? "/";
          const env = await envs.envAsync(rec.env, cwd);
          const startedAt = Date.now();
          let out = "";
          const r = await env.exec(command, {
            cwd,
            onOutput: (t) => { out += t; },
            timeout: Number(body.timeoutSec) || 60,
            spill: { afterBytes: 2 * 1024 * 1024, afterLines: 20_000 },
          }, ctx);
          const durationMs = Date.now() - startedAt;
          if (!r.ok) noteEnvFailure(rec.env, r.error ?? r);
          const projected = projectExec(r, out, command);

          const clippedTranscript = clipTail(projected.output, 128 * 1024, 4000);
          const execData = {
            execId,
            command: command.trim(),
            cwd,
            ok: projected.ok,
            exitCode: projected.exitCode ?? null,
            output: clippedTranscript.text,
            truncated: Boolean(projected.truncated || clippedTranscript.clipped),
            ...(projected.spillPath ? { spillPath: projected.spillPath } : {}),
            ...(projected.error ? { error: projected.error } : {}),
            includeInContext,
            at: startedAt,
            durationMs,
          };

          const entry = includeInContext
            ? {
                kind: "foreman.exec",
                data: execData,
                model: [{
                  role: "user",
                  content: formatExecForModel({ ...execData, rawOutput: projected.output }),
                  timestamp: startedAt,
                }],
              }
            : {
                kind: "foreman.exec",
                data: execData,
              };

          const sub = await conv.submit({ type: "write", entry }, ctx);
          const subRec = await sub.status(ctx);
          return json(res, 200, {
            ...projected,
            cwd,
            durationMs,
            at: startedAt,
            execId,
            includeInContext,
            entryId: subRec.entry !== undefined ? Number(subRec.entry) : null,
            queued: subRec.status === "queued",
          });
        }
      }

      // ---- 文件系统（全部 4 种环境统一支持）----
      const listMatch = path.match(/^\/api\/fs\/([^/]+)\/list$/);
      if (listMatch && req.method === "GET") {
        const envName = decodeURIComponent(listMatch[1]);
        if (!cfg.environments?.[envName]) return json(res, 404, { error: `未知环境: ${envName}` });
        const target = url.searchParams.get("path") ?? cfg.environments[envName].cwd ?? "/";
        const env = await envs.envAsync(envName, target);
        const r = await env.listDir(target, ctx);
        if (!r.ok) {
          noteEnvFailure(envName, r.error ?? "listDir 失败");
          return json(res, 200, { ok: false, error: r.error?.code ?? r.error?.message ?? "listDir 失败" });
        }
        return json(res, 200, {
          ok: true,
          path: target,
          entries: r.value.map(projectFileInfo).sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name)),
        });
      }

      const readMatch = path.match(/^\/api\/fs\/([^/]+)\/read$/);
      if (readMatch && req.method === "GET") {
        const envName = decodeURIComponent(readMatch[1]);
        if (!cfg.environments?.[envName]) return json(res, 404, { error: `未知环境: ${envName}` });
        const target = url.searchParams.get("path");
        if (!target) return json(res, 400, { error: "path 必填" });
        const cwd = cfg.environments[envName].cwd ?? "/";
        const env = await envs.envAsync(envName, cwd);

        if (url.searchParams.get("raw") === "1") {
          const info = await env.fileInfo(target, ctx);
          if (!info.ok) {
            noteEnvFailure(envName, info.error ?? "读取失败");
            return json(res, 200, { ok: false, error: info.error?.message ?? info.error?.code ?? "读取失败" });
          }
          if (info.value?.kind === "directory" || info.value?.type === "directory" || info.value?.isDir) {
            return json(res, 200, { ok: false, error: "不能编辑目录" });
          }
          if ((info.value?.size ?? 0) > MAX_EDIT_BYTES) {
            return json(res, 200, {
              ok: false,
              tooLarge: true,
              size: info.value.size,
              error: `文件超过 ${Math.round(MAX_EDIT_BYTES / 1024)} KB 编辑上限，保持只读`,
            });
          }
          const binRes = await env.readBinaryFile(target, ctx);
          if (!binRes.ok) {
            noteEnvFailure(envName, binRes.error ?? "读取失败");
            return json(res, 200, { ok: false, error: binRes.error?.message ?? binRes.error?.code ?? "读取失败" });
          }
          const buf = Buffer.from(binRes.value);
          if (buf.byteLength > MAX_EDIT_BYTES) {
            return json(res, 200, {
              ok: false,
              tooLarge: true,
              size: buf.byteLength,
              error: `文件超过 ${Math.round(MAX_EDIT_BYTES / 1024)} KB 编辑上限，保持只读`,
            });
          }
          const sampleLen = Math.min(buf.length, 8192);
          for (let i = 0; i < sampleLen; i++) {
            if (buf[i] === 0) {
              return json(res, 200, { ok: false, binary: true, error: "检测到二进制文件，暂不支持编辑" });
            }
          }
          const sha256 = createHash("sha256").update(buf).digest("hex");
          return json(res, 200, {
            ok: true,
            path: target,
            content: buf.toString("utf8"),
            sha256,
            size: buf.byteLength,
          });
        }

        const maxLines = Number(url.searchParams.get("maxLines") ?? 2000);
        const r = await env.readTextLines(target, { maxLines }, ctx);
        if (!r.ok) {
          noteEnvFailure(envName, r.error ?? "读取失败");
          return json(res, 200, { ok: false, error: r.error?.code ?? r.error?.message ?? "读取失败" });
        }
        return json(res, 200, { ok: true, path: target, lines: r.value, truncated: r.value.length >= maxLines });
      }

      const writeMatch = path.match(/^\/api\/fs\/([^/]+)\/write$/);
      if (writeMatch && req.method === "POST") {
        if (!canWrite) return denyRemote(res);
        const envName = decodeURIComponent(writeMatch[1]);
        if (!cfg.environments?.[envName]) return json(res, 404, { error: `未知环境: ${envName}` });
        const body = await readBody(req);
        const target = String(body.path ?? "").trim();
        if (!target) return json(res, 400, { error: "path 必填" });
        if (typeof body.content !== "string") return json(res, 400, { error: "content 必须是字符串" });
        const writeBuf = Buffer.from(body.content, "utf8");
        if (writeBuf.byteLength > MAX_EDIT_BYTES) {
          return json(res, 400, { error: `文件内容超过 ${Math.round(MAX_EDIT_BYTES / 1024)} KB 上限` });
        }

        const cwd = cfg.environments[envName].cwd ?? "/";
        const env = await envs.envAsync(envName, cwd);

        if (body.createOnly === true) {
          const ex = await env.exists(target, ctx);
          if (ex.ok && ex.value) {
            return json(res, 409, { error: "文件已存在，请换一个路径或直接打开编辑", exists: true });
          }
        }

        if (body.createParents === true || body.createOnly === true) {
          const parent = dirname(target);
          if (parent && parent !== "." && parent !== "/" && parent !== target) {
            const mk = await env.createDir(parent, { recursive: true }, ctx);
            if (!mk.ok) {
              noteEnvFailure(envName, mk.error ?? "创建父目录失败");
              return json(res, 400, { error: mk.error?.message ?? mk.error?.code ?? "创建父目录失败" });
            }
          }
        }

        if (typeof body.expectedSha256 === "string" && body.expectedSha256) {
          const cur = await env.readBinaryFile(target, ctx);
          if (cur.ok) {
            const curSha = createHash("sha256").update(Buffer.from(cur.value)).digest("hex");
            if (curSha !== body.expectedSha256) {
              return json(res, 409, {
                error: "文件在打开后已被外部修改",
                conflict: true,
                currentSha256: curSha,
              });
            }
          }
        }

        const wr = await env.writeFile(target, body.content, ctx);
        if (!wr.ok) {
          noteEnvFailure(envName, wr.error ?? "写入失败");
          return json(res, 400, { error: wr.error?.message ?? wr.error?.code ?? "写入失败" });
        }
        const sha256 = createHash("sha256").update(writeBuf).digest("hex");
        return json(res, 200, { ok: true, path: target, sha256, size: writeBuf.byteLength });
      }

      // ---- 主机上的容器列表（添加环境时校验容器名；只读，限本机） ----
      const containersMatch = path.match(/^\/api\/hosts\/([^/]+)\/containers$/);
      if (containersMatch && req.method === "GET") {
        const hostName = decodeURIComponent(containersMatch[1]);
        if (hostName !== "local" && !cfg.hosts?.[hostName]) return json(res, 404, { error: `未知主机: ${hostName}` });
        try {
          const containers = await envs.listContainers(hostName);
          return json(res, 200, { containers });
        } catch (e) {
          return json(res, 502, { error: String(e?.message ?? e) });
        }
      }

      // ---- git ----
      const gitMatch = path.match(/^\/api\/git\/([^/]+)\/(status|diff|log)$/);
      if (gitMatch && req.method === "GET") {
        const envName = decodeURIComponent(gitMatch[1]);
        const what = gitMatch[2];
        if (!cfg.environments?.[envName]) return json(res, 404, { error: `未知环境: ${envName}` });
        const cwd = url.searchParams.get("cwd") ?? cfg.environments[envName].cwd;
        if (!cwd) return json(res, 400, { error: "该环境没有配置 cwd" });
        const env = await envs.envAsync(envName, cwd);
        const modeParam = url.searchParams.get("mode");
        const mode = modeParam === "patch" || modeParam === "numstat" ? modeParam : "stat";
        const file = url.searchParams.get("file");
        const limit = Math.min(100, Math.max(1, Math.round(Number(url.searchParams.get("limit") ?? 20) || 20)));
        const argv = what === "status"
          ? ["git", "status", "--porcelain=v1", "-b"]
          : what === "log"
            ? ["git", "--no-pager", "log", "-n", String(limit), "--oneline"]
            : ["git", "--no-pager", "diff", "--no-color",
               ...(mode === "patch" ? [] : mode === "numstat" ? ["--numstat"] : ["--stat"]),
               ...(file ? ["--", file] : [])];
        let out = "";
        const r = await env.exec(argv, {
          cwd,
          onOutput: (t) => { out += t; },
          timeout: 30,
          spill: { afterBytes: 2 * 1024 * 1024, afterLines: 20_000 },
        }, ctx);
        const view = projectExec(r, out, argv);
        if (!r.ok) noteEnvFailure(envName, r.error ?? view.error ?? "git 失败");
        return json(res, 200, { ...view, output: truncate(view.output, 512 * 1024) });
      }

      // ---- 静态资源 ----
      if (req.method === "GET" && webRoot) return serveStatic(res, webRoot, path);

      json(res, 404, { error: `没有这个端点: ${req.method} ${path}` });
    } catch (error) {
      const message = String(error?.message ?? error);
      if (!res.headersSent) json(res, 500, { error: message });
      else { try { res.end(); } catch { /* 已断开 */ } }
      console.error(`[server] ${req.method} ${path} 失败: ${message}`);
    }
  });

  // WebSocket 升级与多路复用分发
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    if (url.pathname !== "/api/ws") {
      socket.destroy();
      return;
    }
    const wsAuth = checkWsAuth(req, url, authToken);
    if (!wsAuth.ok) {
      socket.write(`HTTP/1.1 ${wsAuth.status} ${wsAuth.status === 403 ? "Forbidden" : "Unauthorized"}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", (ws) => {
    ws.__subs = new Map();
    ws.__alive = true;
    wsClients.add(ws);
    sendWs(ws, { type: "connected", at: Date.now() });

    ws.on("pong", () => { ws.__alive = true; });
    ws.on("message", (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.type === "ping") {
        sendWs(ws, { type: "pong", at: Date.now() });
        return;
      }
      if (msg.type === "sub" && typeof msg.channel === "string") {
        void subscribeWsChannel(ws, msg.channel);
        return;
      }
      if (msg.type === "unsub" && typeof msg.channel === "string") {
        const off = ws.__subs.get(msg.channel);
        if (off) {
          try { off(); } catch { /* ignore */ }
          ws.__subs.delete(msg.channel);
        }
      }
    });

    ws.on("close", () => {
      wsClients.delete(ws);
      for (const off of ws.__subs.values()) {
        try { off(); } catch { /* ignore */ }
      }
      ws.__subs.clear();
    });
  });

  const wsBeat = setInterval(() => {
    for (const ws of wsClients) {
      if (ws.__alive === false) {
        try { ws.terminate(); } catch { /* ignore */ }
        continue;
      }
      ws.__alive = false;
      try { ws.ping(); } catch { /* ignore */ }
    }
  }, WS_HEARTBEAT_MS);
  wsBeat.unref?.();

  const envProbeTimer = setInterval(() => {
    if (hasEnvsSubscriber()) triggerDueProbes(false);
  }, Math.max(2000, Math.min(probeIntervalMs, 15_000)));
  envProbeTimer.unref?.();

  await new Promise((listen) => server.listen(port, host, listen));
  const address = server.address();
  const origin = `http://${address.address}:${address.port}`;
  serverOrigin = origin;

  return {
    server,
    wss,
    hub,
    origin,
    port: address.port,
    refreshEnvs: async () => {
      await Promise.all(Object.keys(cfg.environments ?? {}).map((n) => probeEnv(n)));
      return envSnapshot();
    },
    async close() {
      clearInterval(envProbeTimer);
      clearInterval(wsBeat);
      for (const ws of wsClients) {
        try { ws.close(); } catch { /* ignore */ }
      }
      wsClients.clear();
      await hub.closeAll();
      await new Promise((r) => wss.close(r));
      await new Promise((r) => server.close(r));
    },
  };
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error("请求体过大")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolveBody({});
      try { resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch (e) { reject(new Error(`请求体不是合法 JSON: ${e.message}`)); }
    });
    req.on("error", reject);
  });
}

function serveStatic(res, root, urlPath) {
  const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
  const full = resolve(root, normalize(rel));
  if (!full.startsWith(resolve(root) + sep) && full !== resolve(root)) {
    return json(res, 403, { error: "禁止访问" });
  }
  if (!existsSync(full) || !statSync(full).isFile()) {
    const index = join(root, "index.html");
    if (existsSync(index) && !urlPath.startsWith("/api/")) {
      res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
      return res.end(readFileSync(index));
    }
    return json(res, 404, { error: `未找到 ${urlPath}` });
  }
  const type = MIME[extname(full).toLowerCase()] ?? "application/octet-stream";
  const isAsset = urlPath.startsWith("/assets/");
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control": isAsset ? "public, max-age=31536000, immutable" : "no-store",
  });
  res.end(readFileSync(full));
}

function clipTail(text, maxBytes, maxLines) {
  const raw = String(text ?? "");
  if (!raw) return { text: "", clipped: false, omittedLines: 0 };
  const allLines = raw.split("\n");
  let lines = allLines;
  let omittedLines = 0;
  let clipped = false;
  if (maxLines && lines.length > maxLines) {
    omittedLines = lines.length - maxLines;
    lines = lines.slice(-maxLines);
    clipped = true;
  }
  let out = lines.join("\n");
  if (maxBytes && Buffer.byteLength(out, "utf8") > maxBytes) {
    const buf = Buffer.from(out, "utf8");
    out = buf.subarray(Math.max(0, buf.length - maxBytes)).toString("utf8");
    const nl = out.indexOf("\n");
    if (nl >= 0 && nl < out.length - 1) out = out.slice(nl + 1);
    clipped = true;
  }
  return { text: out, clipped, omittedLines };
}

function formatExecForModel({ command, cwd, ok, exitCode, rawOutput, error, truncated }) {
  const clipped = clipTail(rawOutput, 24 * 1024, 250);
  const header = `Ran \`${command}\`${cwd ? ` (cwd: ${cwd})` : ""} — exit code ${exitCode ?? (ok ? 0 : "unknown")}`;
  const notes = [];
  if (clipped.clipped || truncated) {
    notes.push(
      clipped.omittedLines > 0
        ? `(output truncated; showing last lines, ~${clipped.omittedLines} earlier lines omitted)`
        : "(output truncated to tail)",
    );
  }
  if (error) notes.push(`Error: ${error}`);
  const body = clipped.text ? clipped.text : "(no output)";
  return [header, ...notes, "```", body, "```"].join("\n");
}

export { DEFAULT_PORT, DEFAULT_HOST };
