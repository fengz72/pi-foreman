/**
 * ask_teacher（§5.5）：Agent 在当前轮内向更强的本地顾问 CLI（codex / gemini）要一条快速提示。
 *
 * - 顾问 CLI 固定跑在宿主机（foreman serve 所在机器），用异步 node:child_process spawn + AbortSignal，严禁 spawnSync；
 * - replay: "unsafe"：宿主机重启后绝不重放，避免重复调用付费外部 CLI；
 * - 复用 AsksDoc 记账：按会话最多 teacherMaxCalls（默认 5）次；同 (who, question, context) 已回答过的直接返回缓存；
 * - 记录带本轮 submissionId，settle() 的 consultations[] 只回传本轮回写。
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { LiveDoc, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { AsksDoc, appendAskInTx } from "../docs.mjs";
import { activeSubmissionId, truncate } from "../projection.mjs";

export const TEACHER_QUOTA_PER_CONV = 5;
export const DEFAULT_TEACHER_TIMEOUT_MS = 300_000;

/** 每个 IO 流在内存里最多保留的字节数 */
const STREAM_CAP_BYTES = 256 * 1024;

const DEFAULT_TEACHERS = Object.freeze({
  codex: Object.freeze({ command: "codex", args: ["exec", "-"] }),
  gemini: Object.freeze({ command: "gemini", args: ["-p", "-"] }),
});

export function teacherSpec(cfg, who) {
  const override = cfg?.peer?.teachers?.[who];
  const base = DEFAULT_TEACHERS[who];
  if (override) {
    return {
      command: override.command,
      args: Array.isArray(override.args) ? [...override.args] : base?.args ?? [],
      ...(override.timeoutMs !== undefined ? { timeoutMs: override.timeoutMs } : {}),
    };
  }
  return base ? { ...base, args: [...base.args] } : null;
}

export function teacherDedupKey({ who, question, context }) {
  return createHash("sha256").update(JSON.stringify([
    who,
    String(question ?? "").trim(),
    String(context ?? "").trim(),
  ])).digest("hex");
}

/**
 * 异步运行顾问 CLI：stdin 喂 prompt，stdout / stderr 各最多保留 STREAM_CAP_BYTES，退出码非 0 或 spawn 失败视为失败。
 * signal 触发时（本轮 abort 或超时）子进程被 kill，统一按失败返回。
 */
function runTeacherProcess(spec, input, signal) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve({ ...result, stdout: stdout.trim(), stderr: stderr.trim() });
    };
    const append = (which, chunk) => {
      const cur = which === "out" ? stdout : stderr;
      if (Buffer.byteLength(cur, "utf8") >= STREAM_CAP_BYTES) return;
      const next = cur + String(chunk);
      if (which === "out") stdout = next.slice(0, STREAM_CAP_BYTES);
      else stderr = next.slice(0, STREAM_CAP_BYTES);
    };

    let child;
    try {
      child = spawn(spec.command, spec.args ?? [], { stdio: ["pipe", "pipe", "pipe"], signal });
    } catch (e) {
      finish({ ok: false, error: `spawn ${spec.command} 失败: ${e?.message ?? e}` });
      return;
    }
    child.stdout?.on("data", (d) => append("out", d));
    child.stderr?.on("data", (d) => append("err", d));
    // 子进程提前退出时 stdin 写入会 EPIPE，忽略：以退出码为准
    child.stdin?.on("error", () => {});
    child.on("error", (err) => {
      const aborted = signal?.aborted === true || err?.name === "AbortError";
      finish({ ok: false, error: aborted ? "顾问 CLI 超时或被中止" : `spawn ${spec.command} 失败: ${err?.message ?? err}` });
    });
    child.on("close", (code, sig) => {
      finish({
        ok: code === 0,
        ...(code === 0 ? {} : { error: `exit code ${code ?? `signal ${sig ?? "?"}`}` }),
      });
    });
    child.stdin?.end(input);
  });
}

