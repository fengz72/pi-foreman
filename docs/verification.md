# 验证记录

> 原则：**摘要不是证据**。本文记录每项结论的实测方式与原始数字，便于复跑与质疑。
> 复跑入口：`test/*.mjs`（4 套件）+ 下述手工步骤。

## 1. Spike（方案级验证，全部通过）

| Spike | 验证内容 | 结果 |
|---|---|---|
| S1 | undici 代理能否让 pi-durable 走通 LLM | ✅ 拿到 Anthropic 真 401 + `request_id`。四阶段对照证明：无代理 ❌ / 只设环境变量 ❌ / 只 setGlobalDispatcher ❌ / **+ install() ✅** |
| S2 | pi-env daemon 能否在目标容器运行 | ✅ arm64 musl 静态二进制在 openEuler 24.38 glibc 上运行；握手首行精确为 `PI-ENV <token>\n`（41 字节，无 banner 噪声）；SHA-256 全链路一致 |
| S3 | 跨独立会话问答 + park + 重启恢复 | ✅ 三轮连续问答（taskId 18/31/43）；双层 park 时 `harness.wake()={active:false}`；**杀进程重开后 taskId 不变、信号订阅仍在、级联唤醒完成** |
| S4 | 无网服务器拉代码 | ✅ `gh-proxy.com` 前缀 ls-remote 1477ms；`gitcode.com` 466ms |

## 2. 性能实测

| 测量 | 数值 | 方法 |
|---|---|---|
| pi-env 单次操作 RTT（长驻通道+长驻进程） | **min 7.1 / 中位 9.1 / p90 14.3 / max 15.6 ms**（stdev 2.4，n=20） | 复用 ControlMaster 通道跑长驻 `cat`，逐行往返计时 |
| 裸 `ssh host cmd`（每次新开 channel+spawn bash） | ~65–86 ms | 同上对照 |
| 冷启动 SSH 连接（宿主机，经 WebSocket 跳板机） | 3.6–7.3 s | `envs.probe()` |
| 冷启动（容器，daemon 已就位） | 1.1–2.4 s | 同上 |
| 文件操作 RTT（稳态） | 6–11 ms | `probe(cwd)` 的 `fileInfo` |
| 4 工具调用端到端（read/write/edit/bash，真模型） | 7.2–12.2 s | 手工端到端 |
| 跨环境问答往返（原 `ask_peer` / 现 `intercom` 工具） | 1.75–5.97 s | 手工端到端 |
| 境内模型网关直连 TLS | ~90 ms（**无需代理**） | curl |

**推论**：100 次工具调用的任务网络开销 ≈ 300 RTT × 9ms ≈ **2.7s**，占 5–15 分钟 LLM 时间的 0.3–0.9%。

## 3. 测试套件

| 套件 | 覆盖 | 关键断言 |
|---|---|---|
| `test/v2-e2e.mjs` | HTTP + WS + Harness 端到端 | 扩展自动发现与交互登录；v1→v2 配置迁移；local 执行 / fs / exec / /cd / 改名 / 分页；WS 多路复用与自动探测；`intercom` 精确投递并写 AsksDoc；默认标题自动起名；目录级模型继承、嵌套目录自动创建、AGENTS/Skills 发现与推送安装 |
| `test/host-mcp.mjs` | 宿主机 MCP Client 桥接与内置联网工具 | `pi-web-access-mcp` 注册 4 个 web 工具、`webAccess=false` 关闭、mock stdio/HTTP MCP 端到端、`CORE_PROTECTED_TOOLS` 同名加前缀、proxy env 注入、密钥脱敏、`hostMcp.reload()` |
| `test/intercom.mjs` | 统一会话间通信 `intercom` | `roster` 实时在线状态、`followUp` 非阻塞、`silent` 零唤醒写入且下轮可见、`steer` 空闲拒绝与运行中纠偏、`ask` 防环 `A→B→A` 与 `maxDepth=2`、`cancel` 撤回排队消息及 WS `asks:<id>` 实时推送 |
| `test/env-config.mjs` | 页面添加环境的写入口 + 状态策略 | faux 模型 + 临时数据目录，纯本地可跑：字段白名单收敛；校验失败时 **config.json 一个字节都不变**；POST/DELETE 后 **不重启** 即出现在 `/api/bootstrap`；同名 POST = 覆盖而非 merge；6 类非法输入全 400；**没探过的环境没有状态、探过后 1.5s 内时间戳不变（证明没有后台轮询）**；**假装卡死的 ssh 下 trust/deploy 仍在服务端上限内返回**（注入 300ms） |

