/**
 * 原生 Pi Provider 自动发现、热重载、登录引擎与 Prompt 模板加载。
 *
 * 设计目标：
 *   1. 扩展发现完全交给 Pi 自己的解析器（DefaultPackageManager.resolve）：settings.json 登记的
 *      npm / 本地 / git 包、`extensions` 启停覆盖、~/.pi/agent/extensions/ 自动发现，与 `pi` CLI 看到的一致。
 *      foreman 不安装任何包（缺包只提示），只读 user scope（项目 scope 需要交互式信任，非交互场景不碰）。
 *   2. `config.providerExtensions` 是 foreman 自己的扩展点，追加在 Pi 解析结果之后。
 *   3. 用 jiti alias 把扩展对 @earendil-works/* 的 import 绑定到本项目唯一副本，避免双副本 instanceof 失效，
 *      并让依赖 pi-coding-agent / pi-tui 的扩展也能加载。
 *   4. 凭据与模型目录直接复用 ~/.pi/agent/auth.json 与 models-store.json，与原生 `pi` CLI 完全互通。
 *   5. 解析器版本随本包依赖走；本机 Pi 版本与依赖版本不一致时由 detectPiRuntimeSkew() 提示升级。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultPackageManager, SettingsManager, VERSION as PI_CODING_AGENT_VERSION } from "@earendil-works/pi-coding-agent";
import { FileCredentialStore, FileModelsStore, piAgentDir } from "./stores.mjs";

/** 扩展代码里允许出现的 Pi 运行时 specifier，统一 alias 到本项目的副本（与 Pi 自身的 jiti alias 对齐） */
const PI_ALIAS_SPECIFIERS = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/models",
  "@earendil-works/pi-ai/oauth",
  "@earendil-works/pi-ai/providers/all",
  "@earendil-works/pi-ai/session-resources",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-tui",
  "@earendil-works/pi-mcp",
  "typebox",
  "typebox/compile",
  "typebox/value",
];

const LEGACY_ALIAS_MAP = [
  ["@mariozechner/pi-coding-agent", "@earendil-works/pi-coding-agent"],
  ["@mariozechner/pi-agent-core", "@earendil-works/pi-agent-core"],
  ["@mariozechner/pi-tui", "@earendil-works/pi-tui"],
  ["@mariozechner/pi-ai", "@earendil-works/pi-ai"],
  ["@mariozechner/pi-ai/compat", "@earendil-works/pi-ai/compat"],
  ["@mariozechner/pi-ai/models", "@earendil-works/pi-ai/models"],
  ["@mariozechner/pi-ai/oauth", "@earendil-works/pi-ai/oauth"],
  ["@mariozechner/pi-ai/providers/all", "@earendil-works/pi-ai/providers/all"],
  ["@sinclair/typebox", "typebox"],
  ["@sinclair/typebox/compile", "typebox/compile"],
  ["@sinclair/typebox/value", "typebox/value"],
];

function buildPiAlias() {
  const alias = {};
  for (const spec of PI_ALIAS_SPECIFIERS) {
    try {
      alias[spec] = fileURLToPath(import.meta.resolve(spec));
    } catch { /* 可选依赖忽略 */ }
  }
  const codingAgentEntry = alias["@earendil-works/pi-coding-agent"];
  if (codingAgentEntry) {
    const extView = join(dirname(codingAgentEntry), "core/extensions/pi-ai-extension-view.js");
    if (existsSync(extView)) {
      alias["@earendil-works/pi-ai"] = extView;
      alias["@earendil-works/pi-ai/compat"] = extView;
    }
  }
  for (const [legacySpec, canonicalSpec] of LEGACY_ALIAS_MAP) {
    if (alias[canonicalSpec]) alias[legacySpec] = alias[canonicalSpec];
  }
  return alias;
}

