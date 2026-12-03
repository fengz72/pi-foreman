/**
 * Harness 装配 + SQLite 会话元数据索引 + 协作扩展注册。
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, configure } from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { paths } from "./config.mjs";
import { DurableConvIndex, SessionStateDoc } from "./docs.mjs";
import { createHostMcpManager } from "./mcp-clients.mjs";
import { PeerExtension } from "./tasks/ask-peer.mjs";
import { createPeerToolsExtension } from "./tasks/peer-tools.mjs";
import { createSpawnToolsExtension } from "./tasks/spawn-tools.mjs";
import { createModeToolsExtension, applyModeToolsInTx } from "./tasks/mode-tools.mjs";
import { createTeacherToolsExtension } from "./tasks/teacher-tools.mjs";
import { createWorkspaceExtension } from "./tasks/workspace-extension.mjs";

export const CONTEXT = BACKGROUND_CONTEXT;

export function createFleetRegistry({ cfg, envs, getHarness, getIndex, getModels } = {}) {
  const registry = createRegistry();
  registry.install(CodingTools);
  registry.install(PeerExtension);
  if (cfg && getIndex) {
    registry.install(createWorkspaceExtension({ cfg, getIndex }));
    // 模式状态机（foreman-mode section + submit_plan / ask_user / report_artifacts）
    registry.install(createModeToolsExtension({ cfg, getIndex }));
    // ask_teacher：宿主机本地顾问 CLI（codex / gemini）
    registry.install(createTeacherToolsExtension({ cfg, getIndex }));
  }
  if (cfg && getHarness && getIndex) {
    registry.install(createPeerToolsExtension({ cfg, getHarness, getIndex, getModels }));
    // spawn / collect_spawn：并行子会话派发（需要 envs 分配独占 worktree）
    registry.install(createSpawnToolsExtension({ cfg, envs, getHarness, getIndex, getModels }));
  }
  return registry;
}

/**
 * 打开 Fleet：一个 Harness 承载所有环境的所有会话。
 * models 参数支持传函数 `() => models`，方便 `/reload` 热替换。
 */
export async function openFleet({ cfg, dir, envs, models, registry, onWake, settings, enableHostMcp }) {
  const p = paths(dir);
  const storage = await openNodeSqliteStorage(p.sessionDb);

  let harnessRef = null;
  let indexRef = null;
  const modelsGetter = typeof models === "function" ? models : () => models;

  const reg = registry ?? createFleetRegistry({
    cfg,
    envs,
    getHarness: () => harnessRef,
    getIndex: () => indexRef,
    getModels: modelsGetter,
  });

  // 宿主机侧 MCP Client（默认随真实运行开启，fauxOnly 测试默认不拉起额外子进程以免干扰）
  const shouldEnableHostMcp = enableHostMcp ?? (cfg?.defaultModel?.provider !== "faux");
  const hostMcp = shouldEnableHostMcp ? createHostMcpManager({ cfg, registry: reg }) : null;
  if (hostMcp) await hostMcp.start();

  const harness = await Harness.open(storage, {
    models,
    registry: reg,
    env: async (target) => {
      const rec = indexRef?.get(target.conversationId);
      if (!rec) return undefined;
      const fallbackCwd = cfg.environments?.[rec.env]?.cwd ?? ".";
      // target.cwd 来自 pi.agent.cwd（/cd 修改后即时生效）
      return envs.envAsync(rec.env, target.cwd ?? rec.cwd ?? fallbackCwd);
    },
    onWake: onWake ?? (() => {}),
    ...(mergedSettings(cfg, settings) ? { settings: mergedSettings(cfg, settings) } : {}),
  }, CONTEXT);

  harnessRef = harness;
  indexRef = new DurableConvIndex(harness, dir, CONTEXT);
  await indexRef.load();

  return { harness, index: indexRef, storage, registry: reg, hostMcp };
}

function mergedSettings(cfg, override) {
  const fromCfg = cfg?.harness?.settings;
  const merged = { ...(fromCfg ?? {}), ...(override ?? {}) };
  return Object.keys(merged).length ? merged : undefined;
}

/**
 * 建一个绑定到指定环境的会话（创建会话、工具裁剪、SessionStateDoc 初始化与元数据落盘在同一事务内）。
 * mode="plan" 或 readOnly=true（环境只读或只读角色预设）时物理移除 write / edit；worktree* 记录会话独占的 git worktree。
 * role 写入 SessionStateDoc 供 foreman-mode 段注入角色指令；parentConversationId / spawnDepth 记录 spawn 派生关系。
 */
export async function createEnvConversation(
  harness,
  index,
  {
    env, cwd, model, thinkingLevel, title, named,
    mode = "execute", readOnly = false, source, sourceThread,
    worktreePath = null, worktreeBranch = null, worktreeRepoRoot = null,
    role = null, parentConversationId = null, spawnDepth = 0,
  },
) {
  const createdAt = Date.now();
  const meta = {
    env,
    cwd,
    title: title ?? `${env}${cwd ? `:${cwd}` : ""}`,
    createdAt,
    mode,
    ...(named ? { named: true } : {}),
    ...(source ? { source } : {}),
    ...(sourceThread ? { sourceThread } : {}),
    ...(role ? { role } : {}),
    ...(parentConversationId !== null && parentConversationId !== undefined ? { parentConversationId: Number(parentConversationId) } : {}),
    ...(spawnDepth ? { spawnDepth } : {}),
    ...(worktreePath ? { worktreePath, worktreeBranch, ...(worktreeRepoRoot ? { worktreeRepoRoot } : {}) } : {}),
  };
  const id = await harness.commit(async (tx) => {
    const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
    const change = {
      ...(model?.provider && model?.modelId ? { model } : {}),
      ...(cwd ? { cwd } : {}),
      ...(thinkingLevel ? { thinkingLevel } : {}),
    };
    if (Object.keys(change).length > 0) {
      await configure(tx, created.id, change);
    }
    await applyModeToolsInTx(tx, created.id, { mode, readOnly });
    const s = await tx.doc(SessionStateDoc, created.id);
    s.mode = mode;
    s.role = role;
    if (worktreePath) s.worktreePath = worktreePath;
    if (worktreeBranch) s.worktreeBranch = worktreeBranch;
    await index.setInTx(tx, created.id, meta);
    return created.id;
  }, CONTEXT);
  return harness.conversation(id, CONTEXT);
}

export { createRegistry };
