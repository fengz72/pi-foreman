# Roadmap

## 下一步（按价值排序）

### P0 — 真实使用一轮
在**自己的仓库**（如 `tilelang-ascend` / `ascend-ge-adapters`）上跑真实开发任务：
改代码 → 跑构建/测试 → `/ask` 做宿主机↔容器对照。
这是检验手感的唯一方式，也会暴露剩下的边角问题（大仓库 listDir 表现、长输出 spill、多轮 compaction）。

### P1 — 清留白
- [ ] bundle 拆分（`manualChunks`）
- [ ] `/exec` 结果持久化（加端点 + feed 记录）
- [ ] 会话 prune 命令（`foreman prune --older-than 30d --keep-titled`）
- [ ] 删除未用的 `tool-group.aui.tsx`
- [ ] 共享 bind-mount 多环境的 `sharedFsId` 配置化 + 并发写实测（I-17）

### P2 — 开源准备
- [ ] LICENSE 确认（上游 pi 系 MIT；本项目倾向 MIT）
- [ ] 示例 config（去掉机器特定值；补 `config.example.json`）
- [ ] 「从零配置一个环境」教程：trust → deploy → doctor → serve
- [ ] KNOWN-ISSUES：Homebrew CA（T-01）、uid/bind-mount（T-02）、`/etc/gitconfig`（T-03）、github 被墙（T-05）
- [ ] 安全章节：无认证/无 ACL 的边界说明；私钥不转发；known_hosts 独立
- [ ] CI：typecheck + build + `npm test`

### P3 — 能力扩展
- [x] agent 自主跨会话通信：统一 `intercom`（`roster / ask / send(followUp|silent|steer) / inbox / cancel`）+ `/name` / `@名字` / `/send` / `/steer` / `/note` / `Cmd+Shift+M`
- [x] 宿主机 MCP 桥接与内置 `pi-web-access`（容器/远端直接调用 `web_search` / `fetch_content`）
- [x] 多环境对比：一条消息里 @ 多个会话即可（取代原「广播」）
- [ ] `ssh -R` 反向隧道（真·气隙环境的 git/依赖中继）；需先验证能否穿过 WebSocket 跳板机

## 明确推迟（有记录的决定）

| 项 | 原因 | 见 |
|---|---|---|
| Windows 控制端 | pi-env CI 证明可行，但 `ssh-keygen` 硬依赖 + 控制台闪烁未验；当前无需求 | decisions D-12 备注 |
| 交互式 PTY 终端 | 用户自己开 shell；只需只读查看器 | D-13 |
| git push / 凭据分发 | 「不是工具该解决的」；最多后期提供「服务器经本地代理出去」 | requirements §5 |
| 多租户 / 认证 / ACL | 单用户本地工具；pi-durable 无 ACL | architecture 安全模型 |
| Chord webSurface 路线 | 学习曲线陡、p3 private 无公开示例 | D-10 |

## 不做（反目标）

- 不把 pi-foreman 做成通用 agent 平台 / marketplace
- 不内置任何 provider 或模型默认偏好
- 不治理远端文件权限 / 用户 / umask
- 不维护自己的 LLM 网关（代理只做透传）

## 触发重新评估的信号

- 服务器数量 > 10 或并发会话 > 5 → 重评「单进程单库」（D-03）
- 需要在容器**之外**的隔离环境（k8s pod / microVM）跑 → 重评容器接入（D-04）
- pi-durable 出 Experimental 或出现不兼容我们用法的大改 → 重评栈选择（D-02）
- 出现第二个真实用户 → 认证/ACL 从「不做」升级为 P1
