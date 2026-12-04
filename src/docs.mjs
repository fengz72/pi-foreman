/**
 * 基于 pi-durable defineDoc 的 SQLite 事务化持久化状态（彻底取代 conversations.json 与 feed.jsonl）。
 *
 * 三份 session 级文档 + 一份会话级文档：
 *   1. ConvMetaDoc         (foreman.conv-meta)     —— 会话与环境、cwd、标题、归档状态映射（与创建、/cd、fork 同步）
 *   2. AsksDoc             (foreman.asks)          —— 跨会话通信（intercom）/ ask_teacher / spawn 子会话账本，供防环与限深检查
 *   3. McpIdempotencyDoc   (foreman.mcp-idempotency) —— MCP foreman_run 的 requestId 幂等表（LRU）
 *   4. SessionStateDoc     (foreman.session-state)  —— 会话级引擎状态机：mode / role / worktree / plan / decision / artifacts
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineDoc } from "@earendil-works/pi-durable";

export const ConvMetaDoc = defineDoc({
  kind: "foreman.conv-meta",
  version: 1,
  scope: "session",
  initial: () => ({ items: {} }),
  checkpointWhen: (_val, ops) => ops.length > 20,
});

export const AsksDoc = defineDoc({
  kind: "foreman.asks",
  version: 1,
  scope: "session",
  initial: () => ({ items: {}, order: [] }),
  checkpointWhen: (_val, ops) => ops.length > 30,
});

export const McpIdempotencyDoc = defineDoc({
  kind: "foreman.mcp-idempotency",
  version: 1,
  scope: "session",
  initial: () => ({ items: {}, order: [] }),
  checkpointWhen: (_val, ops) => ops.length > 30,
});

/**
 * 在已打开的事务内登记 / 更新一条 requestId 幂等记录（LRU：命中则移到末尾，超过 maxEntries 淘汰最旧）。
 * 与「创建会话」在同一事务内调用，才能保证并发重入只创建一个会话。
 */
export async function recordIdempotencyInTx(tx, requestId, entry, maxEntries = 500) {
  const doc = await tx.doc(McpIdempotencyDoc);
  const key = String(requestId);
  doc.items[key] = { ...(doc.items[key] ?? {}), ...entry };
  const at = doc.order.indexOf(key);
  if (at >= 0) doc.order.splice(at, 1);
  doc.order.push(key);
  while (doc.order.length > maxEntries) {
    const drop = doc.order.shift();
    if (drop !== undefined) delete doc.items[drop];
  }
  return doc.items[key];
}

/** 在已打开的事务内删除一条 requestId 幂等记录（会话创建后续失败需要回滚登记时使用） */
export async function removeIdempotencyInTx(tx, requestId) {
  const doc = await tx.doc(McpIdempotencyDoc);
  const key = String(requestId);
  delete doc.items[key];
  const at = doc.order.indexOf(key);
  if (at >= 0) doc.order.splice(at, 1);
}

/**
 * 会话级引擎状态机（latest-only；fork 出的新会话回到 initial，不继承父会话的 mode / plan / artifacts）。
 */
export const SessionStateDoc = defineDoc({
  kind: "foreman.session-state",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    mode: "execute",
    role: null,
    worktreePath: null,
    worktreeBranch: null,
    submittedPlan: null,
    pendingDecision: null,
    artifacts: null,
  }),
  checkpointWhen: () => true,
});

/**
 * 会话元数据索引：内存热缓存 + SQLite durable doc 持久化。
 * 首次加载时若文档为空且磁盘有旧 conversations.json，自动一次性迁移导入。
 */
export class DurableConvIndex {
  #harness;
  #dir;
  #ctx;
  #cache = new Map();

  constructor(harness, dir, ctx) {
    this.#harness = harness;
    this.#dir = dir;
    this.#ctx = ctx;
  }

  async load() {
    const snap = await this.#harness.snapshot(ConvMetaDoc, this.#ctx);
    const items = snap?.items ?? {};
    const count = Object.keys(items).length;

    if (count === 0) {
      const legacyFile = join(this.#dir, "conversations.json");
      if (existsSync(legacyFile)) {
        try {
          const raw = JSON.parse(readFileSync(legacyFile, "utf8"));
          if (raw && typeof raw === "object" && Object.keys(raw).length > 0) {
            await this.#harness.commit(async (tx) => {
              const doc = await tx.doc(ConvMetaDoc);
              for (const [k, v] of Object.entries(raw)) {
                doc.items[String(k)] = v;
              }
            }, this.#ctx);
            for (const [k, v] of Object.entries(raw)) {
              this.#cache.set(Number(k), v);
            }
            return;
          }
        } catch { /* 忽略坏旧文件 */ }
      }
    }

    this.#cache.clear();
    for (const [k, v] of Object.entries(items)) {
      this.#cache.set(Number(k), v);
    }
  }

