/**
 * 原生 Pi Provider 自动发现、热重载、登录引擎与 Prompt 模板加载。
 *
 * 设计目标：
 *   1. 与第三方 Provider 扩展完全解耦 —— 不在 package.json 硬编码依赖。
 *   2. 自动扫描本地已安装的 Pi 扩展（~/.pi/agent/settings.json、~/.pi/agent/extensions、
 *      工作区 node_modules 里带 `pi.extensions` 的包、全局 npm node_modules、config.providerExtensions）。
 *   3. 用 jiti alias 强绑定 @earendil-works/pi-ai 到本项目唯一副本，避免双副本 instanceof 失效。
 *   4. 凭据与模型目录直接复用 ~/.pi/agent/auth.json 与 models-store.json，与原生 `pi` CLI 完全互通。
 */
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FileCredentialStore, FileModelsStore, piAgentDir } from "./stores.mjs";

const PI_AI_SUBPATHS = [
  "@earendil-works/pi-ai",
  "@earendil-works/pi-ai/compat",
  "@earendil-works/pi-ai/models",
  "@earendil-works/pi-ai/oauth",
  "@earendil-works/pi-ai/session-resources",
];

function buildPiAiAlias() {
  const alias = {};
  for (const spec of PI_AI_SUBPATHS) {
    try {
      alias[spec] = fileURLToPath(import.meta.resolve(spec));
    } catch { /* 可选子路径忽略 */ }
  }
  return alias;
}

/** 扫描一个 node_modules 目录里所有带 pi.extensions 的包 */
function scanNodeModulesForPiPackages(nmDir, out) {
  if (!nmDir || !existsSync(nmDir)) return;
  let entries;
  try {
    entries = readdirSync(nmDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory() && !e.isSymbolicLink()) continue;
    if (e.name.startsWith(".")) continue;
    const full = join(nmDir, e.name);
    if (e.name.startsWith("@")) {
      scanNodeModulesForPiPackages(full, out);
      continue;
    }
    const pkgFile = join(full, "package.json");
    if (existsSync(pkgFile)) {
      try {
        const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
        if (Array.isArray(pkg?.pi?.extensions) && pkg.pi.extensions.length > 0) {
          out.push({ source: pkg.name ?? e.name, dir: full, pkg });
        }
      } catch { /* 忽略坏 package.json */ }
    }
  }
}

/** 解析单个包目录或文件路径里的 extension 入口 */
function resolvePackageExtensions(targetPath, agentDir, outErrors) {
  const entries = [];
  let abs = targetPath;
  if (!isAbsolute(abs)) {
    const candidates = [
      resolve(agentDir, abs),
      resolve(process.cwd(), abs),
      join(agentDir, "node_modules", abs),
      join(process.cwd(), "node_modules", abs),
      join(dirname(process.execPath), "..", "lib", "node_modules", abs),
    ];
    abs = candidates.find((c) => existsSync(c)) ?? "";
  }
  if (!abs || !existsSync(abs)) return entries;

  let st;
  try {
    st = statSync(abs);
  } catch (e) {
    outErrors.push(`${targetPath}: ${e.message}`);
    return entries;
  }

  if (st.isFile()) {
    entries.push({ entry: abs, label: targetPath });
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
          if (existsSync(resolved)) entries.push({ entry: resolved, label: pkg.name ?? targetPath });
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
      entries.push({ entry: p, label: targetPath });
      break;
    }
  }
  return entries;
}