/** 解析 config.providerExtensions 里单个目录、文件路径或包名的 extension 入口 */
function resolvePackageExtensions(targetPath, { cwd = process.cwd(), agentDir = piAgentDir() } = {}, outErrors) {
  const entries = [];
  let abs = targetPath.replace(/^~(?=\/|$)/, homedir());
  if (!isAbsolute(abs)) {
    const candidates = [
      resolve(cwd, abs),
      resolve(agentDir, abs),
      join(cwd, "node_modules", abs),
      join(agentDir, "node_modules", abs),
      join(agentDir, "npm", "node_modules", abs),
      join(dirname(process.execPath), "..", "lib", "node_modules", abs),
    ];
    abs = candidates.find((c) => existsSync(c)) ?? "";
  }
  if (!abs || !existsSync(abs)) {
    outErrors.push(`providerExtensions 路径不存在: ${targetPath}`);
    return entries;
  }

  let st;
  try {
    st = statSync(abs);
  } catch (e) {
    outErrors.push(`${targetPath}: ${e.message}`);
    return entries;
  }

  if (st.isFile()) {
    entries.push({ entry: abs, label: basename(abs) });
    return entries;
  }

  const pkgFile = join(abs, "package.json");
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
      const exts = pkg?.pi?.extensions;
      if (Array.isArray(exts)) {
        for (const rel of exts) {
          const resolved = resolve(abs, rel);
          if (existsSync(resolved)) entries.push({ entry: resolved, label: pkg.name ?? basename(abs) });
        }
        return entries;
      }
    } catch (e) {
      outErrors.push(`${pkgFile}: ${e.message}`);
    }
  }

  for (const fallback of ["index.ts", "index.js", "src/extension.ts", "src/index.ts"]) {
    const p = join(abs, fallback);
    if (existsSync(p)) {
      entries.push({ entry: p, label: basename(abs) });
      break;
    }
  }
  if (!entries.length) outErrors.push(`providerExtensions 目录里没有 extension 入口: ${targetPath}`);
  return entries;
}

/**
 * 收集本地全部待加载的 Pi extension 入口（与 `pi` CLI 一致）。
 *   1. DefaultPackageManager.resolve() → settings.json 登记的包 + ~/.pi/agent/extensions/ 自动发现
 *   2. config.providerExtensions 显式路径
 * 缺少的包不会被安装，只在 errors 里提示。
 */
export async function discoverExtensionEntries(cfg = {}, { cwd = process.cwd(), agentDir = piAgentDir() } = {}) {
  const seen = new Set();
  const found = [];
  const errors = [];

  const addEntry = (entry, label) => {
    let real;
    try {
      real = realpathSync(entry);
    } catch {
      real = resolve(entry);
    }
    if (seen.has(real)) return;
    seen.add(real);
    found.push({ entry: real, label });
  };

  // 1. Pi 自己的解析器
  try {
    const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
    for (const err of settings.drainErrors()) {
      errors.push(`读取 ${err.path ?? "settings.json"} 失败: ${err.error?.message ?? err.error}`);
    }
    const pm = new DefaultPackageManager({ agentDir, cwd, settingsManager: settings });
    const { extensions, installFailures } = await pm.resolve(async (source) => {
      errors.push(`扩展 ${source} 尚未安装（在 Pi 中运行 pi 会自动安装，或手动 npm i -g 后加入 settings）`);
      return "skip";
    });
    for (const f of installFailures ?? []) errors.push(`扩展 ${f.source} 安装失败: ${f.message}`);
    for (const ext of extensions) {
      if (!ext.enabled) continue;
      const source = ext.metadata?.source ?? "";
      const label = !source || source === "local"
        ? basename(ext.path)
        : source.startsWith("auto")
          ? `extensions/${basename(ext.path)}`
          : source.replace(/^npm:/, "");
      addEntry(ext.path, label);
    }
  } catch (e) {
    errors.push(`Pi 扩展解析失败: ${e.message}`);
  }

  // 2. config.providerExtensions 显式路径
  if (Array.isArray(cfg.providerExtensions)) {
    for (const raw of cfg.providerExtensions) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      for (const item of resolvePackageExtensions(raw.trim(), { cwd, agentDir }, errors)) {
        addEntry(item.entry, item.label);
      }
    }
  }

  return { entries: found, errors };
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * 比对本机 Pi 的安装版本与本包内置的解析器版本（pi-coding-agent）。
 * 只读文件与目录名，不加载任何代码。两者不一致时扩展解析规则可能与本机 Pi 不同步。
 */