## 4. 浏览器实测（headless Chrome + CDP）

| 项 | 结果 |
|---|---|
| 首屏渲染 | ✅ 3 面板齐；环境卡片用四色点表示连接质量（悬停看延迟）；输入框底部有模型芯片与 ctx 占用点 |
| 打开历史会话 | ✅ 渲染真实 transcript（含工具卡片、markdown 代码块、时间戳） |
| 通过 UI 发消息 | ✅ composer → POST → 容器执行 → 流式回显；token 计数 140.4k→142.8k |
| `/` 菜单 | ✅ 28 项；含 `/model-*` 动态子命令与说明文字；底部 `↑↓ 选择 Enter 执行 Esc 关闭` |
| 方向键导航 | ✅ 高亮跟随 |
| **Enter 仲裁** | ✅ 菜单打开时 Enter **选中**而非发送；composer 变为 `/model ` |
| **幽灵消息** | ✅ 命令执行前后用户消息数 0/0 |
| 前缀保留 | ✅ 菜单选 `/compact` 后 composer = `/compact ` |
| 模型切换器 | ✅ popover 列出 7 模型（vision/reasoning 图标 + 上下文/输出上限）；点击后 header 由 `deepseek-v4.1-flash` 变 `qwen3.8-max`；toast 显示 `changed: model` |
| 目录穿越 | ✅ `/../../etc/passwd` 等 4 种变体全返回 SPA 回退 |
| 优雅关闭 | ✅ SIGTERM → 1s 退出；端口释放；**远端 daemon 零残留** |
| 控制台错误 | ✅ 全程无 |

## 5. 真实测试中发现并修复的 bug

| Bug | 发现方式 | 修复 |
|---|---|---|
| Homebrew Node CA bundle 缺失 → 所有 TLS 失败 | S1 四阶段对照 + `openssl s_client` | 符号链接 + `bootstrap.mjs` 条件化兜底 |
| `rg` 不在 agent 的 PATH | e2e 输出 `rg: command not found` | `binDir` + 一次性远端 PATH 探测 + `shellEnv` 注入 |
| `/etc/gitconfig` 640 root → 非 root 跑 git 失败 | e2e（加 containerUser 后） | `shellEnv.GIT_CONFIG_NOSYSTEM=1`（配置层，非代码治理） |
| 容器 root+umask 0027 产出宿主机不可读文件 | uid 探测实验 | 暴露 `containerUser` 透传参数；**不做权限治理**（D-08） |
| `fork(at)` 的 `at` 必填 | 端点测试报 `Storage.entry() requires an entry ID` | 缺省取最新 entry |
| `SettledTask.outcome` 读错一层 | ask-peer 返回 `undefined` | 改读 `settled.state.outcome`（I-07） |
| `adoptAnswer` 两次 submit 浪费一轮 | 真模型输出「这是上下文不是问题」 | 合并为单次 submit（I-09） |
| CLI 用 `entries({},30)` 找「最后一条回复」 | 拿到旧消息 | 改用 `settled.answerEntryId` 精确读取 |
| `serve` 的 webRoot 指向 `web/` 而非 `web/dist/` | 静态 404 | 改路径 |
| `react-markdown` 幻影依赖 | 依赖审计 | 显式声明 `^10.1.0` |
| envs 探测超时 6s < 冷启动 7.3s | `foreman envs` 误报 aborted | 提到 20s |

## 6. 尚未验证（诚实清单）

- SSE 在**真实网络抖动**下的重连与 resume 窗口
- 900px 断点与 `Alt+1…5` 快捷键在真实浏览器（非 headless）的表现
- 超大 `exec` 输出（>2MB spill）在命令面板的渲染流畅度
- `/exec` 结果持久化（当前仅内存）
- 共享 bind-mount 多环境**并发写**同一文件（I-17 的 `sharedFsId` 路径未实测）
- Windows 控制端（已推迟）
- 多目标 fan-out 对比（已推迟）