export function createTeacherToolsExtension({ cfg, getIndex } = {}) {
  const askTeacherTool = defineTool({
    name: "ask_teacher",
    description:
      "Ask a stronger local advisor (codex | gemini) for a quick hint without leaving your current turn. "
      + "Attach a minimal reproduction as context. Limited per session; identical questions return the cached reply.",
    parameters: obj({
      who: oneOf(["codex", "gemini"], { description: "Which advisor to ask" }),
      question: str({ description: "Clear, self-contained question" }),
      context: opt(str({ description: "Minimal reproduction / relevant code or error output" })),
    }),
    replay: "unsafe",
    execute: async (args, api, context) => {
      const convId = Number(api.conversationId);
      const question = String(args.question ?? "");
      const questionText = question.trim();
      if (!questionText) {
        return { output: [{ type: "text", text: "question 不能为空" }], isError: true };
      }

      // 1. 已有的 teacher 记录：去重 + 配额
      const asksSnap = await api.snapshot(AsksDoc, context);
      const convTeacherAsks = Object.values(asksSnap?.items ?? {}).filter(
        (a) => a && a.kind === "teacher" && Number(a.fromConversationId) === convId,
      );
      const dedupKey = teacherDedupKey({ who: args.who, question, context: args.context });
      const cached = convTeacherAsks.find((a) => a.dedupKey === dedupKey && a.status === "answered" && a.answer);
      if (cached) {
        return {
          output: [{ type: "text", text: `[Reply from ${args.who} (cached)]\n${cached.answer}` }],
          details: { who: args.who, cached: true },
        };
      }

      const maxQuota = cfg?.peer?.teacherMaxCalls ?? TEACHER_QUOTA_PER_CONV;
      if (convTeacherAsks.length >= maxQuota) {
        return {
          isError: true,
          output: [{ type: "text", text: `已达到当前会话 ask_teacher 调用上限 (${maxQuota})，请自行推进或调用 ask_user(target="mentor")` }],
        };
      }

      // 2. 顾问命令
      const spec = teacherSpec(cfg, args.who);
      if (!spec) {
        return { output: [{ type: "text", text: `Unknown teacher: ${args.who}` }], isError: true };
      }
      const timeoutMs = spec.timeoutMs ?? DEFAULT_TEACHER_TIMEOUT_MS;
      const signals = [context?.abortSignal, AbortSignal.timeout(timeoutMs)].filter(Boolean);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];

      // 3. 异步子进程
      const rec = getIndex?.()?.get(convId);
      const fromEnv = rec?.env ?? "unknown";
      const askId = randomUUID();
      const startedAt = api.now();
      const input = args.context ? `${question}\n\nContext:\n${args.context}` : question;
      const run = await runTeacherProcess(spec, input, signal);
      const elapsedMs = api.now() - startedAt;

      const answerText = run.ok ? run.stdout : "";
      const errText = run.ok
        ? ""
        : `[${args.who}] ${run.error ?? "failed"}${run.stderr ? `: ${truncate(run.stderr, 1000)}` : ""}`;

      // 4. 记账（成功与失败都记录：失败也占用配额，避免反复调用损坏的二进制）
      const status = run.ok && answerText ? "answered" : "failed";
      await api.commit(async (tx) => {
        const submissionId = activeSubmissionId(await tx.doc(LiveDoc, api.conversationId));
        await appendAskInTx(tx, {
          id: askId,
          kind: "teacher",
          source: "agent-tool",
          who: args.who,
          status,
          fromEnv,
          fromConversationId: convId,
          submissionId,
          dedupKey,
          question: truncate(question, 2000),
          ...(status === "answered"
            ? { answer: truncate(answerText, 4000) }
            : { error: truncate(errText || `[${args.who}] 没有返回任何内容`, 1000) }),
          elapsedMs,
          createdAt: startedAt,
          updatedAt: api.now(),
        });
      }, context).catch(() => {});

      if (status !== "answered") {
        return { isError: true, output: [{ type: "text", text: errText || `[${args.who}] 没有返回任何内容` }] };
      }
      return {
        output: [{ type: "text", text: `[Reply from ${args.who}]\n${answerText}` }],
        details: { who: args.who, elapsedMs, cached: false },
      };
    },
  });

  return defineExtension({
    name: "foreman-teacher-tools",
    tools: [askTeacherTool],
  });
}