export function detectPiRuntimeSkew(agentDir = piAgentDir()) {
  const bundled = PI_CODING_AGENT_VERSION ?? null;
  let installed = null;
  try {
    const currentFile = join(agentDir, "install", "current-version");
    if (existsSync(currentFile)) {
      const current = readFileSync(currentFile, "utf8").trim();
      if (SEMVER_RE.test(current)) installed = current;
    }
    if (!installed) {
      const releases = join(agentDir, "install", "releases");
      if (existsSync(releases)) {
        installed = readdirSync(releases).filter((d) => SEMVER_RE.test(d)).sort(compareSemver).pop() ?? null;
      }
    }
  } catch { /* ignore */ }
  return { installed, bundled, skewed: Boolean(installed && bundled && installed !== bundled) };
}

function compareSemver(a, b) {
  const [verA, preA = ""] = a.split("+")[0].split("-", 2);
  const [verB, preB = ""] = b.split("+")[0].split("-", 2);
  const pa = verA.split(".").map(Number);
  const pb = verB.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  if (preA === preB) return 0;
  if (!preA) return 1;
  if (!preB) return -1;
  return preA < preB ? -1 : 1;
}

/** 构造兼容 Pi 扩展的轻量 ExtensionAPI shim（未列出的新 API 方法由 Proxy 兜底为 noop） */
function createExtensionApiShim(onProvider) {
  const noop = () => {};
  const api = {
    registerProvider(idOrProvider, maybeConfig) {
      if (typeof idOrProvider === "string" && maybeConfig && typeof maybeConfig === "object") {
        onProvider({ id: idOrProvider, ...maybeConfig });
      } else if (idOrProvider && typeof idOrProvider === "object" && idOrProvider.id) {
        onProvider(idOrProvider);
      }
    },
    on: noop,
    registerTool: noop,
    registerCommand: noop,
    registerShortcut: noop,
    registerFlag: noop,
    getFlag: () => undefined,
    registerMessageRenderer: noop,
    sendMessage: noop,
    sendUserMessage: noop,
    appendEntry: noop,
    setSessionName: noop,
    getSessionName: () => undefined,
    setLabel: noop,
    exec: async () => ({ stdout: "", stderr: "", code: 1, killed: false }),
    getActiveTools: () => [],
    getAllTools: () => [],
    getSettings: () => ({}),
    getMcpServers: () => [],
    setActiveTools: noop,
    getCommands: () => [],
    setModel: async () => false,
    getThinkingLevel: () => "medium",
    setThinkingLevel: noop,
    events: { on: noop, emit: noop, off: noop },
  };
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (prop in target) return Reflect.get(target, prop, receiver);
      if (typeof prop === "symbol" || prop === "then") return undefined;
      return noop;
    },
  });
}

/** 加载扩展时屏蔽非关键控制台噪音（如工具类扩展的版本提示），PI_FOREMAN_DEBUG=1 时保留 */
async function withMutedExtensionConsole(fn) {
  if (process.env.PI_FOREMAN_DEBUG) return await fn();
  const origLog = console.log;
  const origInfo = console.info;
  const origWarn = console.warn;
  const noop = () => {};
  console.log = noop;
  console.info = noop;
  console.warn = noop;
  try {
    return await fn();
  } finally {
    console.log = origLog;
    console.info = origInfo;
    console.warn = origWarn;
  }
}

