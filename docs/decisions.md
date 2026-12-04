# 技术选型

> ADR 风格：每条给出 **决定 / 否决的备选 / 理由 / 后果**。
> 所有「理由」都来自实测或源码阅读，出处见 `docs/verification.md`。

---

## D-01 Fork B：agent 在本地，工具执行在远端

**决定**：Harness / 存储 / 凭据在本地 Mac；远端只跑一个 pi-env daemon 执行文件与命令操作。

**否决**：Fork A（把 agent 整个部署到远端，无网时经本地反向隧道中继 LLM）。

**理由**：
- Fork A 的「无网服务器需要 LLM 中继」是**无人做过的 R3 空白**；Fork B 让该问题直接消失（LLM 调用在本地）
- Fork A 需要交叉编译打包 agent、把模型凭据下发到 N 台远端、维护远端运行时升级
- 实测 Fork B 的每次文件操作 RTT **中位 9.1ms**（min 7.1 / p90 14.3），一个 100 次工具调用的任务网络开销 ~2.7s，占 5–15 分钟 LLM 时间的 **0.3–0.9%**
- 目标宿主机 node v12 / 容器 node v20，均 < pi 要求的 22.19 —— Fork A 还需在远端装 Node

**后果**：文件操作付 SSH RPC 成本（可接受）；笔记本合盖任务中断（用 durable park 缓解）。

---

## D-02 运行时栈：pi-durable + pi-env（而非 pi-coding-agent）

**决定**：用 `@earendil-works/pi-durable`（持久化任务运行时）+ `@earendil-works/pi-env`（远程执行）。

**否决**：`pi-coding-agent`（Stack A）+ 其官方 `examples/extensions/ssh.ts`。

**理由**：
- Stack A **没有** durable task / park-resume / `watchTaskGraph` / 跨会话信号 / `SubmissionSettled`；跨环境通信要自己在 N 个 `pi --mode rpc` 子进程上重建 admission、幂等、重启恢复
- `ssh.ts` 示例仅 220 行且能力弱：**无 PTY、无文件监听、grep/find/ls 不远程**（`grep.ts` 文档明说「搜索永远跑本地 ripgrep」）、整文件 `cat`、每次操作新开 ssh
- `pi-env` 提供：musl 静态 daemon 自动部署 + SHA-256 校验、host-key pinning、懒连接重试、`listFiles`、`watch`（daemon 侧 inotify）、`openTerminal`/`openProcess`

**后果**：绑定 Experimental 的 pi-durable（见 maintenance）；GUI 生态较小（所有成熟 pi GUI 都在 Stack A）。
> 补充（历史）：曾短期为复用 `DefaultPackageManager` 引入 `@earendil-works/pi-coding-agent`；**现已彻底移除 `pi-coding-agent` 依赖**，改为直接内置绑定 `pi-cannbot` 与 `pi-web-access`（经 `pi-web-access-mcp` stdio MCP 桥接）。

---

## D-03 单进程 + 单 SQLite

**决定**：一个 Node 进程承载所有环境的所有会话；一个 SQLite 文件。

**否决**：p3 式 worker-per-session；多进程。

**理由**：
- pi-durable「一个 storage 同时只能一个进程写，**没有跨进程锁**」；`Submission.wait()` 的 waiter 是**进程内内存态**
- 规模假设（2–3 服务器、≤5 容器、低并发）远未触及单进程上限
- **跨环境问答因此是本地数据库调用**，不需要消息中间件（对比 p2 需要 ConversationBroker 因为 worker 分进程）

**后果**：GUI 必须与 Harness 同进程（只读 viewer 除外）；单机故障面集中。

---

## D-04 容器接入：`docker exec -i` 裸 Connection

**决定**：容器环境用 `Connection.command = [ssh…, host, docker, exec, -i, <ctr>, <daemon>]`。

**否决**：容器内跑 sshd 当裸主机。

**理由**：实测通过；零容器改动、容器重启自恢复（`docker exec` 无状态）、无额外监听端口。
sshd 方案需要生成 host key、写 authorized_keys、起服务、占端口，且容器重启后不自动起。

