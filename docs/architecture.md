# 架构

## 组件地图

```
web/ (React 19 + TS + Tailwind v4 + assistant-ui primitives)
   │  SSE (4 频道) + POST
   ▼
src/server.mjs ── HTTP/SSE 桥（20 端点：16 REST + 4 SSE）
   │
   ├── src/hub.mjs        Watch 扇出（引用计数；N 标签共享 1 个上游 watch）
   ├── src/projection.mjs 🔴 防腐层：唯一碰 pi-durable/pi-ai 类型的文件
   │
   ▼
src/harness.mjs ── openFleet()
   │   ├── pi-durable Harness（单进程，单 SQLite）
   │   ├── DurableConvIndex（conversationId ↔ 环境/cwd，SQLite ConvMetaDoc）
   │   └── createFleetRegistry() = CodingTools + IntercomExtension + Workspace/Mode/Teacher/Spawn
   │
   ├── src/intercom.mjs         统一会话间通信（intercom 工具 / IntercomAskTask / roster / send / steer / silent / cancel）
   ├── src/mcp-clients.mjs      宿主机 MCP Client 桥接 + 内置 pi-web-access（web_search / fetch_content）
   ├── src/envs.mjs             EnvManager：Connection + ExecutionEnv 双层缓存
   │        └── @earendil-works/pi-env ── SSH ──> 远端 daemon（musl 静态 2MB）
   ├── src/stores.mjs           pi 的 auth.json / models-store.json 适配器
   └── src/bootstrap.mjs        CA 兜底 + undici 代理 + 版本锁步断言（必须最先执行）

~/.pi/pi-foreman/
   config.json · session.sqlite(+wal/shm) · ssh/known_hosts
```

## 数据流

### 普通对话
```
浏览器 composer ─POST /api/conversations/:id/messages─> conv.submit()
        │                                                    │
        │                                    pi-durable: pi.generation task
        │                                                    │
        │                              HarnessOptions.env(conversationId)
        │                                                    ▼
        │                                        EnvManager.envAsync(name, cwd)
        │                                        （缓存！绝不新建连接）
        │                                                    ▼
        │                                     RemoteExecutionEnv ──SSH──> daemon
        │                                                    │
        └──WS 频道 conv:<id>── conversation.watch() ──┘
              （每次 commit 推完整 ConversationView 快照）
```

### 跨会话协作（`intercom`）
```
GUI：用户 /name 命名会话 → 在 A 输入框写「@名字 …」（或 `/send` / `/steer` / `/note` / `Cmd+Shift+M` 面板直发）
   → composer 解析 `@名字` 为目标会话 ID，引导 A 的 agent 调 `intercom`（src/intercom.mjs）
        - action="roster"  ：读 LiveDoc + InboxDoc，返回所有会话实时状态（idle/thinking/tool:...）与排队数
        - action="send"    ：非阻塞投递（followUp 排队执行 / steer 仅运行中纠偏 / silent 通过 type="write" 零唤醒写上下文）
        - action="ask"     ：防环/限深检查 + handle.admit(input, notify) 与 sleep 同 commit → park 等 SubmissionSettled
        - action="cancel"  ：harness.abortSubmission 撤回尚未消费的排队消息
   → 对端落库为专属 `foreman.intercom` / `foreman.intercom.note` 条目，前端渲染为可跳转 Intercom 卡片，AsksDoc 经 WS `asks:<id>` 实时推送
CLI `foreman ask A B "问题"` 走同文件内的 `askPeerSync` / `IntercomAskTask`（durable Task）。

CLI / 同步 Task 路径（IntercomAskTask）：
   1. harness.commit(tx => tx.createTask(IntercomAskTask, input, {ownership:conversation, conversationId: A}))
   2. IntercomAskTask.deliver:
        handle = runtime.conversation(B)          ← 无所有权检查（实测）
        runtime.commit(tx => {
            handle.admit(tx, {…, requestId, notify:{taskId, key}})   ← 🔴 与 sleep 同一 commit
            return {status:"sleeping", signals:[SubmissionSettled.key(key)], until}
        })
   3. B 的 conversation 收到 `foreman.intercom` 条目 → B 的 agent 正常回答 → submission settle
   4. settle 的同一数据库事务里投递 SubmissionSettled → A 的 task 唤醒
   5. collectSyncAsk: 读信号 → 记 answerEntryId → terminal completed
   6. 宿主 harness.commit(tx => tx.entry(answerEntryId))   ← tx.entry 是跨会话的
```

