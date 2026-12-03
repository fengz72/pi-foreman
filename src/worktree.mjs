/**
 * 共享 worktree 生命周期（foreman_run(worktree: true) 与 spawn(worktree: true) 共用一份实现）。
 *
 * - execInEnv：在目标环境里异步跑一条命令（无 shell，绝不 spawnSync）。
 * - provisionWorktree：在会话 cwd 所在 git 仓库的父目录下分配独占 worktree
 *   `<repoRoot 的父目录>/.foreman-wt/c<convId>`（分支 foreman/c<convId>），并把会话 cwd 切过去。
 *   任何一步失败都会先执行调用方的 rollback（回滚会话登记 / 配额占位），再返回 `{ error }`。
 * - cleanupWorktree：归档 / 删除会话时的 best-effort 释放。
 */
import { posix } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { configure } from "@earendil-works/pi-durable";
import { SessionStateDoc, removeIdempotencyInTx } from "./docs.mjs";

export const WORKTREE_DIR = ".foreman-wt";
export const DEFAULT_EXEC_TIMEOUT_SEC = 120;
const CLEANUP_TIMEOUT_MS = 45_000;

export function worktreePaths(repoRoot, convId) {
  const wtBaseParent = posix.dirname(String(repoRoot).replace(/\/+$/, "") || "/");
  return {
    wtBaseParent,
    wtPath: posix.join(wtBaseParent, WORKTREE_DIR, `c${convId}`),
    branch: `foreman/c${convId}`,
  };
}

function describe(e) {
  return String(e?.message ?? e);
}

/** 在目标环境里跑一条命令（无 shell），返回 { ok, exitCode, stdout, stderr, error } */
export async function execInEnv(envs, envName, argv, cwd, { timeout = DEFAULT_EXEC_TIMEOUT_SEC, ctx = BACKGROUND_CONTEXT } = {}) {
  const envHandle = await envs.envAsync(envName, cwd ?? "/");
  let stdout = "";
  let stderr = "";
  const r = await envHandle.exec(argv, {
    cwd,
    onOutput: (t, _ctx, info) => {
      if (info?.stream === "stderr") stderr += t;
      else stdout += t;
    },
    timeout,
  }, ctx);
  if (!r.ok) {
    return { ok: false, exitCode: undefined, stdout: stdout.trim(), stderr: stderr.trim(), error: describe(r.error) };
  }
  return { ok: r.value.exitCode === 0, exitCode: r.value.exitCode, stdout: stdout.trim(), stderr: stderr.trim(), error: undefined };
}

/**
 * 为会话分配独占 git worktree 并把会话 cwd 切过去。
 * 失败（不在 git 仓库内 / mkdir 或 git worktree add 失败 / 命令抛错）→ `await rollback?.()` 后返回 `{ error }`。
 * 成功返回 `{ wtPath, branch, repoRoot }`。
 */
export async function provisionWorktree({
  envs, cfg, harness, index, env, cwd, convId, requestId, rollback, ctx = BACKGROUND_CONTEXT,
}) {
  const undo = rollback ?? (async () => {
    await harness.commit(async (tx) => {
      if (requestId) await removeIdempotencyInTx(tx, requestId);
      await index.deleteInTx(tx, convId);
    }, ctx).catch(() => {});
  });
  const notInRepo = async () => {
    await undo();
    return { error: "worktree: true 需要目标 cwd 处于 git 仓库内" };
  };

  let repoRoot;
  try {
    const baseCwd = cwd ?? cfg.environments?.[env]?.cwd ?? "/";
    const probe = await execInEnv(envs, env, ["git", "rev-parse", "--show-toplevel"], baseCwd, { ctx });
    if (!probe.ok) return await notInRepo();
    repoRoot = probe.stdout;
    if (!repoRoot) return await notInRepo();

    const { wtBaseParent, wtPath, branch } = worktreePaths(repoRoot, convId);
    const mk = await execInEnv(envs, env, ["mkdir", "-p", posix.join(wtBaseParent, WORKTREE_DIR)], repoRoot, { ctx });
    if (!mk.ok) {
      await undo();
      return { error: `worktree: 创建 ${wtPath} 的父目录失败: ${mk.error ?? mk.stderr}` };
    }
    const add = await execInEnv(envs, env, ["git", "worktree", "add", "-b", branch, wtPath, "HEAD"], repoRoot, { ctx });
    if (!add.ok) {
      await undo();
      return { error: `worktree: git worktree add 失败: ${add.error ?? add.stderr}` };
    }

    // 会话 cwd / SessionStateDoc / 会话元数据在同一事务里一起切到 worktree
    const rec = index.get(convId);
    await harness.commit(async (tx) => {
      await configure(tx, convId, { cwd: wtPath });
      const s = await tx.doc(SessionStateDoc, convId);
      s.worktreePath = wtPath;
      s.worktreeBranch = branch;
      if (rec) {
        await index.setInTx(tx, convId, {
          ...rec, cwd: wtPath, worktreePath: wtPath, worktreeBranch: branch, worktreeRepoRoot: repoRoot,
        });
      }
    }, ctx);
    return { wtPath, branch, repoRoot };
  } catch (e) {
    await undo();
    return { error: `worktree: ${describe(e)}` };
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} 超时`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * 释放会话独占的 git worktree（best-effort）：`git worktree remove --force <path>` 后删除分支 foreman/c<id>。
 * 目录已不存在、仓库已移动或环境离线都不算错误；返回 worktree 目录是否确认已移除。
 */
export async function cleanupWorktree({ envs, cfg, rec, ctx = BACKGROUND_CONTEXT }) {
  const wtPath = rec?.worktreePath;
  if (!wtPath || !rec.env || !cfg.environments?.[rec.env]) return false;
  const cwd = rec.worktreeRepoRoot ?? cfg.environments[rec.env]?.cwd ?? "/";
  const run = (argv) => execInEnv(envs, rec.env, argv, cwd, { timeout: 30, ctx });
  let removed = false;
  try {
    const r = await withTimeout(run(["git", "worktree", "remove", "--force", wtPath]), CLEANUP_TIMEOUT_MS, "清理 worktree");
    removed = r.ok;
    if (rec.worktreeBranch) {
      await withTimeout(run(["git", "branch", "-D", rec.worktreeBranch]), 15_000, "删除 worktree 分支").catch(() => {});
    }
  } catch {
    // 非致命：目录可能已不存在、仓库已移动或环境离线
  }
  return removed;
}