/** 收集本地全部待加载的 Pi extension 入口 */
export function discoverExtensionEntries(cfg = {}) {
  const agentDir = piAgentDir();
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

  // 1. ~/.pi/agent/settings.json 的 packages / extensions
  const settingsFile = join(agentDir, "settings.json");
  if (existsSync(settingsFile)) {
    try {
      const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
      const items = [
        ...(Array.isArray(settings.packages) ? settings.packages : []),
        ...(Array.isArray(settings.extensions) ? settings.extensions : []),
      ];
      for (const raw of items) {
        const spec = typeof raw === "string" ? raw : raw?.source;
        if (!spec || typeof spec !== "string") continue;
        const cleaned = spec.replace(/^npm:/, "").replace(/^~(?=\/|$)/, process.env.HOME ?? "");
        // 去掉 npm 包版本号后缀（如 some-pkg@1.2.3，但保留 @scope/name）
        const pkgName = cleaned.startsWith("@")
          ? cleaned.replace(/^(@[^/]+\/[^@]+)@.+$/, "$1")
          : cleaned.replace(/^([^@/]+)@.+$/, "$1");
        for (const item of resolvePackageExtensions(pkgName, agentDir, errors)) {
          addEntry(item.entry, item.label);
        }
      }
    } catch (e) {
      errors.push(`读取 ${settingsFile} 失败: ${e.message}`);
    }
  }

  // 2. ~/.pi/agent/extensions/ 目录
  const extDir = join(agentDir, "extensions");
  if (existsSync(extDir)) {
    try {
      for (const e of readdirSync(extDir, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        const full = join(extDir, e.name);
        if (e.isFile() && /\.(ts|mts|js|mjs)$/.test(e.name)) {
          addEntry(full, `extensions/${e.name}`);
        } else if (e.isDirectory() || e.isSymbolicLink()) {
          for (const item of resolvePackageExtensions(full, agentDir, errors)) {
            addEntry(item.entry, item.label);
          }
        }
      }
    } catch (e) {
      errors.push(`扫描 ${extDir} 失败: ${e.message}`);
    }
  }

  // 3. node_modules 中带 pi.extensions 的包（工作区、~/.pi/agent、全局 npm）
  const nmDirs = [
    join(process.cwd(), "node_modules"),
    join(agentDir, "node_modules"),
    resolve(dirname(process.execPath), "..", "lib", "node_modules"),
  ];
  const pkgs = [];
  for (const nm of nmDirs) scanNodeModulesForPiPackages(nm, pkgs);
  for (const p of pkgs) {
    for (const rel of p.pkg.pi.extensions) {
      const resolved = resolve(p.dir, rel);
      if (existsSync(resolved)) addEntry(resolved, p.source);
    }
  }

  // 4. config.providerExtensions 显式路径
  if (Array.isArray(cfg.providerExtensions)) {
    for (const raw of cfg.providerExtensions) {
      if (typeof raw !== "string" || !raw.trim()) continue;
      const expanded = raw.trim().replace(/^~(?=\/|$)/, process.env.HOME ?? "");
      for (const item of resolvePackageExtensions(expanded, agentDir, errors)) {
        addEntry(item.entry, item.label);
      }
    }
  }

  return { entries: found, errors };
}

/** 构造兼容 Pi 扩展的轻量 ExtensionAPI shim */
function createExtensionApiShim(onProvider) {
  const noop = () => {};
  return {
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
    setActiveTools: noop,
    getCommands: () => [],
    setModel: async () => false,
    getThinkingLevel: () => "medium",
    setThinkingLevel: noop,
    events: { on: noop, emit: noop, off: noop },
  };
}

/** 加载已安装的 Pi 扩展并把其中的 Provider 注册到 models */
export async function loadInstalledPiExtensions(models, cfg = {}) {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    tryNative: true,
    moduleCache: false,
    alias: buildPiAiAlias(),
  });

  const { entries, errors } = discoverExtensionEntries(cfg);
  const discoveredExtensions = [];
  const extensionProviders = new Map(); // providerId -> label

  for (const { entry, label } of entries) {
    try {
      const mod = await jiti.import(entry);
      const init = typeof mod === "function" ? mod : typeof mod?.default === "function" ? mod.default : null;
      if (!init) continue;
      let registered = 0;
      const api = createExtensionApiShim((provider) => {
        models.setProvider(provider);
        extensionProviders.set(provider.id, label);
        registered++;
      });
      await init(api);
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
        await this.#models.login(providerId, authType, interaction, { agentName: "pi-gangway" });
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
