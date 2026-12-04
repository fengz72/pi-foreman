/**
 * 原生 pi 风格的斜杠命令体系。
 *
 * 特点：
 *   - 菜单只保留清晰的一级命令 + ~/.pi/agent/prompts/*.md 模板，不再膨胀成上百个扁平子命令；
 *   - /login、/model、/thinking、/resume 无参数时弹出全键盘模糊搜索 Picker；
 *   - 带参数时直接命令行式执行（如 `/model openai/gpt-4o`、`/login anthropic`）；
 *   - 支持 `/reload` 热重载本地新装的 Pi 扩展，无需重启 serve。
 */
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  unstable_useSlashCommandAdapter,
  useAui,
  type Unstable_SlashCommand,
} from "@assistant-ui/react";
import { api } from "@/api/client";
import type { ModelInfo } from "@/api/types";
import { tokens as fmtTokens } from "@/lib/format";
import { useApp } from "@/state/app-store";
import { expandMentions, mentionableSessions, resolveMention } from "@/chat/mentions";

export const THINKING_LEVELS = [
  "off", "minimal", "low", "medium", "high", "xhigh", "max",
] as const;

export type CommandKind = "immediate" | "prefix" | "picker";

export interface CommandSpec {
  name: string;
  args?: string;
  summary: string;
  kind: CommandKind;
  destructive?: boolean;
}

export const COMMAND_SPECS: CommandSpec[] = [
  { name: "login", args: "[provider]", summary: "登录模型 Provider（复用 ~/.pi/agent/auth.json）", kind: "picker" },
  { name: "logout", args: "[provider]", summary: "退出指定 Provider 登录", kind: "picker" },
  { name: "model", args: "[provider/id]", summary: "切换本会话的模型（支持跨 Provider）", kind: "picker" },
  { name: "thinking", args: "[级别]", summary: "设置思考强度", kind: "picker" },
  { name: "reload", summary: "热重载本地 Pi 扩展与模板", kind: "immediate" },
  { name: "new", args: "[环境]", summary: "新建会话", kind: "immediate" },
  { name: "resume", summary: "搜索并切换历史会话", kind: "picker" },
  { name: "name", args: "<名字>", summary: "给当前会话命名，之后可在别的会话里用 @名字 向它提问", kind: "prefix" },
  { name: "fork", summary: "从最新一条记录分叉出新会话", kind: "immediate" },
  { name: "compact", args: "[说明]", summary: "压缩上下文（异步任务）", kind: "prefix" },
  { name: "reset", args: "[交接摘要]", summary: "清空上下文（破坏性，需确认）", kind: "prefix", destructive: true },
  { name: "abort", summary: "中止当前运行", kind: "immediate" },
  { name: "cd", args: "<路径>", summary: "改本会话的工作目录", kind: "prefix" },
  { name: "instructions", args: "<文本>", summary: "改本会话的系统指令", kind: "prefix" },
  { name: "exec", args: "<命令…>", summary: "直接在远端跑一条命令（!命令 进上下文 / !!命令 仅展示）", kind: "prefix" },
  { name: "skill", args: "<名称> [说明]", summary: "使用指定 Skill 处理当前任务", kind: "prefix" },
  { name: "ask", args: "<@名字> <问题…>", summary: "让本会话通过 intercom 向 @ 的会话协同（等价于消息里直接写 @名字）", kind: "prefix" },
  { name: "send", args: "<@名字> <消息…>", summary: "直接向另一个会话派发消息并执行（零中转，不消耗本会话 token）", kind: "prefix" },
  { name: "steer", args: "<@名字> <纠偏…>", summary: "向正在运行的目标会话中途插话纠偏", kind: "prefix" },
  { name: "note", args: "<@名字> <内容…>", summary: "静默写入目标会话上下文（不唤醒模型，省 token）", kind: "prefix" },
  { name: "intercom", summary: "打开会话间通信面板（查看实时状态 / 直发消息，快捷键 Cmd/Ctrl+Shift+M）", kind: "immediate" },
  { name: "diff", summary: "打开文件面板的 git 视图", kind: "immediate" },
  { name: "usage", summary: "累计 token 摘要（按模型前三）", kind: "immediate" },
  { name: "help", summary: "显示命令列表", kind: "immediate" },
];

const KNOWN = new Set(COMMAND_SPECS.map((c) => c.name));
const COMMAND_RE = /^\/([A-Za-z][A-Za-z0-9._-]*)(?=\s|$)\s*([\s\S]*)$/;

export interface ParsedCommand {
  name: string;
  args: string;
}