**后果**：裸 `Connection` **没有** `connectSsh` 的自动部署/哈希校验 → 自己在 `deploy` 里补（scp → docker cp → sha256 校验 → 原子 mv）。

---

## D-05 不做静默本地回退

**决定**：服务器不可达就是报错；Mac 是**并列的 `local` 环境**，切换是显式动作。

**否决**：「连不上就自动改在本地跑」。

**理由**：pi-durable 的 edit/write 按 **`(env.id, canonicalPath)`** 串行化。中途换文件系统会让 agent
**把两个不同文件系统当成同一个** → 数据损坏级风险。pi 仓库三处文档明确写 "never a local fallback"。

**后果**：需要「任务级重派」时由用户/控制器显式新建 local 会话。

---

## D-06 跨环境问答 = 用户触发的 durable Task

> **已被 D-20 取代**：`ask_peer` 工具落地后，前提（不注册为模型工具）不再成立。

**决定**：`defineTask`（`foreman.ask-peer`），由 GUI/CLI 发起；**不注册为模型工具**。

**否决**：`defineTool` 暴露给模型自主调用。

**理由**：用户触发 → **没有**「A 问 B、B 反问 A」的死锁风险 → 不需要深度限制、不需要 ACL
（pi-durable 完全没有信号鉴权：*"Nothing checks who sends a signal"*）。

**后果**：agent 不能自主协作；将来要开放只需包一层 tool + 深度限制。

---

## D-07 不内置 provider

**决定**：`model.provider` 按名用 pi-ai 内置 provider；第三方用 `providerModule` + `providerExport` 经 **jiti** 加载（支持 .ts）。
凭据与模型目录**复用 pi 的 `~/.pi/agent/auth.json` / `models-store.json`**（自写 `CredentialStore`/`ModelsStore` 适配器）。

**否决**：内置某个 provider 的实现（曾写过一版适配器，已删除）。

**理由**：provider 选择是 pi 自己的能力；复用 pi 登录态免重新认证；第三方包把 pi-ai 声明为 peerDependency 时 npm 会 dedupe（实测嵌套副本数 = 0）。

**后果**：用户需自行 `npm i <provider 包>`；`providerModule` 指向的包若把 pi-ai 写成普通依赖会产生嵌套副本（instanceof 静默失效）—— README 已警告。

---

## D-08 不管文件权限

**决定**：`containerUser` / `shellEnv` 只是**透传参数**；不做任何 chown/chmod/umask 治理，不做权限探测与告警。

**理由**：用户明确「这不应该是我们这个工具改管的」。

**后果**：bind-mount 场景下容器 root + umask 0027 会产出宿主机用户读不了的文件 —— 这是**用户自行用 `containerUser` 解决**的问题，文档记录在 maintenance T-02。

---

## D-09 `env.id` 按文件系统命名空间，且稳定

**决定**：`env.id = "pi-env:<name>"`，**不带配置版本哈希**。

**否决**：p2 的 `pi-env:<name>@<configRevision>`。

**理由**：带 revision 会在配置变更重启窗口里让新旧两个 env 对象**并发写同一文件而不互相排队**。
⚠️ 反向推论：**若两个环境 bind-mount 同一目录（看到同一份文件），它们必须共享同一个 `env.id`**，否则串行化被绕过。当前实现通过 `sharedFsId` 选项支持，配置层面尚未暴露。

---

## D-10 前端基座：assistant-ui CLI（shadcn 模式）+ 激进裁剪

**决定**：`npx assistant-ui init` 生成后，删 3,124 行附件/媒体/图片/建议链路 + 1,337 行 `tool-fallback`（其中 ~800 行是永不使用的 approval 机制）；依赖 19 → 15。

**否决**：
- `@assistant-ui/react-ui` / `@assistant-ui/styles` —— **已 deprecated / archived**
- fork `pi-web` 家族 —— 全在 Stack A；pi-durable 1.5.0 删了 `watchEvents()` 而它们是事件组装器，**架构方向相反**；且无 parentId 树使分支 UI 全废
- Chord `webSurface` + Elanor（p2/p3 路线）—— 版本对齐但学习曲线陡、p3 private 无公开示例、开源门槛高
- 纯手写 CSS —— `useThreadViewport` 自动滚动与流式 markdown 自己写易错

