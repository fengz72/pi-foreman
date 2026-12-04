# pi-foreman

在本地机器上运行一个控制台，指挥分布在**远程服务器 / Docker 容器**里的 AI coding agent 做开发工作。
Agent 的循环、存储、凭据全部留在本地；**只有工具执行落在远端**。

```
你的 Mac / Linux
├── pi-durable Harness（单进程，单 SQLite）
│     ├── conversation A ──env──> 服务器 1
│     ├── conversation B ──env──> 服务器 2 ▸ 容器 X
│     └── conversation C ──env──> 本地
├── pi-env daemon（2MB musl 静态二进制，经 SSH 部署到每个环境）
└── Web GUI（3 个面板 + 输入框内的模型 / 上下文指示）
```

## 它解决什么问题

- 远端**没有外网**、或**不允许安装 agent CLI** —— 没关系，远端只需要 sshd 和一个 2MB 静态二进制
- 想在**容器里**开发而不是在宿主机上 —— 支持 `docker exec` 直达容器
- 想让**两个环境的 agent 互相提问、对照分析** —— `/name` 给会话起名，在另一个会话里 `@名字` 直接问
- 想在一个界面里**同时看着所有环境**在干什么 —— 文件树 + 每个会话的上下文占用

这些能力组合起来，**市面上没有现成产品具备**（详见 `docs/decisions.md`）。

## 快速开始

```bash
# 0. 前置：Node >= 22.19；远端只需 sshd + 密钥认证
npm install

# 1. 生成配置并编辑
foreman init
$EDITOR ~/.pi/pi-foreman/config.json

# 2. 信任 host key（显示指纹，人工带外核对后才写入）
foreman trust <env-name>          # 只看指纹
foreman trust <env-name> --yes    # 核对无误后接受

# 3. 部署 daemon（裸 SSH 环境会自动部署；容器环境走 docker cp + 哈希校验）
foreman deploy <env-name>

# 4. 全链路体检
foreman doctor

# 5. 启动服务（GUI 与 Harness 必须同进程）
foreman serve                     # http://127.0.0.1:8788
```

开发态前端：

```bash
cd web && npm install && npm run dev   # http://127.0.0.1:5173，/api 代理到 8788
```

## CLI

| 命令 | 作用 |
|---|---|
| `foreman doctor` | 全链路体检：Node / CA / 版本锁步 / 代理→LLM / 各环境连通性 + RTT + 远端工具 |
| `foreman init` | 生成起始配置 |
| `foreman envs` | 列出并探测所有环境（在线状态、延迟评级） |
| `foreman trust <name> [--yes]` | 扫描 / 接受 host key（**永不自动接受**） |
| `foreman deploy <name>` | 部署 daemon 到环境 |
| `foreman ask <from> <to> "<问题>" [--timeout 秒] [--new]` | 跨环境提问（无头版，打印回答） |
| `foreman serve [--port 8788] [--host 127.0.0.1]` | 启动 HTTP + SSE 服务 + GUI |
| `foreman models` | 列出当前 provider 可用模型 |
| `foreman conversations` | 列出已登记会话（找 id 用） |

## 配置（`~/.pi/pi-foreman/config.json`）

数据目录可用 `PI_FOREMAN_DATA_DIR` 覆盖。**能派生的值一律不存**（knownHostsFile / hostKeyAlias / envId / daemon 路径都按环境名派生）。

`environments` 既可以手写，也可以从 GUI 环境栏的 `+` 添加（`foreman trust` / `foreman deploy` 的向导版）。
写入口**只对本机 127.0.0.1 开放**，且只接受白名单字段 —— 见 [`docs/decisions.md`](docs/decisions.md) D-18。

```jsonc
{
  "version": 1,
  "ssh": {
    "program": null,        // null = PATH 里的 ssh
    "configFile": null      // null = ~/.ssh/config
  },
  "proxy": {                // 省略/全 null = 继承环境变量
    "http": null, "https": null, "noProxy": null
  },
  "model": {
    "provider": "anthropic",                      // pi-ai 内置名，或第三方 provider id
    "providerModule": "pi-acme/src/extension.ts",      // 可选：第三方 provider 模块（jiti 加载，支持 .ts）
    "providerExport": "createAcmeProvider",            // 可选：导出名，默认 default
    "modelId": "deepseek-v4.1-flash"
  },
  "harness": {
    "settings": null        // 可选：透传 HarnessSettings（progress.outputIntervalMs 等）
  },
  "environments": {
    "my-host": {
      "type": "ssh",
      "host": "ssh-alias",            // ~/.ssh/config 别名或主机名
      "user": null, "port": null,
      "identityFile": null,           // 必须绝对路径（pi-env 不展开 ~）
      "cwd": "/path/to/project",
      "binDir": "/path/to/tools"      // 可选：前置进远端 PATH（放 rg 等）
    },
    "my-container": {
      "type": "ssh",
      "host": "ssh-alias",
      "container": "container-name",  // 有此项则走 docker exec -i
      "containerUser": "1000:1000",   // 可选：docker exec -u（uid 映射，见 docs/maintenance.md）
      "daemonPath": "/opt/pi-env/pi-env",
      "cwd": "/path/in/container",
      "binDir": "/path/to/tools",
      "shellEnv": { "HOME": "/home/me" }   // 可选：注入远端环境变量
    },
    "local": { "type": "local" }
  }
}
```

## GUI 面板（按优先级）