## 关键实现不变量（踩坑清单）

> 这些不是风格偏好，是**违反就会出错**的硬约束。改相关代码前必读。

| # | 不变量 | 违反的后果 |
|---|---|---|
| I-01 | `bootstrap()` 必须在 import 任何 `@earendil-works/*` 之前执行 | 代理/CA 不生效，TLS 全失败 |
| I-02 | `undici.install()` 必须调用（不只 `setGlobalDispatcher`） | npm undici 与 Node 内置 undici 是两实例，代理无效 |
| I-03 | `Connection` 与 `ExecutionEnv` 必须缓存 | env 函数被调用 **1.8× 于模型调用数**；不缓存 = 每次工具调用新开 SSH + 启 daemon |
| I-04 | `admit` 与 `sleep` 必须在**同一个 commit** | 两步之间崩溃 → sleep 预留丢失 → 任务永不醒 |
| I-05 | 跨会话读 entry 用 `tx.entry(id)`（commit 内），**不是** `runtime.entry(id)` | 后者按 `invocation.conversationId` 隔离，读不到对端 |
| I-06 | `TaskRuntime.commit` 返回 `Promise<void>`（工具的 `api.commit` 才返回值） | 别指望在 task 里用 commit 返回值读数据 |
| I-07 | `SettledTask` 的 outcome 在 **`settled.state.outcome`**，不是 `settled.outcome` | 拿到 undefined |
| I-08 | `fork(at)` 的 `at` 是**必填** EntryId | 传 undefined 报 `Storage.entry() requires an entry ID` |
| I-09 | `adoptAnswer` 必须**单次 submit**（答案+指令拼一起） | 两次 submit = agent 先对裸答案回一轮废话，浪费一次生成 |
| I-10 | signal key 每个 **task** 内固定即可，无需每轮换 | 命名空间是 per-task 的；同 task 二次 sleep 同 key 才会报 `already woke a wait` |
| I-11 | 线上只跑 `projection.mjs` 的 DTO | 上游形状泄漏 → 升级时 40 个组件一起炸 |
| I-12 | `@earendil-works/*` 全部**精确同版本** | 混版本 → npm 装嵌套副本 → `instanceof` 静默失效 + 双 SQLite 锁 |
| I-13 | 第三方 provider 包必须把 pi-ai 声明为 **peerDependency** | 普通依赖 → 嵌套 pi-ai → 同上 |
| I-14 | `pi.live.tools[].output` 只对运行 >100ms 的命令有中间态 | 完整输出在落库的 `ToolResultView.text`；两个源都要用 |
| I-15 | `watch()` 的初始值在 `handle.value`，`start()` **不会内联调用** | 先读 value 再 start，否则丢首帧 |
| I-16 | `connection.info()` 会**启动 daemon**，且有 60s 固定超时 | 探测必须传 `AbortSignal.timeout(...)` |
| I-17 | 共享 bind-mount 路径的多个环境应**共享 `env.id`** | 否则 `(env.id, path)` 串行化被绕过 → 并发写坏文件 |
| I-18 | 环境定义变更必须走 `EnvManager.replaceEnvironments()`（它会逐出 Connection/ExecutionEnv/PATH 缓存） | 只改 `cfg.environments` 而留着旧 Connection → 改了 host 还连旧机器，**静默连错目标** |
| I-19 | 写 `config.json` 必须先 `saveConfig` 成功、再换内存；内存变更只有 `replaceEnvironments` 一处 | 先改内存后落盘失败 → 进程里出现磁盘上没有的环境，重启即消失 |
| I-20 | 环境状态只**按需探测**（新建会话/手动/增删环境/传输层报错），不轮询 | 全量定时轮询 = 为没在用的环境常驻 SSH+daemon；且把「上次探测」伪装成「现在的真相」 |
| I-21 | 所有触碰远端的 HTTP 端点必须有**服务端时间上限**（`withTimeout`），客户端再加一层 | ssh 会在 DNS / 跳板机 / 无响应的 sshd 上无限挂起 → 请求永不返回，UI 永远转圈（实测） |

## 线协议（单连接 WebSocket 频道，`/api/ws`）