**关键验证**：生成的组件 **runtime 无关**（源码零处 AI SDK 引用），能配 `useExternalStoreRuntime`。

**后果**：裁剪后不能干净跑 `assistant-ui update`；接受（5,882 行里只用 ~1,400）。

---

## D-11 防腐层 `projection.mjs`

**决定**：全项目**唯一**允许出现 pi-durable / pi-ai 类型的文件；GUI 与 CLI 只消费其 DTO。

**理由**：pi-durable 12 个版本里 **8 个带破坏性变更（含 patch 版）**。pi-pocket 靠同思路（`projection.ts`）从 1.4 活到 1.6 只花几天。

**后果**：升级时只改一个文件 + 跑 `npm test`。

---

## D-12 传输：SSE + POST（非 WebSocket）

**理由**：只需服务端单向推 DTO；命令走 POST 更易调试（curl 可测）。
**后果**：将来做交互式 PTY 才需要加 WS 双向通道。

---

## D-13 终端面板 = 只读命令输出查看器

**决定**：展示 agent 跑过的命令与输出（`run.tools` 的 live `output` + 落库的 `ToolResultView.text`）。

**否决**：浏览器内交互 PTY（需 `openTerminal` + WebSocket + xterm，3–4 天，且用户自己开 shell）。

**关键事实**：`pi.live.tools[].output` 的发布节流是 **100ms**（`DEFAULT_PROGRESS_POLICY.outputIntervalMs`），
所以只对运行 >100ms 的命令有中间态；**完整输出永远在落库的 tool result 里**。两个数据源都要用。

---

## D-14 跨环境消息流 = 自建 JSONL Feed

> **已被 D-20 取代**：feed / 消息流面板 / 采纳 / 广播 / 群聊室整体删除。

**决定**：`feed.jsonl` append-only，由 `askPeer` 的宿主侧记账。

**否决**：`harness.observeCommits()` —— **该方法不存在**（只有 `observeConversation(id,…)` 与 `observeTaskGraph(…)`）。

**理由**：所有跨环境交互都经 askPeer，宿主天然知情；比监听全局 commit 更简单准确。

---

## D-15 远端拉代码走镜像，反向隧道推迟

**决定**：`github.com` 被墙 → 用 `gh-proxy.com` 前缀 / gitcode / 内部 Git。`ssh -R` 本地中继列为可选能力（roadmap）。

**理由**：实测镜像可用（gh-proxy 1.5s、gitcode 0.5s）；反向隧道还需验证能否穿过 WebSocket 跳板机。

---

## D-16 代理引导必须 `undici.install()`

**决定**：`bootstrap.mjs` 里 `setGlobalDispatcher(new EnvHttpProxyAgent(...))` **之后必须 `undici.install()`**。

**理由**（四阶段实测）：只设 `HTTPS_PROXY` 环境变量对 Node 内置 fetch **完全无效**；只 `setGlobalDispatcher` 也无效
（npm 的 undici 与 Node 内置 undici 是两个实例）；`install()` 替换 `globalThis.fetch` 后才生效。
pi-durable **没有任何 proxy 选项**，pi-ai 请求不传 `fetch` 时走 `globalThis.fetch`。

---

## D-17 Watch 扇出用引用计数 Hub

**理由**：`WatchHandle.start()` 只允许**一个**异步监听器；多浏览器标签看同一会话需共享。
第一个订阅者才建立上游 watch，最后一个退订才 stop。

---

## D-18 环境定义可以从 GUI 写，但只对 loopback + 永不自动接受 host key

**决定**：`POST /api/environments`、`DELETE /api/environments/:name`、`.../trust`、`.../deploy`、`.../probe`
五个端点让「添加环境」变成页面上的四步向导（配置 → 信任 → 部署 → 探测），写入仍落到同一个
`~/.pi/pi-foreman/config.json`，**不需要重启 serve**。

**约束**（不是可调项）：