export function parseSlashCommand(text: string): ParsedCommand | null {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("!!") && trimmed.length > 2) {
    return { name: "exec-local", args: trimmed.slice(2).trim() };
  }
  if (trimmed.startsWith("!") && trimmed.length > 1) {
    return { name: "exec-ctx", args: trimmed.slice(1).trim() };
  }
  const m = COMMAND_RE.exec(trimmed);
  if (!m) return null;
  return { name: m[1], args: m[2].trim() };
}

export function isSlashText(text: string): boolean {
  return parseSlashCommand(text) !== null;
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const NO_MODELS: ModelInfo[] = [];

export interface SlashCommandOptions {
  refocus?: () => void;
}

export function useSlashCommands(
  conversationId: number,
  envName: string,
  options: SlashCommandOptions = {},
) {
  const app = useApp();
  const aui = useAui();
  const appRef = useRef(app);
  useEffect(() => { appRef.current = app; });

  const models: ModelInfo[] = app.models?.models ?? NO_MODELS;
  const prompts = app.prompts;

  const refocusRef = useRef(options.refocus);
  useEffect(() => { refocusRef.current = options.refocus; });

  const insertPrefix = useCallback(
    (name: string) => {
      setTimeout(() => {
        aui.composer.setText(`/${name} `, { origin: "external" });
        refocusRef.current?.();
      }, 0);
    },
    [aui],
  );

  const execute = useCallback(
    async (rawName: string, rawArgs: string): Promise<void> => {
      const a = appRef.current;
      const name = rawName.toLowerCase();
      const args = rawArgs.trim();

      // 检查是否是 ~/.pi/agent/prompts/*.md 模板
      const tpl = a.prompts.find((p) => p.name.toLowerCase() === name);
      if (tpl && !KNOWN.has(name)) {
        const content = args ? `${tpl.body}\n\n${args}` : tpl.body;
        await api.sendMessage(conversationId, content);
        return;
      }

      if (!KNOWN.has(name)) {
        a.notify({
          tone: "bad",
          title: `未知命令 /${rawName}`,
          detail: `输入 /help 查看全部命令`,
        });
        return;
      }

      const needArgs = (usage: string): boolean => {
        if (args) return false;
        a.notify({ tone: "warn", title: `/${name} 缺少参数`, detail: `用法：/${name} ${usage}` });
        return true;
      };

      try {
        switch (name) {
          case "help":
            a.setHelpOpen(true);
            return;

          case "usage": {
            // 按需拉一次，平时不轮询
            const state = await api.usage();
            const totals = state.totals;
            const top = [...state.models].sort((x, y) => y.totalTokens - x.totalTokens).slice(0, 3);
            a.notify({
              tone: "brand",
              title: `累计 ${fmtTokens(totals.totalTokens)} tokens${totals.cost > 0 ? ` · 费用 ${totals.cost.toFixed(2)}` : ""}`,
              detail: [
                ...top.map((m) => `${m.key} ${fmtTokens(m.totalTokens)}`),
                "上下文占用见输入框底部的 ctx 指示",
              ].join(" · "),
            });
            return;
          }

          case "diff":
            a.openFilesGit();
            return;

          case "login":
            a.openPicker("login", {
              ...(args ? { loginProvider: args } : {}),
              refocus: refocusRef.current,
            });
            return;

          case "logout": {
            if (!args) {
              a.openPicker("login", { refocus: refocusRef.current });
              return;
            }
            await api.logout(args);
            a.reloadModels();
            a.notify({ tone: "ok", title: `已退出 ${args} 登录` });
            return;
          }

          case "reload":
            await a.reloadAll();
            return;

          case "new":
            a.openNewConv(args || envName);
            return;

          case "resume":
            a.openPicker("resume", { refocus: refocusRef.current });
            return;

          case "name": {
            if (needArgs("<会话标题>")) return;
            if (/[\s@，。；：！？、]/.test(args)) {
              a.notify({ tone: "warn", title: "无效的会话名", detail: "会话名不能包含空格、@ 或中文标点" });
              return;
            }
            await a.renameConversationTitle(conversationId, args);
            a.notify({ tone: "ok", title: `会话已命名为 ${args}`, detail: "现在可以在别的会话里用 @" + args + " 向它提问" });
            return;
          }

          case "abort": {
            const res = await api.abort(conversationId);
            a.notify({
              tone: res.ok ? "ok" : "warn",
              title: res.ok ? `已请求中止会话 #${conversationId}` : "中止请求未被接受",
            });
            return;
          }

          case "compact": {
            const res = await api.compact(conversationId, args || undefined);
            a.notify({
              tone: res.ok ? "brand" : "bad",
              title: res.ok ? "已发起上下文压缩" : "压缩未被接受",
              detail: res.taskId !== undefined ? `任务 #${res.taskId}` : undefined,
            });
            return;
          }

          case "skill": {
            if (needArgs("<Skill名称> [补充说明]")) return;
            const [skillName, ...rest] = args.split(/\s+/);
            const extra = rest.join(" ").trim();
            const prompt = extra
              ? `请先使用 read_skill 或 read 工具读取 Skill "${skillName}" 的完整规范并严格按其步骤执行：${extra}`
              : `请先使用 read_skill 或 read 工具读取 Skill "${skillName}" 的完整说明，再结合当前上下文应用它。`;
            await api.sendMessage(conversationId, prompt);
            return;
          }

          case "model": {
            if (!args) {
              a.openPicker("model", { refocus: refocusRef.current });
              return;
            }
            const list = a.models?.models ?? [];
            const match = findModelByQuery(list, args);
            if (!match) {
              a.notify({
                tone: "bad",
                title: `找不到已登录模型 "${args}"`,
                detail: "可输入 /model 打开列表，或 /login 登录新 Provider。",
              });
              return;
            }
            const res = await api.configure(conversationId, {
              provider: match.provider,
              modelId: match.id,
              setAsDefault: true,
            });
            if (res.ok) a.setModelOverride(conversationId, match.provider, match.id);
            a.notify({
              tone: res.ok ? "ok" : "bad",
              title: res.ok ? `已切换到 ${match.provider}/${match.id}` : "切换模型失败",
              detail: res.ok ? "下一次生成生效" : "服务端返回 ok=false",
            });
            return;
          }

          case "thinking": {
            if (!args) {
              a.openPicker("thinking", { refocus: refocusRef.current });
              return;
            }
            const level = args.toLowerCase();
            if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
              a.notify({
                tone: "bad",
                title: `无效的思考级别「${args}」`,
                detail: `可选：${THINKING_LEVELS.join(" / ")}`,
              });
              return;
            }
            const res = await api.configure(conversationId, { thinkingLevel: level });
            if (res.ok) a.setThinkingOverride(conversationId, level);
            a.notify({
              tone: res.ok ? "ok" : "bad",
              title: res.ok ? `思考级别已设为 ${level}` : "设置思考级别失败",
              detail: res.ok ? "下一次生成生效" : "服务端返回 ok=false",
            });
            return;
          }

          case "intercom":
            a.openIntercom();
            return;

          case "send":
          case "steer":
          case "note": {
            const delivery = name === "note" ? "silent" : name === "steer" ? "steer" : "followUp";
            if (needArgs("<@名字> <内容…>")) return;
            const sp = args.search(/\s/);
            const rawToken = (sp === -1 ? args : args.slice(0, sp)).replace(/^@/, "");
            const body = sp === -1 ? "" : args.slice(sp + 1).trim();
            if (!body) {
              a.notify({ tone: "warn", title: `/${name} 缺少消息内容`, detail: `用法：/${name} @名字 <内容>` });
              return;
            }
            let targetTo = "";
            if (/^#?\d+$/.test(rawToken)) {
              targetTo = `#${rawToken.replace(/^#/, "")}`;
            } else {
              const resolved = resolveMention(rawToken, mentionableSessions(a.conversations, conversationId));
              if (!resolved.ok) {
                a.notify({ tone: "warn", title: "无法解析 @会话", detail: resolved.error });
                return;
              }
              targetTo = `#${resolved.target.conversationId}`;
            }
            const res = await api.intercomSend({
              fromConversationId: conversationId,
              to: targetTo,
              message: body,
              delivery,
            });
            if (!res.ok) {
              a.notify({ tone: "bad", title: `/${name} 发送失败`, detail: res.error });
              return;
            }
            a.notify({
              tone: "ok",
              title: `已发送给 ${res.toEnv} #${res.toConversationId}`,
              detail: delivery === "silent" ? "已静默写入上下文（未唤醒）" : delivery === "steer" ? "已中途纠偏" : `投递状态：${res.status}`,
            });
            return;
          }

          case "ask": {
            if (needArgs("<@名字> <问题…>")) return;
            const sp = args.search(/\s/);
            const token = (sp === -1 ? args : args.slice(0, sp)).replace(/^@/, "");
            const question = sp === -1 ? "" : args.slice(sp + 1).trim();
            if (!question) {
              a.notify({ tone: "warn", title: "/ask 缺少问题", detail: "用法：/ask @名字 <问题>" });
              return;
            }
            const expanded = expandMentions(`@${token} ${question}`, mentionableSessions(a.conversations, conversationId));
            if (!expanded.ok) {
              a.notify({ tone: "warn", title: "无法解析 @会话", detail: expanded.error });
              return;
            }
            await api.sendMessage(conversationId, expanded.text);
            return;
          }

          case "exec-ctx":
          case "exec-local":
          case "exec": {
            if (needArgs("<要执行的命令>")) return;
            const includeInContext = name === "exec-ctx";
            const execId = `exec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            a.startPendingExec({ execId, conversationId, command: args, includeInContext });
            try {
              const res = await api.execInConversation(conversationId, args, { includeInContext, execId });
              a.finishPendingExec(execId, res);
              if (!res.ok) {
                a.notify({
                  tone: "bad",
                  title: `命令失败（退出码 ${res.exitCode ?? "?"}）`,
                  detail: res.error,
                });
              } else if (res.queued) {
                a.notify({
                  tone: "brand",
                  title: "命令输出已排队，将在当前轮结束后进入上下文",
                });
              }
            } catch (err) {
              const msg = describe(err);
              a.finishPendingExec(execId, {
                ok: false,
                command: args,
                output: "",
                error: msg,
                includeInContext,
              });
              a.notify({ tone: "bad", title: "命令执行失败", detail: msg });
            }
            return;
          }

          case "fork": {
            const res = await api.fork(conversationId);
            if (!res.ok || res.conversationId === undefined) {
              a.notify({ tone: "bad", title: "分叉失败" });
              return;
            }
            a.openConversation({
              conversationId: res.conversationId,
              env: res.env ?? envName,
              title: `分叉自 #${conversationId}`,
            });
            a.notify({ tone: "ok", title: `已分叉出会话 #${res.conversationId}` });
            return;
          }

          case "reset":
            a.requestReset({
              conversationId,
              envLabel: a.envLabel(envName),
              ...(args ? { handoff: args } : {}),
            });
            return;

          case "cd": {
            if (needArgs("<绝对路径>")) return;
            const res = await api.configure(conversationId, { cwd: args });
            a.reloadBootstrap();
            a.notify({
              tone: res.ok ? "ok" : "bad",
              title: res.ok ? `工作目录已改为 ${args}` : "修改工作目录失败",
              detail: res.ok ? "后续工具调用与文件面板已同步到新目录。" : "服务端返回 ok=false",
            });
            return;
          }

          case "instructions": {
            if (needArgs("<系统指令文本>")) return;
            const res = await api.configure(conversationId, { instructions: args });
            a.notify({
              tone: res.ok ? "ok" : "bad",
              title: res.ok ? "系统指令已更新" : "更新系统指令失败",
            });
            return;
          }
        }
      } catch (e) {
        a.notify({ tone: "bad", title: `/${name} 执行失败`, detail: describe(e) });
      }
    },
    [conversationId, envName],
  );

  const runText = useCallback(
    async (text: string): Promise<boolean> => {
      const parsed = parseSlashCommand(text);
      if (!parsed) return false;
      await execute(parsed.name, parsed.args);
      return true;
    },
    [execute],
  );

  // 一级清晰菜单 + Pi Prompt 模板
  const commands = useMemo<Unstable_SlashCommand[]>(() => {
    const out: Unstable_SlashCommand[] = [];
    for (const spec of COMMAND_SPECS) {
      const usage = spec.args ? `/${spec.name} ${spec.args}` : `/${spec.name}`;
      if (spec.kind === "prefix") {
        out.push({
          id: spec.name,
          description: `${spec.summary} · ${usage}`,
          execute: () => insertPrefix(spec.name),
        });
      } else {
        out.push({
          id: spec.name,
          description: spec.summary,
          execute: () => {
            void execute(spec.name, "");
            refocusRef.current?.();
          },
        });
      }
    }
    for (const tpl of prompts) {
      if (KNOWN.has(tpl.name.toLowerCase())) continue;
      out.push({
        id: tpl.name,
        description: `[模板] ${tpl.description}`,
        execute: () => {
          void execute(tpl.name, "");
          refocusRef.current?.();
        },
      });
    }
    return out;
  }, [execute, insertPrefix, prompts, models.length]);

  const slash = unstable_useSlashCommandAdapter({ commands, removeOnExecute: true });

  return {
    adapter: slash.adapter,
    action: slash.action,
    runText,
    isCommand: isSlashText,
  };
}

function findModelByQuery(list: ModelInfo[], query: string): ModelInfo | undefined {
  const q = query.trim().toLowerCase();
  if (q.includes("/")) {
    const [p, ...rest] = q.split("/");
    const id = rest.join("/");
    const exact = list.find((m) => m.provider.toLowerCase() === p && m.id.toLowerCase() === id);
    if (exact) return exact;
    return list.find((m) => m.provider.toLowerCase() === p && m.id.toLowerCase().includes(id));
  }
  return (
    list.find((m) => m.id.toLowerCase() === q) ??
    list.find((m) => m.id.toLowerCase().includes(q) || m.name.toLowerCase().includes(q))
  );
}