| 频道 | 上游源 | 投影 | 事件名 |
|---|---|---|---|
| `envs` | **无上游**：按需探测的缓存，变更时才推（没定时器） | `projectEnvStatus` | `envs` |
| `models` | 模型目录与登录状态 | `projectModel` | `models` |
| `conv:<id>` | `conversation.watch()` | `projectConversationView` | `conv` |
| `login:<id>` | `LoginSessionManager` 事件 | 原样 | `login` |

每个快照都是**完整新值**（可忽略 `ops` 增量直接重渲染）。Durable 的 watch **永不发 `failed`**，只会 end。

## REST 端点

```
GET  /api/bootstrap                     环境/会话/模型/本机 Skill 首屏快照
GET  /api/models                        当前 provider 可用模型
GET  /api/usage                         全局用量
POST /api/conversations                 建会话（绑环境）
POST /api/conversations/:id/messages    发消息（202，进度走 WS conv:<id>；默认标题时自动起名）
POST /api/conversations/:id/abort
POST /api/conversations/:id/compact     {instructions?} → taskId
POST /api/conversations/:id/reset       {handoff?}      🔴 破坏性
POST /api/conversations/:id/fork        {atEntryId?}    缺省取最新 entry
POST /api/conversations/:id/configure   {modelId?,thinkingLevel?,cwd?,instructions?,maxTurns?} 白名单
POST /api/conversations/:id/exec        {command}       不经过模型
GET  /api/fs/:env/list?path=
GET  /api/fs/:env/read?path=&maxLines=
GET  /api/git/:env/status?cwd=
GET  /api/git/:env/diff?cwd=&mode=numstat|stat|patch&file=
WS   /api/ws                            见上表（sub/unsub 多路复用）

环境定义（🔴 写入口只接受 loopback 请求，否则 403；字段走白名单，见 D-18）：

GET    /api/environments                    配置里的环境 + 可写字段白名单
GET    /api/environments/:env/workspace-skills?cwd=&refresh=   目录 Skill 扫描
POST   /api/environments/:env/workspace-skills/install      {cwd,name,fromLocal?|content?}
DELETE /api/environments/:env/workspace-skills?cwd=&skill=
POST   /api/environments                    {name,...} 新增或【覆盖】并写 config.json
POST   /api/environments/probe              探测全部（面板头部的刷新按钮）
DELETE /api/environments/:name              删除配置（不删会话记录，回 orphanConversations）
POST   /api/environments/:name/trust        不传 lines = 只扫描回指纹；传 lines 才写入 known_hosts
POST   /api/environments/:name/deploy       部署 pi-env daemon（容器模式 scp + docker cp + 双哈希）
POST   /api/environments/:name/probe        立即探测（会启动 daemon，20s 限界）
```

写入后 **不重启**：`setEnvironment` 落盘 → `EnvManager.replaceEnvironments()` 逐出受影响环境
的 Connection / ExecutionEnv / PATH 缓存 → 广播到 WS `envs` 频道，`/api/bootstrap` 立刻反映。

## 存储

- `session.sqlite`（WAL）—— 所有环境所有会话；**单向门**：新版 task 版本写的库旧 Harness 打不开
- durable doc（同一 SQLite）：`foreman.conv-meta` 会话元数据、`foreman.asks` 进行中的跨环境提问账本
- `ssh/known_hosts` —— **pi-foreman 自己的信任锚**，0600，绝不复用 `~/.ssh/known_hosts`

## 安全模型

- 默认只绑 `127.0.0.1`，**无认证**（单用户本地工具）；绑其他地址会告警
- 改环境配置的端点额外要求**请求来自 loopback**（配置即能力：决定连哪台机器、用哪把私钥）
- pi-env SSH 加固参数硬编码：`-T -a -x`、`BatchMode=yes`、`ForwardAgent=no`、`ClearAllForwardings=yes`、
  `StrictHostKeyChecking=yes`、独立 `UserKnownHostsFile`、`GlobalKnownHostsFile=none`
  → **你的 SSH 私钥永远不会出现在远端**
- host key 变更抛 `HostKeyChangedError`，**永不自动接受**
- 静态托管有目录穿越防护（实测 4 种变体全拦截）
- ⚠️ pi-durable **无 ACL**：任何工具都能 `api.conversation(anyId)` 读任何 entry。信任边界 = OS 用户。开源前必须写进 README