1. **左栏** —— 顶部「新建会话」，下面是平铺的环境（本机在前），每个环境一个点表示连接质量：
   绿=在线、黄=在线但延迟可用/偏慢、红=离线、灰=未探测（悬停看延迟毫秒数与评级）。**状态是按需探测的**（新建会话 / 手动探测 / 增删环境时），
   没探过就是「未探测」—— 不会拿旧数据装作现在在线（见 [`docs/decisions.md`](docs/decisions.md) D-19）。
   Host 不再分组（它是配置细节，在环境行的 tooltip 里），`⋯` 菜单里有编辑 / 部署 / 重新探测 / 删除；「+」是**添加环境向导**：配置 → 信任 host key → 部署 daemon → 探测，写完 `config.json` **不用重启 serve**。
   展开环境看到目录和会话（标题 + 相对时间）；**会话发出第一条消息时自动用消息首行起名**，`/name` 可改。
   会话行悬停有「⫶」可在右侧分屏打开；切走的会话若还在跑，行首有运行中的脉冲点。
   左下角：与 serve 的连接点（异常时才出文字）· 主题。
2. **会话主区** —— 没有顶栏和标签行，左栏就是导航；启动时自动打开最近的会话。
   分屏时每个面板顶部有一条细标题（标题 + 关闭）。模型切换器在输入框底部左下角，向上弹出
3. **右侧 Dock：文件树 / git diff / Skills** —— 标题行三个图标切换；Skills 页**跟随当前会话的目录**（顶部一行只读上下文，点击打开该目录的完整设置），扫描远端 `AGENTS.md` 与 `.agents/skills/`，勾选即保存到目录配置，可过滤、可从本机 Skill 库安装或新建写入目录

输入框底部：模型切换器（向上弹出）和 **`● ctx 42%`** —— 当前会话 prompt 占模型上下文窗口的比例，
平时灰色，≥50% 变黄、≥85% 变红；悬停看 token 数、本会话累计与缓存命中率；接近上限就该 `/compact`。
`/usage` 按需拉一次累计 token，弹按模型的摘要（平时不轮询）。
消息区左侧有一条**问答轴**：一轮问答一个灰点（当前轮深灰、最新一轮纯黑），悬停预览问题与回答开头，点击滚到那一轮。

聊天框支持 `/` 命令：`/compact /abort /model /thinking /name /ask /send /steer /note /intercom /exec /fork /reset /cd /instructions /usage /diff /help`（`Cmd/Ctrl+Shift+M` 随时唤出 Intercom 会话间通信面板）。

### 跨会话协作（`intercom`）：`/name` + `@名字` / `/send` / `Cmd+Shift+M`

支持跨本机/SSH/Docker 会话协同（同环境多会话也可互通）：

```text
/name notebook                           ← 给目标会话起名（#id 也可直接寻址）
@notebook 把上面两篇论文对比整理写进文档   ← 让当前 agent 按意图调 intercom(ask / send / silent / steer)
/send @notebook 把 README 里的旧链接修掉  ← 零中转直接派发执行（不消耗本会话 token）
/note @notebook 实验改用 910B 目录        ← 静默写入对方上下文（不唤醒、零额外 token）
/steer @va 先只测 2MB 页 unmap 延迟       ← 给运行中的会话中途插话纠偏
```

输入 `@` 会弹出可 `@` 会话列表（重名自动插 `@环境/名字`）。发送前宿主解析成精确会话 ID 引导 agent 调用 `intercom`（阻塞问答 `ask`、异步派发 `send(followUp)`、静默上下文 `silent`、运行中纠偏 `steer`、排队撤回 `cancel`、实时在线花名册 `roster`）。`maxDepth(2)` + 环路检测防止 `A→B→A` 死锁；一条消息里 `@` 多个会话就是多环境对比。

### 宿主机 MCP 桥接与内置联网工具（`mcp`）

所有会话（含远端无外网容器）默认通过宿主机进程继承 `proxy` 配置与本地 CA，自带 `pi-web-access` 提供的 `web_search`、`fetch_content`、`get_search_content`、`source_check`，也可在 `config.json` 的 `mcp.servers` 中挂载额外宿主机 stdio / Streamable HTTP MCP 工具（核心工具名碰撞时自动加 `<server>__` 前缀）。

## 文档索引

| 文档 | 内容 |
|---|---|
| [`docs/requirements.md`](docs/requirements.md) | 收敛后的需求 + 实测环境事实 |
| [`docs/decisions.md`](docs/decisions.md) | 技术选型：每个决定、否决的备选、理由、后果 |
| [`docs/architecture.md`](docs/architecture.md) | 组件地图、数据流、**关键实现不变量（踩坑清单）** |
| [`docs/verification.md`](docs/verification.md) | 验证记录：spike / 测试套件 / 浏览器实测 / 实测数字 |
| [`docs/maintenance.md`](docs/maintenance.md) | 升级义务、已知陷阱、留白 |
| [`docs/roadmap.md`](docs/roadmap.md) | 下一步与明确推迟项 |

## 测试

```bash
npm test          # 8 套端到端与单测（unit-regressions / env-config / v2-e2e / mcp-p0..p2 / host-mcp / intercom，faux 模型，纯本地）
npm run typecheck # web
```

两套都用 faux 模型与临时数据目录，不需要真实环境或网络。升级 `@earendil-works/*` 后先跑它（见 `docs/maintenance.md`）。

## 状态

自用工具，pre-release。依赖的 `@earendil-works/pi-durable` 标记为 **Experimental**（API 随时会变）—— 本项目用防腐层隔离，详见 `docs/maintenance.md`。

## License

待定（开源前确认；上游 pi 系为 MIT）。
