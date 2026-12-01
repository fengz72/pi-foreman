/**
 * 复用 pi coding-agent 已有的凭据与模型目录文件。
 *
 * 关键事实（来自 pi-ai 的类型定义）：
 *   - `~/.pi/agent/auth.json` 的形状就是 pi-ai 的 `Credential`
 *     （"One type-tagged credential per provider — the shape of today's auth.json"）
 *   - `~/.pi/agent/models-store.json` 的值就是 `ModelsStoreEntry`
 * 所以不需要重新登录，直接适配即可。
 *
 * ⚠️ CredentialStore.modify 要求「按 provider id 互斥，若底层支持则跨进程互斥」。
 *    这里用进程内的 promise 链做串行化 + 原子写。跨进程互斥没做（pi 自己也是
 *    best-effort：文档明说 "Best-effort stores ... are valid implementations"）。
 *    如果 pi 和 gangway 同时刷新同一个 provider 的 token，理论上会互相覆盖。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** pi coding-agent 的数据目录（与 pi 自己用的环境变量同名，保持一致） */
export function piAgentDir() {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

function readJson(file) {
  if (!existsSync(file)) return {};
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, file);
}

/** 按 key 串行化 read-modify-write */
class KeyMutex {
  #chains = new Map();
  run(key, fn) {
    const prev = this.#chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // 链尾清理，避免 Map 无限增长
    this.#chains.set(key, next.catch(() => {}));
    return next;
  }
}

export class FileCredentialStore {
  #file;
  #mutex = new KeyMutex();

  constructor(file = join(piAgentDir(), "auth.json")) {
    this.#file = file;
  }

  get file() {
    return this.#file;
  }

  async read(providerId) {
    return readJson(this.#file)[providerId];
  }

  async list() {
    const all = readJson(this.#file);
    return Object.entries(all)
      .filter(([, c]) => c && typeof c.type === "string")
      .map(([providerId, c]) => ({ providerId, type: c.type }));
  }

  async modify(providerId, fn) {
    return this.#mutex.run(providerId, async () => {
      const all = readJson(this.#file);
      const current = all[providerId];
      const next = await fn(current);
      if (next === undefined) return current;
      all[providerId] = next;
      writeJsonAtomic(this.#file, all);
      return next;
    });
  }

  async delete(providerId) {
    await this.#mutex.run(providerId, async () => {
      const all = readJson(this.#file);
      if (!(providerId in all)) return;
      delete all[providerId];
      writeJsonAtomic(this.#file, all);
    });
  }
}

export class FileModelsStore {
  #file;

  constructor(file = join(piAgentDir(), "models-store.json")) {
    this.#file = file;
  }

  get file() {
    return this.#file;
  }

  async read(providerId) {
    return readJson(this.#file)[providerId];
  }

  async write(providerId, entry) {
    const all = readJson(this.#file);
    all[providerId] = entry;
    writeJsonAtomic(this.#file, all);
  }
}
