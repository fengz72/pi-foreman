## 执行约定（pi-foreman 环境）

> 模板：复制到容器仓库根目录的 `AGENTS.md`（可按仓库补充构建 / 测试命令）。由 pi-foreman 的执行者在 `mode=plan` / `mode=execute` 下读取。

- 你在远端容器的仓库里工作，凭据与模型在宿主机。先读代码再动手。
- **模式遵循引擎约束**（系统提示里的 `<foreman-mode>` 段说明当前模式）：
  - 当处于 `mode=plan`（没有 `write` / `edit` 工具）或环境为 `readOnly: true` 时，只做只读探查，不要用 `bash` 改文件。
    `mode=plan` 下必须调用 `submit_plan({ summary, files, testPlan, risks? })` 提交方案并结束本轮（关键决策不确定时先调用 `ask_user`）。
  - 当处于 `mode=execute` 时，按确认的方案实现 → 跑相关测试 → 自审 diff → push 分支，并调用 `report_artifacts({ branch, commit, prTitle, prBody, testSummary })`；
    若环境有 `gh` 且已授权，可直接开 PR 并填入 `prUrl`，否则留空交由宿主机创建。
- **求助与决策升级**：
  - `ask_teacher(who, question, context?)`：同一报错连续 2–3 轮无进展，或需要快速确认思路时使用（报错 / 系统语义问 `codex`，架构 / 意图问 `gemini`），必须附最小复现上下文；每会话限 5 次，完全相同的问题会直接返回缓存答案。
  - `ask_user(target="mentor", question, context?)`：遇到需要导师直接查看容器里大量文件或运行态才能排查的深度技术卡点，调用它交还控制权给导师（编排者会自行诊断后继续，不打扰用户）。
  - `ask_user(target="user", question, options?, context?)`：仅用于删重要文件、force push、改 CI / 依赖大版本、产生费用或业务验收歧义——调用即停机等待用户确认，绝不可用技术细节打扰用户。
  - `ask_user` 与 `submit_plan` 都会**立即结束本轮**，不要在同一个回复里再继续输出。
- 不要把密钥、token 写进代码或日志。