1. **写入口只对 loopback 开放**。服务没有认证，而环境定义决定「用哪把私钥连哪个主机、在远端注入哪些环境变量」。
   绑 `0.0.0.0` 时写请求一律 403，只读面板不受影响。这是「配置即能力」的最小边界，而不是完整 ACL。
2. **字段走白名单**（`ENV_WRITABLE_FIELDS`）。不接受任意键：`config.json` 里多一个键就等于多一种能力。
3. **host key 永不自动接受**。`POST .../trust` 不传 `lines` 只扫描并回指纹；传 `lines` 才写入 known_hosts，
   且那必须是用户刚看到的那几行。没有「扫完顺手接受」这条代码路径（与 CLI `foreman trust` 同一语义）。
4. **写盘先于内存**：`setEnvironment` / `removeEnvironment` 只做「校验 + 落盘」，返回新的环境映射；
   内存变更的唯一入口是 `EnvManager.replaceEnvironments()`，它同时负责丢掉受影响的
   Connection / ExecutionEnv / PATH 探测缓存 —— 改了 host 还复用旧连接是**静默连错机器**。

**被否决的备选**：

| 备选 | 为什么不做 |
|---|---|
| 只在 config.json 里手写（原状） | 加一个环境的反馈周期 = 编辑文件 + 重启 serve + 手跑 trust/deploy，最影响首次上手 |
| 向导里「扫描并自动接受」 | 等于 TOFU 退化成 TONU；host key 的全部价值就在于人工带外核对 |
| 加认证 token 后再放开远程写 | 单用户本地工具，token 的分发/轮换成本比收益高；真要远程用就开 SSH 隧道 |
| 写独立的环境数据库 | 配置必须能被 `$EDITOR` 改、能被 git 备份；两处真相必然漂移 |

**后果**：删除环境时**不删**会话记录（那是数据不是配置），响应里回 `orphanConversations` 提示有几条会话
指向已删除的环境；GUI 里这些会话打开会报「未知环境」。要彻底清理得等会话 prune 命令（roadmap P1）。

---

## D-19 环境状态按需探测（取消 30s 轮询）

**决定**：删掉 `ENV_POLL_MS` 定时器与 `envSubs` 引用计数。状态只在四个时机更新：
新建会话（顺便热身）、手动探测（单卡/全部）、增删改环境、传输层报错（`spawn_error` / `pi-env` / `host key`）。
未探测的环境在 UI 上是**「未探测」**（灰点），不是「在线」。

**理由**：

| | 定时全量轮询 | 按需探测 |
|---|---|---|
| 稳态成本 | 每个环境 1 次文件往返（n=20 中位 9.1ms）+ 一条常驻 SSH/daemon 通道 | 0 |
| 冷启动成本 | 全部环境在开页面时就付（3.6–7.3s/个，经跳板机） | 只付给真正要用的那个 |
| 页面信息 | 永远是"刚才"的 | 明确标注"上次探测于 T" |
| N 个环境 | N 条通道（N>10 时已触发重评信号） | 只是用过的那些 |

**代价（有意接受）**：

1. 首屏不再有「N/M 在线」。对 2–3 个环境的自用工具，代价是零；对 10+ 要手动点一次「全部探测」。
2. `opMs` 从「永远新鲜」退化成「上次探测时」，但**采集保留**（探测本来就要做一次文件往返，数据是白送的）。
3. **运行中掉线不会自动变红**：loop 里的工具失败只到会话流，卡片状态不变，除非再探一次。没有跨进程/跨任务的事件把这件事可靠地报回面板。

**被否决的备选**：

| 备选 | 为什么不做 |
|---|---|
| 保留轮询但拉到 5 分钟 | 问题不在频率，在"要不要为没用的环境付连接" |
| 彻底删探测（“连不上就报错”） | 错误会出现在 agent loop 里：代价是一次模型生成（还可能触发重试）而不是 0 token；且 agent 会把 tool error 当内容继续推理，排查成本高得多 |
| 轮询但在探测失败后才停 | 环境正常时依然在打远端 |

