/**
 * 目录级上下文扩展（workspace-context + read_skill）：
 *   1. 动态读取当前会话所在目录的远端 `AGENTS.md` + `.agents/skills` + `.pi/skills`；
 *   2. 合并目录配置里勾选的本地个人 Skills；
 *   3. 仅注入简短摘要索引（保持 Prompt Cache 稳定性），需要详情时 Agent 调用 `read` 或 `read_skill`。
 */
import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { resolveWorkspaceFor } from "../config.mjs";
import {
  discoverRemoteWorkspaceContext,
  listLocalSkills,
  readLocalSkill,
} from "../skills.mjs";

export function createWorkspaceExtension({ cfg, getIndex }) {
  const workspaceSection = section("workspace-context", async (input, context) => {
    const index = getIndex?.();
    const rec = index?.get(Number(input.conversationId));
    const envName = rec?.env;
    const cwd = input.agent?.cwd ?? rec?.cwd ?? (envName ? cfg.environments?.[envName]?.cwd : undefined);
    const ws = envName ? resolveWorkspaceFor(cfg, envName, cwd) : null;

    let remote = { agentsMd: null, skills: [] };
    if (input.env && cwd) {
      try {
        remote = await discoverRemoteWorkspaceContext(input.env, cwd, context);
      } catch { /* 目录不可达时不阻断模型对话 */ }
    }

    const disabled = new Set(ws?.disabledSkills ?? []);
    const remoteSkills = remote.skills.filter((s) => !disabled.has(s.name));
    const remoteNames = new Set(remoteSkills.map((s) => s.name));

    const enabledLocalNames = new Set(ws?.skills ?? []);
    const localSkills = enabledLocalNames.size > 0
      ? listLocalSkills().filter((s) => enabledLocalNames.has(s.name) && !remoteNames.has(s.name))
      : [];

    const chunks = [];
    if (ws?.instructions) {
      chunks.push(`<workspace-instructions>\n${ws.instructions}\n</workspace-instructions>`);
    }
    if (remote.agentsMd) {
      chunks.push(`<project-agents-md path="${cwd}/AGENTS.md">\n${remote.agentsMd}\n</project-agents-md>`);
    }

    if (remoteSkills.length > 0 || localSkills.length > 0) {
      const lines = [
        "The following directory skills are available for this workspace. When a task matches one, read its full SKILL.md before acting:",
        ...remoteSkills.map((s) =>
          `- **${s.name}** (workspace \`${s.path}\`): ${s.description || "Use `read` on this file for instructions."}`,
        ),
        ...localSkills.map((s) =>
          `- **${s.name}** (local skill): ${s.description || "Call `read_skill` to load instructions."}`,
        ),
      ];
      chunks.push(`<available-skills>\n${lines.join("\n")}\n</available-skills>`);
    }

    return chunks.length > 0 ? chunks.join("\n\n") : undefined;
  }, { tag: false });

  const readSkillTool = defineTool({
    name: "read_skill",
    description: "Read full instructions (SKILL.md) of a skill enabled for this workspace.",
    parameters: obj({
      name: str({ description: "Skill name from <available-skills>" }),
    }),
    execute: async (args, api, context) => {
      const cleanName = String(args.name ?? "").trim();
      const index = getIndex?.();
      const rec = index?.get(Number(api.conversationId));
      const envName = rec?.env;
      const cwd = rec?.cwd ?? api.env?.cwd ?? (envName ? cfg.environments?.[envName]?.cwd : undefined);

      // 先尝试从远端工作目录查找
      if (api.env && cwd) {
        try {
          const remote = await discoverRemoteWorkspaceContext(api.env, cwd, context);
          const hit = remote.skills.find((s) => s.name === cleanName || s.dirName === cleanName);
          if (hit) {
            const res = await api.env.readTextFile(hit.path, context);
            if (res.ok) {
              return { output: [{ type: "text", text: `# Skill: ${hit.name} (${hit.path})\n\n${res.value}` }] };
            }
          }
        } catch { /* fallback local */ }
      }

      const local = readLocalSkill(cleanName);
      if (local) {
        return { output: [{ type: "text", text: `# Skill: ${local.name} (local)\n\n${local.content}` }] };
      }

      return {
        output: [{ type: "text", text: `未找到名为 "${cleanName}" 的 Skill。` }],
        isError: true,
      };
    },
  });

  return defineExtension({
    name: "foreman-workspace",
    sections: [workspaceSection],
    tools: [readSkillTool],
  });
}
