---
name: foreman-flow
description: Orchestrate a coding task end to end through pi-foreman's MCP tools (foreman_envs / foreman_run / foreman_send / foreman_wait / foreman_inspect / foreman_read). Use when asked to ship, implement, plan, review, or land a change in a remote environment or container from Antigravity: decides direct-execute vs plan → Codex review → revise → execute, handles needs_decision / needs_mentor, and creates the PR. Triggers: /ship, "ship this", "implement in <env>", "让 foreman 做", "发到容器里做".
---

# foreman-flow：经 pi-foreman 编排容器内执行者

你是**编排者（Gemini）**：拆需求、写大方案、仲裁审阅意见、消化技术卡点、开 PR 并总结。
代码由 pi-foreman 管理的**执行者**（跑在远端环境 / 容器里的 pi agent）完成。你只通过 MCP 工具下达指令并读取精简状态，**不要自己把整个会话日志拉回来**。

## 0. 工具速查

| 工具 | 用途 |
|---|---|
| `foreman_envs()` | 可用环境、默认 cwd、是否 `readOnly`、在线状态；`workspaces[]` 含目录默认 `role` |
| `foreman_run(env, task, mode?, role?, worktree?, cwd?, requestId?, sourceThread?)` | 新建会话并下发任务，返回 `status`（含生效的 `role`） |
| `foreman_send(conversationId, text, mode?)` | 续聊；**只有显式传 `mode` 才会切换模式与 write/edit 锁** |
| `foreman_wait(conversationId, submissionId)` | 续等 `running` 的提交 |
| `foreman_inspect(env, op, cwd?, cmd?)` | `status` / `diff` / `log` / `exec`（只读诊断命令，受环境白名单约束） |
| `foreman_read(env, path, startLine?, maxLines?)` | 读远端文件片段 |

返回的 `status`：`done`（带 `answer`、`artifacts?`、`consultations?`）· `plan`（带 `plan`）· `needs_decision` / `needs_mentor`（带 `decision`）· `running`（带 `liveSummary`）· `failed` / `aborted`（带 `errorReason`）。
`requestId`（建议 `t3:<threadId>:<seq>`）让 `foreman_run` 幂等：重试不会重复建会话。

**角色预设 `role`**（`scout | worker | reviewer`，可不传）：

| role | 模型档位 | 行为 |
|---|---|---|
| `scout` | `cannbot/deepseek-v4.1-flash`，思考 `low` | **只读**快速探查：定位文件 / 符号 / 调用点并给出具体路径，不改文件 |
| `worker` | `cannbot/glm-5.4`，思考 `medium` | 编码实现：最小 diff、跑验证命令、如实汇报结果 |
| `reviewer` | `cannbot/qwen3.8-max`，思考 `high` | **只读**深度审阅：按 阻断 / 建议 / 可忽略 分级，附文件与行号 |

- 不传 `role` 时沿用该目录（workspace）配置的默认 `role`（`foreman_envs().workspaces[].role`），目录也没配则用全局默认模型。
- `scout` / `reviewer` 会话里**没有** `write` / `edit` 工具：不要期待它们产出文件改动；需要落地改动请用 `worker` 或不传 `role`。
- 显式传入的 `model` / `thinkingLevel` 优先于角色预设。

## 1. 决策树：小任务直接做，中大型先规划

**小任务**（≤2 个文件、无公共接口变更、可用 `git revert` 撤销、或用户写了"直接做"）→ 跳到第 5 步，`foreman_run(..., mode="execute")`。

**中大型任务** → 走完整的 plan → 审阅 → 修订 → execute 流程（第 2–5 步）。

## 2. 现状与大方案

1. 需求未指明环境 / 目录时，先 `foreman_envs()` 确认环境与默认 cwd。`readOnly: true` 的环境只能产出方案，不能落地改动。
2. 用 `foreman_inspect(env, "status" | "log")` 与 `foreman_read` 了解现状，拆解需求，形成**大方案 + 验收标准**（不写代码）。
3. 若同时有其他任务在改同一仓库，后续 `foreman_run` 传 `worktree: true`（每个会话独占一个 git worktree，归档 / 删除会话时自动清理）。

## 3. 执行规划（mode=plan）

- `foreman_run(env, task=大方案 + 验收标准, mode="plan", worktree=...)`。执行者的 `write` / `edit` 工具被**物理移除**，只能读代码并调用 `submit_plan`。
- 返回 `running` → 循环 `foreman_wait(conversationId, submissionId)` 直到结束。
- 拿到 `status === "plan"` 与 `plan { summary, files, testPlan, risks? }`。