**顺带修的**：`POST .../trust` 与 `.../deploy` 原来**没有任何服务端上限**，ssh 一旦卡在 DNS/跳板机上 HTTP 请求就永不返回，
前端表现为「新增环境一直转圈、跳过也点不了」。现在：服务端 `withTimeout`（45s / 180s，测试可注入）、
客户端 `AbortSignal.timeout`（60s / 200s）、向导的「跳过」永远可点、忙态带秒数。见 I-21。

---

> 演进：原 `ask_peer` + `list_envs` 现已统一演进为 `src/intercom.mjs` 的单一 **`intercom`** 工具（`roster / ask / send(followUp|steer|silent) / inbox / cancel`），消息以 `foreman.intercom` / `foreman.intercom.note` 专属条目落库，并补充了 `/send` / `/steer` / `/note` / `Cmd+Shift+M` 面板与 `asks:<id>` WS 实时推送。

---

## D-20 跨环境协作收敛为 agent-as-tool：`/name` + `@名字`

**决定**：A 问 B 只保留一条路径 —— 用户在 A 的输入框写 `@名字 问题`（或 `/ask @名字 问题`），
宿主在发送前把 `@名字` 解析成 `/name` 过的会话并在消息末尾追加注释，A 的 agent 调 `ask_peer(targetConversationId)`
park 等 B 回答，答案作为 tool result 回到 A。`ask_peer` 新增 `targetConversationId`（可省略 `targetEnv`，由会话推导）。

**删除**：用户触发的 `startAskAsync` / `adoptAnswer` / 广播 / 群聊室（`rooms.mjs`）/ `feed.mjs` /
`PeerApproval` 放行门与 `/api/tasks/:id/approve` / 消息流与任务图两个面板 / 两个弹窗 /
`asks`·`rooms`·`tasks` 三个 WS 频道 / `peer.requireApproval`·`peer.maxRoomHops`。
`AsksDoc` 保留，只作为防环账本（`status=waiting` 的记录）。`foreman ask` CLI 保留（同步、无头、打印回答），去掉 `--adopt`。

**否决**：
- 继续维护"用户触发 → feed → 采纳"链：与工具路径完全重复，且 D-06 的死锁前提已被 `maxDepth(2)` + `visited` 解决。
- 保留任务图 / 消息流作为纯视图：没有独占的操作入口后就是死代码；工具调用的状态本来就在聊天流的 tool card 上。
- 做成按钮 / 弹窗：用户要的只是"在 A 的会话里提一句问 B 的话"。

**后果**：
- "命名即注册"：只有 `/name` 显式命名过、未归档、不是自己的会话才能被 @；允许自由重名，采用渐进消歧（全局唯一 `@名字`、跨环境重名 `@环境/名字`、同环境重名 `@名字#id`），候选列表展示所属目录且无其他可 @ 会话时不挂载 `@` 弹层。
- 可以 @ 任何其他已命名会话（包括同环境下的其他会话）；`ask_peer` 按会话粒度拦截：不能问自己、按会话 id 判环（支持多路扇入图遍历），同环境按环境挑默认目标时跳过自己且不自动新建空白会话（无其他会话直接报错）。
- 人工放行能力暂时没有（`requireApproval` 默认就是 false）；需要时做成 `/approve` 命令，挂回 `beforeTool` 门。

---

## 汇总：被否决但值得记住的

| 否决项 | 一句话原因 |
|---|---|
| T3 Code | 不是 harness 是控制面；SSH 环境是「远端部署完整 server」；容器支持被维护者拒绝 |
| DeepSeek Harness (dsh) | 跨主机 subagent 明确仅本地；SSH helper 无预编译产物且拒绝交叉编译 |
| Coder | 用「控制面集中推理」绕开离线问题，与需求方向相反；需 MariaDB 级投入 |
| picassio/pi-fleet | 设计优秀但 pre-implementation + 绑死 Tailscale + 安装路径需 github.com |
| ErixWong/pi-fleet | 0 star、2 天 git 历史、756KB 疑似一次性生成、需 MariaDB |
| pi-durable-assistant-ui 适配器 | 钉死 pi 1.5.0（我们是 1.6.1）+ 要求实现 Chord-op-over-SSE 复杂协议 + 3 周无维护 |
| p3 | private、未发布、Node ≥26.3.1、**明确拒绝 Windows**、environments 只有 `local` |
