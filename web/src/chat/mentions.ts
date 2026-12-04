/**
 * @名字 → 会话。
 *
 * 用户在输入框里写 `@db 看一下 redis 配置`，宿主在发送前把 `@db` 解析成
 * 用 /name 命名过的会话，并在消息末尾追加一段注释，引导 agent 用
 * `intercom`（to 传 "#id"）按用户意图选择 ask / send(followUp/silent/steer)。
 *
 * 寻址规则：
 *   - 只有 /name 显式命名过（title 不是默认的 env / env:cwd）、未归档、不是自己的会话才能被 @；
 *   - 渐进消歧：全局唯一 `@名字`；跨环境重名 `@环境/名字`；同环境重名 `@名字#id`。
 */
import type { ConversationMeta } from "@/api/types";

export interface MentionTarget {
  conversationId: number;
  env: string;
  title: string;
  cwd?: string | null;
}

export function mentionableSessions(conversations: ConversationMeta[], selfId: number): MentionTarget[] {
  const out: MentionTarget[] = [];
  for (const c of conversations) {
    if (c.archived || c.conversationId === selfId || !c.named) continue;
    const title = c.title?.trim();
    if (!title || title === c.env || title.startsWith(`${c.env}:`)) continue;
    out.push({ conversationId: c.conversationId, env: c.env, title, cwd: c.cwd ?? null });
  }
  return out;
}

export function folderBasename(cwd?: string | null): string | null {
  const trimmed = (cwd ?? "").trim();
  if (!trimmed) return null;
  const parts = trimmed.replace(/\/+$/, "").split("/").filter(Boolean);
  return parts.pop() ?? "/";
}

export function formatMentionToken(target: MentionTarget, sessions: MentionTarget[]): string {
  const sameTitle = sessions.filter((o) => o.title === target.title && o.conversationId !== target.conversationId);
  if (sameTitle.length === 0) return `@${target.title}`;
  const sameEnvTitle = sameTitle.some((o) => o.env === target.env);
  if (!sameEnvTitle) return `@${target.env}/${target.title}`;
  return `@${target.title}#${target.conversationId}`;
}

/** 前面是行首或空白；空白与中文标点作为终止符（标题里可以含 `.` `-` 等 ASCII 字符，紧跟的英文标点在解析失败时回退剥离） */
const MENTION_RE = /(^|\s)@([^\s@，。；：！？、]+)/g;

export function findMentions(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(MENTION_RE)) {
    if (m[2]) seen.add(m[2]);
  }
  return [...seen];
}

export type MentionResolution =
  | { ok: true; target: MentionTarget }
  | { ok: false; error: string };

/** token 形如 `db`、`环境/db`、`db#12` 或 `环境/db#12` */
export function resolveMention(token: string, sessions: MentionTarget[]): MentionResolution {
  const idMatch = /^(.*)#(\d+)$/.exec(token);
  if (idMatch) {
    const prefix = idMatch[1];
    const id = Number(idMatch[2]);
    const hit = sessions.find((s) => s.conversationId === id);
    if (!hit) return { ok: false, error: `没有可 @ 的会话 #${idMatch[2]}` };
    if (prefix) {
      const slash = prefix.indexOf("/");
      const matches = slash === -1
        ? hit.title === prefix
        : hit.env === prefix.slice(0, slash) && hit.title === prefix.slice(slash + 1);
      if (!matches) {
        return { ok: false, error: `会话 #${hit.conversationId} 当前名称为 ${formatMentionToken(hit, sessions)}` };
      }
    }
    return { ok: true, target: hit };
  }

  const slash = token.indexOf("/");
  const env = slash === -1 ? undefined : token.slice(0, slash);
  const title = slash === -1 ? token : token.slice(slash + 1);
  const hits = sessions.filter((s) => s.title === title && (!env || s.env === env));
  if (hits.length === 1) return { ok: true, target: hits[0] };
  if (hits.length === 0) {
    const byTitle = sessions.filter((s) => s.title === title);
    if (byTitle.length > 0) {
      return {
        ok: false,
        error: `环境 ${env ?? "?"} 下没有 @${title}；可用：${byTitle.map((s) => formatMentionToken(s, sessions)).join(" / ")}`,
      };
    }
    const available = sessions.map((s) => formatMentionToken(s, sessions)).join(" ");
    return {
      ok: false,
      error: `没有名为 "${title}" 的会话。先在那个会话里用 /name 命名${available ? `；现在可 @：${available}` : ""}`,
    };
  }
  const describeChoice = (s: MentionTarget) => {
    const folder = folderBasename(s.cwd);
    const sameEnvDup = hits.some((o) => o.env === s.env && o.conversationId !== s.conversationId);
    return `${formatMentionToken(s, sessions)}${sameEnvDup && folder ? ` (${folder})` : ""}`;
  };
  return { ok: false, error: `@${title} 有 ${hits.length} 个同名会话，请指定：${hits.map(describeChoice).join(" / ")}` };
}

export type MentionExpansion =
  | { ok: true; text: string; targets: MentionTarget[] }
  | { ok: false; error: string };

/** 原文不动，末尾追加宿主注释；没有 @ 时原样返回。sessions 需已排除当前会话自身 */
export function expandMentions(text: string, sessions: MentionTarget[]): MentionExpansion {
  const tokens = findMentions(text);
  if (tokens.length === 0) return { ok: true, text, targets: [] };
  const targets: MentionTarget[] = [];
  const lines: string[] = [];
  for (const token of tokens) {
    let r = resolveMention(token, sessions);
    if (!r.ok) {
      const stripped = token.replace(/[.,!?;:]+$/, "");
      if (stripped && stripped !== token) {
        r = resolveMention(stripped, sessions);
      }
    }
    if (!r.ok) {
      const beforePunct = token.replace(/[,!?;:].*$/, "");
      if (beforePunct && beforePunct !== token) {
        r = resolveMention(beforePunct, sessions);
      }
    }
    if (!r.ok) return r;
    targets.push(r.target);
    lines.push(`[@${r.target.title} = 环境 "${r.target.env}" 的会话 #${r.target.conversationId}]`);
  }
  lines.push("[以上 @名字 是另一个会话。请调用 intercom 工具（to 传 \"#<id>\"）：需要立即拿答复继续用 action=\"ask\"；仅派发后续任务或同步信息不用等待用 action=\"send\"（delivery=\"followUp\"）；仅写入参考上下文不唤醒用 delivery=\"silent\"；给正在运行的会话中途纠偏用 delivery=\"steer\"。]");
  return { ok: true, text: `${text}\n\n──\n${lines.join("\n")}`, targets };
}