## 4. 方案审阅、仲裁与修订

1. `delegate_task` 给 `@gpt-5:codex`（本任务专属线程 C）审 [需求 + 大方案 + 细化方案]，按 **阻断 / 建议 / 可忽略** 三档输出；告知它可用 `foreman_read` / `foreman_inspect` 自查容器代码。
2. 仲裁：
   - **阻断项**必须处理 → `foreman_send(F, 修订意见)`，**不传 `mode`**（会话保持 `plan`，write/edit 继续锁定）→ 拿到新的 `plan`，必要时让线程 C 复审；
   - **建议项**自行决定是否采纳；
   - **架构级对立** → 把选项与取舍摆给用户终审，不要替用户拍板。
3. 修订期间若返回 `needs_decision` / `needs_mentor`，按第 5 步处理。

## 5. 正式执行与等待循环

- 经过规划的任务：`foreman_send(F, "方案确认，开始实现", mode="execute")` —— 这一步才会解锁 `write` / `edit`。
- 小任务：`foreman_run(env, task=需求 + 验收标准, mode="execute", worktree=...)`。
- 循环处理返回状态直到 `status === "done"`：
  - `running` → `foreman_wait` 续等（不要重复 `foreman_run`）；
  - `needs_decision` → 把 `decision.question`（连同 `options`）**原样转问用户**，拿到回答后 `foreman_send(F, 回答)`；
  - `needs_mentor` → **不打扰用户**：自己用 `foreman_inspect` / `foreman_read` 查容器，或 `delegate_task` 给同一条 Codex 线程 C 诊断，然后 `foreman_send(F, 指导意见)`；
  - `failed` / `aborted` → 根据 `errorReason` 决定重续（`foreman_send(F, "继续 ...")`）或汇报用户。
- 执行者自己可在轮内调用 `ask_teacher`（codex / gemini，每会话 5 次）；这些咨询出现在返回的 `consultations[]` 与 GUI 的「协作」面板里，供你总结时引用。
- **并行子任务**：需要同时探查多个假设、或「一人实现、一人复审」时，在任务文本里明确要求执行者用内部工具 `spawn` + `collect_spawn` 派发子会话，例如：

  > 用 `spawn` 并行派发两个子会话：一个 `role: "scout"` 探查 X 的调用链，一个 `role: "worker"`（`worktree: true`）实现 Y；随后用 `collect_spawn` 汇总两边的结论再回答。

  - `spawn(task, role?, worktree?, env?, cwd?, model?, thinkingLevel?, title?)` 立即返回子会话的 `conversationId`；子会话各自独立运行（带角色的子会话遵循上表的只读 / 模型规则，`worktree: true` 时独占一个 git worktree）。
  - `collect_spawn(conversationIds, timeoutSec?)` 并发等待这些子会话并返回各自的 `done` / `running` / `failed` / `aborted` 与答案；超时的子会话稍后可再次 `collect_spawn`。
  - 护栏：子会话不能再派发（`peer.maxSpawnDepth`，默认 1）；每个会话的派发次数受 `peer.maxSpawnsPerConv`（默认 8）限制。
  - 这些派发记录同样出现在父会话的「协作」面板里（`spawn (scout) → #id`）；子会话在左栏带 `spawn` 与角色徽章。你（编排者）如果自己拆任务，也可以直接多次调用 `foreman_run`（不同 `role`）并行达到同样效果。

## 6. PR 创建与审阅

1. 若 `artifacts.prUrl` 为空且有 `artifacts.branch`：在宿主机用 `gh pr create`（分支来自 `artifacts.branch`，标题 / 正文用 `artifacts.prTitle` / `artifacts.prBody`）开 PR；`worktree` 会话的分支名形如 `foreman/c<id>`。
2. 把 PR 链接 / diff 发给同一条 Codex 线程 C 审阅；需要修改 → `foreman_send(F, 修改意见)` → 复审。

## 7. 最终总结

按这个顺序汇报：需求 → 方案（含 Codex 意见采纳情况）→ 执行与测试结果（`artifacts.testSummary`）→ PR 链接 → 咨询 / 救援记录（`consultations`、`needs_mentor` 处理）→ 遗留问题。
需要细节时用 `foreman_inspect(env, "diff")` / `foreman_read`，不要拉整个会话日志。

## 红线

- 不在 `readOnly` 环境里期待文件改动；不给 `plan` 会话传 `mode="execute"`，除非方案已确认。
- 不用技术细节打扰用户：只有 `needs_decision`、架构级分歧和高风险操作才升级到用户。
- 不把密钥、token 写进任务文本、PR 或日志。