/** 加载已安装的 Pi 扩展并把其中的 Provider 注册到 models */
export async function loadInstalledPiExtensions(models, cfg = {}, opts = {}) {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    tryNative: true,
    moduleCache: false,
    alias: buildPiAlias(),
  });

  const { entries, errors } = await discoverExtensionEntries(cfg, opts);
  const discoveredExtensions = [];
  const extensionProviders = new Map(); // providerId -> label

  for (const { entry, label } of entries) {
    try {
      const registered = await withMutedExtensionConsole(async () => {
        const mod = await jiti.import(entry);
        const init = typeof mod === "function" ? mod : typeof mod?.default === "function" ? mod.default : null;
        if (!init) return null;
        let count = 0;
        const api = createExtensionApiShim((provider) => {
          models.setProvider(provider);
          extensionProviders.set(provider.id, label);
          count++;
        });
        await init(api);
        return count;
      });
      if (registered === null) continue;
      discoveredExtensions.push({ label, entry, registeredProviders: registered });
    } catch (e) {
      errors.push(`加载扩展 ${label} (${entry}) 失败: ${e.message}`);
    }
  }

  // 兼容旧 v1 配置显式指定的 providerModule / providerExport
  const legacy = cfg._legacyProviderModule;
  if (legacy?.providerModule) {
    try {
      const mod = await jiti.import(legacy.providerModule);
      const exportName = legacy.providerExport ?? "default";
      const factory = exportName === "default" ? (mod?.default ?? mod) : mod?.[exportName];
      if (typeof factory === "function") {
        const provider = await factory();
        if (provider?.id) {
          models.setProvider(provider);
          extensionProviders.set(provider.id, legacy.providerModule);
          discoveredExtensions.push({ label: legacy.providerModule, entry: legacy.providerModule, registeredProviders: 1 });
        }
      }
    } catch (e) {
      errors.push(`加载兼容 providerModule (${legacy.providerModule}) 失败: ${e.message}`);
    }
  }

  return { discoveredExtensions, extensionProviders, errors };
}

/**
 * 装配 Models 集合：
 *   - fauxOnly / defaultModel.provider === "faux" → 测试假模型
 *   - 否则：43+ pi-ai 内置 Provider + 自动发现的第三方 Pi Provider 扩展
 */
export async function buildModels(cfg = {}, { fauxOnly = false } = {}) {
  const { createModels } = await import("@earendil-works/pi-ai/models");
  const credentials = new FileCredentialStore();
  const modelsStore = new FileModelsStore();

  let faux = null;
  if (fauxOnly || cfg.defaultModel?.provider === "faux") {
    const models = createModels({ credentials, modelsStore });
    const mod = await import("@earendil-works/pi-ai/providers/faux");
    faux = mod.fauxProvider();
    models.setProvider(faux.provider);
    const ext = await loadInstalledPiExtensions(models, cfg);
    return {
      models,
      faux,
      credentials,
      modelsStore,
      discoveredExtensions: ext.discoveredExtensions,
      extensionProviders: ext.extensionProviders,
      errors: ext.errors,
    };
  }

  const { builtinModels } = await import("@earendil-works/pi-ai/providers/all");
  const models = builtinModels({ credentials, modelsStore });
  const ext = await loadInstalledPiExtensions(models, cfg);
  return {
    models,
    faux: null,
    credentials,
    modelsStore,
    discoveredExtensions: ext.discoveredExtensions,
    extensionProviders: ext.extensionProviders,
    errors: ext.errors,
  };
}

/** 刷新已认证动态 Provider 的模型目录 */
export async function refreshAllModels(models, { allowNetwork = true, providers } = {}) {
  const opts = { allowNetwork, signal: AbortSignal.timeout(20_000) };
  if (Array.isArray(providers) && providers.length > 0) opts.providers = providers;
  const result = await models.refresh(opts);
  return {
    aborted: result.aborted,
    errors: [...result.errors.entries()].map(([k, v]) => `${k}: ${v.message}`),
  };
}

/** 热重载扩展与模型目录（/reload） */
export async function reloadProviders(models, cfg = {}) {
  const ext = await loadInstalledPiExtensions(models, cfg);
  const refresh = await refreshAllModels(models, { allowNetwork: true });
  return {
    discoveredExtensions: ext.discoveredExtensions,
    extensionProviders: ext.extensionProviders,
    errors: [...ext.errors, ...refresh.errors],
  };
}

