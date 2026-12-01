/**
 * 展示层格式化工具。
 *
 * 约定：所有函数都接受 undefined / null 并返回占位符 "—"，
 * 这样组件里不用到处写三元判断。
 */

const DASH = "—";

/** 相对时间："3 秒前" / "2 分钟前"。将来时间返回 "刚刚"。 */
export function relTime(at: number | null | undefined, now: number = Date.now()): string {
  if (at === null || at === undefined || !Number.isFinite(at)) return DASH;
  const diff = Math.max(0, now - at);
  if (diff < 1500) return "刚刚";
  if (diff < 60_000) return `${Math.round(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

/** 紧凑的相对时间，用于窄徽章："3s" / "2m" / "1h" */
export function relTimeShort(at: number | null | undefined, now: number = Date.now()): string {
  if (at === null || at === undefined || !Number.isFinite(at)) return DASH;
  const diff = Math.max(0, now - at);
  if (diff < 5_000) return "刚刚";
  if (diff < 60_000) return `${Math.round(diff / 1000)}s`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

/** 时长：<1s 显示毫秒，其后逐级降精度 */
export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return DASH;
  if (ms < 0) return DASH;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  if (s < 10) return `${(Math.floor(s * 10) / 10).toFixed(1)}s`;
  if (s < 60) return `${Math.floor(s)}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${String(Math.floor(s % 60)).padStart(2, "0")}s`;
}

/** 倒计时剩余量；已过期返回负值描述 */
export function countdown(until: number | null | undefined, now: number = Date.now()): string {
  if (until === null || until === undefined || !Number.isFinite(until)) return DASH;
  const left = until - now;
  if (left <= 0) return "已到期";
  if (left < 60_000) return `${Math.ceil(left / 1000)}s`;
  if (left < 3_600_000) return `${Math.floor(left / 60_000)}m ${String(Math.ceil((left % 60_000) / 1000)).padStart(2, "0")}s`;
  return `${Math.floor(left / 3_600_000)}h ${String(Math.floor((left % 3_600_000) / 60_000)).padStart(2, "0")}m`;
}

/** 时钟 HH:MM:SS（本地时区） */
export function clockTime(at: number | null | undefined): string {
  if (at === null || at === undefined || !Number.isFinite(at)) return DASH;
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 日期 + 时钟，用于文件 mtime / 会话创建时间 */
export function dateTime(at: number | null | undefined): string {
  if (at === null || at === undefined || !Number.isFinite(at) || at === 0) return DASH;
  const d = new Date(at);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 字节数：B / KB / MB / GB */
export function bytes(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return DASH;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

/** token 数：1234 → 1.2k，1234567 → 1.23M。0 返回 "0"。 */
export function tokens(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return DASH;
  if (n === 0) return "0";
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 2 : 1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

/** 带千分位的整数 */
export function int(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return DASH;
  return n.toLocaleString("zh-CN");
}

/** 毫秒延迟，整数 + 单位 */
export function ms(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n)) return DASH;
  if (n < 1000) return `${Math.round(n)}ms`;
  return `${(n / 1000).toFixed(2)}s`;
}

/** 路径缩短：保留头尾，中间用 … */
export function ellipsize(s: string | null | undefined, max = 48): string {
  if (!s) return DASH;
  if (s.length <= max) return s;
  const head = Math.ceil((max - 1) / 2);
  const tail = Math.floor((max - 1) / 2);
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`;
}

/** 路径父目录 */
export function dirname(p: string | null | undefined): string {
  if (!p) return "/";
  const trimmed = p.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  if (idx <= 0) return "/";
  return trimmed.slice(0, idx);
}

/** JSON 美化；失败时原样返回 */
export function prettyJson(value: unknown, space = 2): string {
  if (value === undefined) return "";
  if (typeof value === "string") {
    try {
      return JSON.stringify(JSON.parse(value), null, space);
    } catch {
      return value;
    }
  }
  try {
    return JSON.stringify(value, null, space);
  } catch {
    return String(value);
  }
}

/** 单行摘要：把多行文本压成一行，用于列表项副标题 */
export function oneLine(s: string | null | undefined, max = 120): string {
  if (!s) return "";
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 上下文窗口 / 最大输出这类「规格数字」：1000000 → 1M，200000 → 200k，128000 → 128k。
 * 和 tokens() 不同 —— 这里不要小数噪音，规格值本来就是整数档。
 */
export function specCount(n: number | null | undefined): string {
  if (n === null || n === undefined || !Number.isFinite(n) || n <= 0) return DASH;
  if (n >= 1_000_000) {
    const m = n / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (n >= 1000) {
    const k = n / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(n);
}

export { DASH };
