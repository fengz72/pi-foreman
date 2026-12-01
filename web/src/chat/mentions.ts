/**
 * @名字 → 会话。
 *
 * 用户在输入框里写 `@db 看一下 redis 配置`，宿主在发送前把 `@db` 解析成
 * 用 /name 命名过的会话，并在消息末尾追加一段注释，让 agent 用
 * ask_peer（targetConversationId）精确向那个会话提问。答案作为 tool result
 * 回到当前会话 —— 不需要"采纳"、消息流或任何按钮。
 *
 * 寻址规则：
 *   - 只有 /name 显式命名过（title 不是默认的 env / env:cwd）、未归档、不是自己的会话才能被 @；
 *   - 重名时用 `@环境/标题` 消歧。
 */
import type { ConversationMeta } from "@/api/types";

export interface MentionTarget {
  conversationId: number;
  env: string;
  title: string;
}

export function mentionableSessions(conversations: ConversationMeta[], selfId: number): MentionTarget[] {
  const out: MentionTarget[] = [];
  for (const c of conversations) {
    if (c.archived || c.conversationId === selfId) continue;
    const title = c.title?.trim();
    if (!title || title === c.env || title.startsWith(`${c.env}:`)) continue;
    out.push({ conversationId: c.conversationId, env: c.env, title });
  }
  return out;
}

/** 前面是行首或空白；空白与中文标点作为终止符（标题里可以含 `.` `-` 等 ASCII 字符，紧跟的英文标点会被剥掉） */
const MENTION_RE = /(^|\s)@([^\s@，。；：！？、]+)/g;

export function findMentions(text: string): string[] {
  const seen = new Set<string>();
  for (const m of text.matchAll(MENTION_RE)) {
    // `@db,请检查` / `@db.` ：去掉紧跟的英文标点
    const token = m[2].replace(/[.,!?;:]+$/, "");
    if (token) seen.add(token);
  }
  return [...seen];
}

export type MentionResolution =
  | { ok: true; target: MentionTarget }
  | { ok: false; error: string };

/** token 形如 `db` 或 `环境/db` */
export function resolveMention(token: string, sessions: MentionTarget[]): MentionResolution {
  const slash = token.indexOf("/");
  const env = slash === -1 ? undefined : token.slice(0, slash);
  const title = slash === -1 ? token : token.slice(slash + 1);
  const hits = sessions.filter((s) => s.title === title && (!env || s.env === env));
  if (hits.length === 1) return { ok: true, target: hits[0] };
  const qualified = (list: MentionTarget[]) => list.map((s) => `@${s.env}/${s.title}`).join(" / ");
  if (hits.length === 0) {
    const byTitle = sessions.filter((s) => s.title === title);
    if (byTitle.length > 0) {
      return { ok: false, error: `环境 ${env ?? "?"} 下没有 @${title}；可用：${qualified(byTitle)}` };
    }
    const available = sessions.map((s) => `@${s.title}`).join(" ");
    return {
      ok: false,
      error: `没有名为 "${title}" 的会话。先在那个会话里用 /name 命名${available ? `；现在可 @：${available}` : ""}`,
    };
  }
  return { ok: false, error: `@${title} 有 ${hits.length} 个同名会话，请用 @环境/标题 指定：${qualified(hits)}` };
}

export type MentionExpansion =
  | { ok: true; text: string; targets: MentionTarget[] }
  | { ok: false; error: string };

/** 原文不动，末尾追加宿主注释；没有 @ 时原样返回 */
export function expandMentions(text: string, sessions: MentionTarget[], selfEnv: string): MentionExpansion {
  const tokens = findMentions(text);
  if (tokens.length === 0) return { ok: true, text, targets: [] };
  const targets: MentionTarget[] = [];
  const lines: string[] = [];
  for (const token of tokens) {
    // `@db,请检查` / `@db.` 这类英文标点紧跟的情况：去掉尾部标点再试一次
    const r = resolveMention(token, sessions);
    if (!r.ok) return r;
    if (r.target.env === selfEnv) {
      return { ok: false, error: `@${r.target.title} 和当前会话同在环境 ${selfEnv}，直接在这里提问即可（ask_peer 只跨环境）` };
    }
    targets.push(r.target);
    lines.push(`[@${r.target.title} = 环境 "${r.target.env}" 的会话 #${r.target.conversationId}]`);
  }
  lines.push("[以上 @名字 是另一个环境里正在运行的会话。请调用 ask_peer 工具（传 targetConversationId）向其提问，并把回答直接告诉我。]");
  return { ok: true, text: `${text}\n\n──\n${lines.join("\n")}`, targets };
}