/** 列出所有已注册 Provider 及其当前登录状态 */
export async function listProvidersWithAuth(models, extensionProviders = new Map()) {
  const list = models.getProviders();
  const rows = await Promise.all(
    list.map(async (p) => {
      let check;
      try {
        check = await models.checkAuth(p.id, { signal: AbortSignal.timeout(3000) });
      } catch {
        check = undefined;
      }
      const authTypes = [];
      if (p.auth?.oauth) authTypes.push("oauth");
      if (p.auth?.apiKey) authTypes.push("api_key");
      const canLogin = Boolean(p.auth?.oauth || p.auth?.apiKey?.login);
      let modelCount = 0;
      try {
        modelCount = p.getModels().length;
      } catch { /* ignore */ }
      return {
        id: p.id,
        name: p.name ?? p.id,
        baseUrl: p.baseUrl ?? null,
        authTypes,
        canLogin,
        loggedIn: Boolean(check),
        authType: check?.type ?? null,
        authSource: check?.source ?? null,
        modelCount,
        extension: extensionProviders.get(p.id) ?? null,
      };
    }),
  );
  // 已登录与扩展自带的排在前面
  return rows.sort((a, b) => {
    if (a.loggedIn !== b.loggedIn) return a.loggedIn ? -1 : 1;
    if (Boolean(a.extension) !== Boolean(b.extension)) return a.extension ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

/** 列出当前所有已认证 Provider 的可用模型，附带支持的 thinking levels */
export async function listAvailableModels(models) {
  const { getSupportedThinkingLevels } = await import("@earendil-works/pi-ai/models");
  let available = [];
  try {
    available = await models.getAvailable(undefined, { signal: AbortSignal.timeout(8000) });
  } catch {
    available = [];
  }
  return available.map((m) => {
    let thinkingLevels = ["off", "minimal", "low", "medium", "high"];
    try {
      const levels = getSupportedThinkingLevels(m);
      if (Array.isArray(levels) && levels.length > 0) thinkingLevels = levels;
    } catch { /* ignore */ }
    return { model: m, supportedThinkingLevels: thinkingLevels };
  });
}

/** 解析创建会话时使用的默认模型（允许无模型启动，返回 null） */
export async function resolveDefaultModel(models, cfg = {}) {
  const pref = cfg.defaultModel;
  if (pref?.provider && pref?.modelId) {
    const found = models.getModel(pref.provider, pref.modelId);
    if (found) {
      const auth = await models.checkAuth(pref.provider).catch(() => undefined);
      if (auth || pref.provider === "faux") return { provider: pref.provider, modelId: pref.modelId };
    }
  }
  const available = await models.getAvailable(undefined, { signal: AbortSignal.timeout(5000) }).catch(() => []);
  if (available.length > 0) {
    return { provider: available[0].provider, modelId: available[0].id };
  }
  if (pref?.provider && pref?.modelId) return { provider: pref.provider, modelId: pref.modelId };
  return null;
}

/**
 * 交互式登录会话管理器（把 pi-ai 的 AuthInteraction 映射成 REST + WS 事件，供 Web `/login` 使用）。
 */
export class LoginSessionManager {
  #models;
  #sessions = new Map();
  #onEvent;

  constructor(models, { onEvent } = {}) {
    this.#models = models;
    this.#onEvent = onEvent ?? (() => {});
  }

  setModels(models) {
    this.#models = models;
  }

  getState(loginId) {
    const s = this.#sessions.get(loginId);
    if (!s) return null;
    return {
      loginId: s.id,
      providerId: s.providerId,
      authType: s.authType,
      status: s.status,
      pendingPrompt: s.pendingPrompt,
      events: s.events,
      error: s.error,
    };
  }

  start(providerId, preferredType) {
    const provider = this.#models.getProvider(providerId);
    if (!provider) throw new Error(`未知 provider: ${providerId}`);

    let authType = preferredType;
    if (!authType) {
      if (provider.auth?.oauth) authType = "oauth";
      else if (provider.auth?.apiKey?.login) authType = "api_key";
      else throw new Error(`${providerId} 不支持交互式登录（仅支持环境变量或无认证）`);
    }
    if (authType === "oauth" && !provider.auth?.oauth) throw new Error(`${providerId} 不支持 OAuth 登录`);
    if (authType === "api_key" && !provider.auth?.apiKey?.login) throw new Error(`${providerId} 不支持交互式 API Key 登录`);

    const id = randomUUID();
    const ac = new AbortController();
    const session = {
      id,
      providerId,
      authType,
      status: "running",
      pendingPrompt: null,
      events: [],
      error: null,
      controller: ac,
      resolvePrompt: null,
      rejectPrompt: null,
    };
    this.#sessions.set(id, session);

    const emit = (payload) => this.#onEvent(id, { ...payload, loginId: id, providerId });

    const interaction = {
      signal: ac.signal,
      prompt: (prompt) => {
        if (ac.signal.aborted) return Promise.reject(new Error("已取消登录"));
        return new Promise((res, rej) => {
          session.pendingPrompt = {
            type: prompt.type,
            message: prompt.message,
            placeholder: prompt.placeholder,
            options: prompt.options,
          };
          session.resolvePrompt = res;
          session.rejectPrompt = rej;
          if (prompt.signal) {
            prompt.signal.addEventListener("abort", () => {
              if (session.rejectPrompt === rej) {
                session.pendingPrompt = null;
                session.resolvePrompt = null;
                session.rejectPrompt = null;
                rej(new Error("提示已取消"));
              }
            }, { once: true });
          }
          emit({ kind: "prompt", prompt: session.pendingPrompt });
        });
      },
      notify: (event) => {
        session.events.push(event);
        emit({ kind: "event", event });
      },
    };

    void (async () => {
      try {
        await this.#models.login(providerId, authType, interaction, { agentName: "pi-foreman" });
        await refreshAllModels(this.#models, { allowNetwork: true, providers: [providerId] }).catch(() => {});
        session.status = "done";
        session.pendingPrompt = null;
        emit({ kind: "done" });
      } catch (e) {
        session.status = ac.signal.aborted ? "cancelled" : "error";
        session.pendingPrompt = null;
        session.error = String(e?.message ?? e);
        emit({ kind: "error", error: session.error });
      }
      setTimeout(() => this.#sessions.delete(id), 120_000).unref?.();
    })();

    return this.getState(id);
  }

  reply(loginId, value) {
    const s = this.#sessions.get(loginId);
    if (!s) throw new Error(`登录会话 ${loginId} 不存在或已过期`);
    if (!s.resolvePrompt) throw new Error("当前没有等待输入的步骤");
    const resolveFn = s.resolvePrompt;
    s.pendingPrompt = null;
    s.resolvePrompt = null;
    s.rejectPrompt = null;
    resolveFn(String(value ?? ""));
    return { ok: true };
  }

  cancel(loginId) {
    const s = this.#sessions.get(loginId);
    if (!s) return { ok: false };
    s.controller.abort();
    if (s.rejectPrompt) {
      const rej = s.rejectPrompt;
      s.pendingPrompt = null;
      s.resolvePrompt = null;
      s.rejectPrompt = null;
      rej(new Error("用户取消登录"));
    }
    s.status = "cancelled";
    this.#onEvent(loginId, { kind: "cancelled", loginId, providerId: s.providerId });
    return { ok: true };
  }
}

/** 扫描 ~/.pi/agent/prompts/*.md 模板（对齐原生 pi `/` 菜单） */
export function loadPromptTemplates(agentDir = piAgentDir()) {
  const dir = join(agentDir, "prompts");
  if (!existsSync(dir)) return [];
  const out = [];
  let files;
  try {
    files = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith(".md")) continue;
    const name = f.name.slice(0, -3);
    if (!/^[A-Za-z][A-Za-z0-9._-]*$/.test(name)) continue;
    try {
      const raw = readFileSync(join(dir, f.name), "utf8");
      let description = "";
      let body = raw;
      const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
      if (fm) {
        body = fm[2];
        const dm = /^description:\s*(.+)$/m.exec(fm[1]);
        if (dm) description = dm[1].trim().replace(/^["']|["']$/g, "");
      }
      if (!description) {
        const firstLine = body.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
        description = firstLine.replace(/^#+\s*/, "").slice(0, 60);
      }
      out.push({ name, description: description || "Prompt 模板", body: body.trim() });
    } catch { /* ignore unreadable template */ }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
