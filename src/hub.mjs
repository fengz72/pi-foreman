/**
 * Watch 扇出层。
 *
 * pi 的 WatchHandle.start() 只能装【一个】异步监听器；这里做引用计数扇出，
 * 并显式提供 close() 确保关服时能真正调用上游 handle.stop()。
 */

export class Channel {
  #key;
  #acquire;
  #project;
  #handle = null;
  #snapshot = undefined;
  #subs = new Set();
  #starting = null;
  #error = null;

  constructor(key, acquire, project) {
    this.#key = key;
    this.#acquire = acquire;
    this.#project = project;
  }

  get key() { return this.#key; }
  get subscriberCount() { return this.#subs.size; }
  get snapshot() { return this.#snapshot; }

  subscribe(emit) {
    this.#subs.add(emit);
    if (this.#snapshot !== undefined || this.#error) this.#push(emit);
    if (!this.#handle && !this.#starting) this.#start();
    return () => this.unsubscribe(emit);
  }

  unsubscribe(emit) {
    this.#subs.delete(emit);
    if (this.#subs.size === 0) void this.#stop();
  }

  refresh() {
    if (this.#handle) this.#broadcast();
  }

  async close() {
    this.#subs.clear();
    await this.#stop();
  }

  async #start() {
    this.#starting = (async () => {
      try {
        const handle = await this.#acquire();
        if (this.#subs.size === 0) {
          try { await handle.stop(); } catch { /* already stopped */ }
          return;
        }
        this.#handle = handle;
        this.#snapshot = this.#project(handle.value);
        this.#error = null;
        handle.start(async (call) => {
          if (call.kind !== "value") return;
          this.#snapshot = this.#project(call.value);
          this.#broadcast();
        });
        this.#broadcast();
      } catch (error) {
        this.#error = String(error?.message ?? error);
        this.#handle = null;
        this.#broadcast();
      } finally {
        this.#starting = null;
      }
    })();
    return this.#starting;
  }

  async #stop() {
    const handle = this.#handle;
    this.#handle = null;
    this.#snapshot = undefined;
    if (handle) {
      try { await handle.stop(); } catch { /* 已经停了 */ }
    }
  }

  #broadcast() {
    for (const emit of [...this.#subs]) this.#push(emit);
  }

  #push(emit) {
    try {
      emit(this.#snapshot, { key: this.#key, ...(this.#error ? { error: this.#error } : {}) });
    } catch { /* 订阅者已断开 */ }
  }
}

export class Hub {
  #channels = new Map();

  channel(key, acquire, project) {
    let c = this.#channels.get(key);
    if (!c) {
      c = new Channel(key, acquire, project);
      this.#channels.set(key, c);
    }
    return c;
  }

  stats() {
    return [...this.#channels.values()].map((c) => ({ key: c.key, subscribers: c.subscriberCount }));
  }

  async closeAll() {
    await Promise.all([...this.#channels.values()].map((c) => c.close()));
    this.#channels.clear();
  }
}
