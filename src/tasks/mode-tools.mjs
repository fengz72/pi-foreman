/**
 * 引擎级模式状态机（§5.4）：
 *   1. section("foreman-mode") —— 每次请求前读取 SessionStateDoc，注入当前模式（plan / execute / readOnly）的行为说明；
 *   2. applyModeToolsInTx     —— mode=plan 或 readOnly 环境下，用 configure({ tools: { remove } }) 物理移除 write / edit；
 *   3. submit_plan / ask_user —— 写入 SessionStateDoc 后 control.terminate，本轮立即停机、不再多发一次模型请求；
 *   4. report_artifacts       —— 记录 branch / commit / PR 等产物，不中断 run。
 *
 * 🔴 AgentChange.tools 接受 ToolRegistration[]（applyChange 读 .name），不能传字符串。
 *
 * 角色预设（scout / worker / reviewer，见 roles.mjs）：role 的 readOnly 与环境 readOnly 同样物理移除 write / edit，
 * role 的 instructions 追加在模式说明之后，始终注入。
 */
import { LiveDoc, configure, defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { SessionStateDoc } from "../docs.mjs";
import { activeSubmissionId } from "../projection.mjs";
import { getRolePreset } from "../roles.mjs";

/** plan / readOnly 模式下物理移除的编码工具（真实的 ToolRegistration 对象，而非字符串名） */
export const READ_ONLY_REMOVED_TOOLS = CodingTools.tools.filter(
  (t) => t.name === "write" || t.name === "edit",
);

/** 在已打开的事务内按模式裁剪 / 恢复工具集：plan 或 readOnly → 移除 write / edit；否则恢复完整工具集 */
export async function applyModeToolsInTx(tx, conversationId, { mode, readOnly = false }) {
  if (mode === "plan" || readOnly) {
    await configure(tx, conversationId, { tools: { remove: READ_ONLY_REMOVED_TOOLS } });
  } else {
    await configure(tx, conversationId, { tools: null });
  }
}

const READ_ONLY_RULES = [
  "The `write` and `edit` tools are disabled for this session. Do NOT modify files or any state via `bash` or shell commands either; inspect only.",
  "Produce your findings as text; if a change is required, describe it as a plan for the operator instead of applying it.",
].join("\n");

const PLAN_INSTRUCTION = [
  "mode=plan is active: the `write` and `edit` tools are physically disabled for this session.",
  "Only inspect / read the codebase and produce an implementation plan. Do NOT modify files via `bash`.",
  "You MUST call `submit_plan` to submit { summary, files, testPlan, risks } and finish this turn",
  "(or call `ask_user` if a critical decision is required before a plan can be written).",
].join("\n");

const EXECUTE_INSTRUCTION = [
  "mode=execute is active: implement cleanly, run the relevant tests, and call `report_artifacts` when producing branch / commit / PR outputs.",
  "Use `ask_user(target=\"mentor\")` for deep technical blockers and `ask_user(target=\"user\")` only for destructive / irreversible / high-cost / product-ambiguity confirmations.",
].join("\n");

export function createModeToolsExtension({ cfg, getIndex } = {}) {
  const modeSection = section("foreman-mode", async (input, context) => {
    let state;
    try {
      state = await input.read.snapshot(SessionStateDoc, input.conversationId, context);
    } catch {
      return undefined;
    }
    const rec = getIndex?.()?.get(Number(input.conversationId));
    const envCfg = rec?.env ? cfg?.environments?.[rec.env] : undefined;
    const mode = state?.mode ?? "execute";
    // 角色：SessionStateDoc 优先，其次会话元数据（MCP / spawn 建会话时写入）
    const role = state?.role ?? rec?.role ?? null;
    const preset = getRolePreset(cfg, role);
    const readOnly = Boolean(envCfg?.readOnly || preset?.readOnly);
    const roleInstructions = preset?.instructions ? `\n\n${preset.instructions}` : "";
    if (readOnly) {
      // 只读的来源要说准：是环境只读，还是本会话套用了只读角色（scout / reviewer）
      const cause = envCfg?.readOnly
        ? "this environment is configured `readOnly: true`"
        : `this session runs the "${role}" role preset, which is read-only`;
      return `mode=readOnly: ${cause}.\n${READ_ONLY_RULES}${roleInstructions}`;
    }
    if (mode === "plan") return PLAN_INSTRUCTION + roleInstructions;
    return EXECUTE_INSTRUCTION + roleInstructions;
  });

  /** 读取本轮活跃 submissionId + 会话状态文档（两者都在调用方传入的 tx 内） */
  async function readTurnState(tx, api) {
    const submissionId = activeSubmissionId(await tx.doc(LiveDoc, api.conversationId));
    const state = await tx.doc(SessionStateDoc, api.conversationId);
    return { submissionId, state };
  }

  const submitPlanTool = defineTool({
    name: "submit_plan",
    description: "Submit the implementation plan (mode=plan) and end this turn. Fields: summary, files, testPlan, risks (optional).",
    parameters: obj({
      summary: str({ description: "Concise plan summary" }),
      files: arr(str({ description: "File path to create or change" }), { description: "Files to create or change" }),
      testPlan: str({ description: "How the change will be verified" }),
      risks: opt(arr(str({ description: "Risk or open question" }), { description: "Risks and open questions" })),
    }),
    execute: async (args, api, context) => {
      await api.commit(async (tx) => {
        const { submissionId, state } = await readTurnState(tx, api);
        state.submittedPlan = {
          summary: args.summary,
          files: [...args.files],
          testPlan: args.testPlan,
          ...(args.risks ? { risks: [...args.risks] } : {}),
          submissionId,
          at: api.now(),
        };
      }, context);
      return { output: [{ type: "text", text: "Plan submitted and turn terminated." }], control: { terminate: true } };
    },
  });

  const askUserTool = defineTool({
    name: "ask_user",
    description:
      "Escalate a decision and end this turn. target=\"user\" for destructive / irreversible / high-cost / product-ambiguity confirmations; "
      + "target=\"mentor\" for deep technical blockers the mentor must inspect. The operator replies in a later turn.",
    parameters: obj({
      target: oneOf(["user", "mentor"], { description: "Who should answer" }),
      question: str({ description: "The question or blocker, self-contained" }),
      options: opt(arr(str({ description: "Option" }), { description: "Concrete options to choose from" })),
      context: opt(str({ description: "Extra context the responder needs" })),
    }),
    execute: async (args, api, context) => {
      await api.commit(async (tx) => {
        const { submissionId, state } = await readTurnState(tx, api);
        state.pendingDecision = {
          target: args.target,
          question: args.question,
          ...(args.options ? { options: [...args.options] } : {}),
          ...(args.context ? { context: args.context } : {}),
          submissionId,
          at: api.now(),
        };
      }, context);
      return {
        output: [{ type: "text", text: `Decision escalated to ${args.target}. Waiting for reply.` }],
        control: { terminate: true },
      };
    },
  });

  const reportArtifactsTool = defineTool({
    name: "report_artifacts",
    description:
      "Record the outputs of this work (branch, commit, prUrl, prTitle, prBody, testSummary) on the session. Does not end the turn; "
      + "call it before your final answer.",
    parameters: obj({
      branch: opt(str({ description: "Git branch the work lives on" })),
      commit: opt(str({ description: "Commit SHA" })),
      prUrl: opt(str({ description: "Pull request URL, if one was opened" })),
      prTitle: opt(str({ description: "Pull request title" })),
      prBody: opt(str({ description: "Pull request body" })),
      testSummary: opt(str({ description: "What was tested and the result" })),
    }),
    execute: async (args, api, context) => {
      const cleaned = {};
      for (const key of ["branch", "commit", "prUrl", "prTitle", "prBody", "testSummary"]) {
        const v = args[key];
        if (typeof v === "string" && v.trim()) cleaned[key] = v.trim();
      }
      await api.commit(async (tx) => {
        const { submissionId, state } = await readTurnState(tx, api);
        state.artifacts = { ...(state.artifacts ?? {}), ...cleaned, submissionId, updatedAt: api.now() };
      }, context);
      return { output: [{ type: "text", text: "Artifacts recorded." }] };
    },
  });

  return defineExtension({
    name: "foreman-mode-tools",
    sections: [modeSection],
    tools: [submitPlanTool, askUserTool, reportArtifactsTool],
  });
}