  get(conversationId) {
    return this.#cache.get(Number(conversationId));
  }

  /** 在已打开的事务内写入（例如创建会话 / fork 时同事务落盘） */
  async setInTx(tx, conversationId, record) {
    const id = Number(conversationId);
    const doc = await tx.doc(ConvMetaDoc);
    doc.items[String(id)] = record;
    this.#cache.set(id, record);
  }

  async set(conversationId, record) {
    const id = Number(conversationId);
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(ConvMetaDoc);
      doc.items[String(id)] = record;
    }, this.#ctx);
    this.#cache.set(id, record);
    return record;
  }

  async patch(conversationId, partial) {
    const id = Number(conversationId);
    const prev = this.#cache.get(id);
    if (!prev) return null;
    const next = { ...prev, ...partial };
    await this.set(id, next);
    return next;
  }

  async delete(conversationId) {
    const id = Number(conversationId);
    if (!this.#cache.has(id)) return false;
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(ConvMetaDoc);
      delete doc.items[String(id)];
    }, this.#ctx);
    this.#cache.delete(id);
    return true;
  }

  /** 在已打开的事务内删除（与其他文档写入保持同一事务），同步内存缓存 */
  async deleteInTx(tx, conversationId) {
    const id = Number(conversationId);
    const doc = await tx.doc(ConvMetaDoc);
    delete doc.items[String(id)];
    this.#cache.delete(id);
  }

  forEnv(envName, { includeArchived = false } = {}) {
    return [...this.#cache.entries()]
      .filter(([, v]) => v.env === envName && (includeArchived || !v.archived))
      .map(([id, v]) => ({ conversationId: id, ...v }));
  }

  all({ includeArchived = false } = {}) {
    return [...this.#cache.entries()]
      .filter(([, v]) => includeArchived || !v.archived)
      .map(([id, v]) => ({ conversationId: id, ...v }));
  }
}

/** AsksDoc 的历史条数上限 */
const MAX_ASKS_HISTORY = 250;

const asksListeners = new Set();
let asksNotifyTimer = null;

export function onAsksChanged(fn) {
  asksListeners.add(fn);
  return () => asksListeners.delete(fn);
}

export function notifyAsksChanged() {
  if (asksNotifyTimer !== null) {
    clearTimeout(asksNotifyTimer);
    asksNotifyTimer = null;
  }
  for (const fn of asksListeners) {
    try { fn(); } catch { /* ignore */ }
  }
}

function scheduleAsksChanged() {
  if (asksListeners.size === 0 || asksNotifyTimer !== null) return;
  asksNotifyTimer = setTimeout(() => {
    asksNotifyTimer = null;
    notifyAsksChanged();
  }, 25);
  asksNotifyTimer.unref?.();
}

/**
 * 在已打开的事务内写入 / 更新一条 ask 记录（intercom / ask_teacher / spawn 共用），并按 MAX_ASKS_HISTORY 截断历史。
 */
export async function appendAskInTx(tx, record) {
  const doc = await tx.doc(AsksDoc);
  const key = String(record.id);
  const exists = Boolean(doc.items[key]);
  doc.items[key] = { ...(doc.items[key] ?? {}), ...record };
  if (!exists) {
    doc.order.push(key);
    while (doc.order.length > MAX_ASKS_HISTORY) {
      const drop = doc.order.shift();
      if (drop !== undefined) delete doc.items[drop];
    }
  }
  scheduleAsksChanged();
  return doc.items[key];
}

/** 在已打开的事务内删除一条 ask 记录（spawn / intercom 登记后续失败需要回滚占位时使用），同步维护 order */
export async function removeAskInTx(tx, askId) {
  const doc = await tx.doc(AsksDoc);
  const key = String(askId);
  delete doc.items[key];
  const at = doc.order.indexOf(key);
  if (at >= 0) doc.order.splice(at, 1);
  scheduleAsksChanged();
}

/** 读写 AsksDoc 的助手 */
export async function upsertAskRecord(harness, ctx, record) {
  await harness.commit(async (tx) => {
    await appendAskInTx(tx, record);
  }, ctx);
  notifyAsksChanged();
}
