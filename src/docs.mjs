/**
 * 基于 pi-durable defineDoc 的 SQLite 事务化持久化状态（彻底取代 conversations.json 与 feed.jsonl）。
 *
 * 两份 session 级文档：
 *   1. ConvMetaDoc (foreman.conv-meta) —— 会话与环境、cwd、标题、归档状态映射（与创建、/cd、fork 同步）
 *   2. AsksDoc     (foreman.asks)      —— 进行中的跨环境提问账本，供 ask_peer 做防环与限深检查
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

/** 读写 AsksDoc 的助手 */
const MAX_ASKS_HISTORY = 250;

export async function upsertAskRecord(harness, ctx, record) {
  await harness.commit(async (tx) => {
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
  }, ctx);
}
