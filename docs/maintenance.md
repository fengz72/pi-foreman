# 维护

## 1. 最大的长期风险：pi-durable 是 Experimental

`packages/durable/README.md:3` —— *"**Experimental.** The API changes without notice between releases."*

**没有** deprecation window、**没有** LTS、**没有** semver 承诺、没说何时出 Experimental。

实测破坏性变更频率（`packages/durable/CHANGELOG.md` 的 `### Breaking Changes` 段落计数）：
**1.0.2 → 1.6.1 的 12 个版本里 8 个带破坏性变更，包括 patch 版 1.5.1 / 1.6.1。**
发布节奏约每周一次，有时一周 2–3 次。

我们已踩在其中的变更上（且是对的）：
- **1.6.1**：`Conversation.submit(tx,…) → admit(tx,…)`；park/SignalState/CommitResult 加 tag
- **1.6.0**：`pi.tool` v4 / `pi.generation` v3 —— **1.6 写的库旧 Harness 打不开**（`task_too_old`）
- **1.5.0**：删除 `watchEvents()`；`ConversationView.entries` 改为窗口化（默认 50 / 上限 100）
- **1.4.0**：SQLite schema v2，**不能回滚到 ≤1.3.0**

### 升级规程（必须遵守）

1. **在分支上做**，不合 main 直到全绿
2. 升级前**停进程并备份** `session.sqlite` + `-wal` + `-shm`（存储是**单向门**）
3. 读**全部五个包**的 Breaking Changes：durable / env / chord / ai / schema（telemetry 顺带）
4. 只改 `src/projection.mjs` 来吸收形状变化；若发现别处需要改，说明防腐层有泄漏，先补层
5. 用**生产库的副本**跑 `npm test`
6. 全 4 套件 + `npm run typecheck` + `npm run build` 通过才合并
7. 节奏建议 2–3 周一次，或按需（修 bug / 要特性）

### 版本纪律

- 所有 `@earendil-works/*` **精确同版本**（当前 1.6.1），`save-exact`
- `bootstrap.mjs` 启动时断言锁步，不一致直接拒绝启动
- 第三方 provider 包必须把 pi-ai 声明为 **peerDependency**（否则嵌套副本 → `instanceof` 静默失效）
- `package.json` 的 `engines.node >= 22.19.0`；`node:sqlite` 在 24.15 前仍标 experimental（会有警告，功能正常）

## 2. 已知陷阱（实测踩过）

| # | 陷阱 | 处置 |
|---|---|---|
| T-01 | **Homebrew Node 的 CA bundle 坏**：`--shared-openssl` + `/opt/homebrew/etc/openssl@3/cert.pem` 缺失 → 所有 TLS 验证失败（`tls.rootCertificates` 有 150 个证书但验证不走它，极具迷惑性） | 已修符号链接；`bootstrap.mjs` 检测该条件并设 `SSL_CERT_FILE` 兜底。`brew upgrade openssl` 后**重跑验证** |
| T-02 | 容器 root + umask 0027 → bind-mount 里产出 `root:root 640`，宿主机用户读/写/删全拒 | 用 `containerUser` 传 `docker exec -u`。**工具不做权限治理**（D-08） |
| T-03 | 容器 `/etc/gitconfig` 常为 `640 root:root` → 非 root 跑 git 报 `unable to access` | `shellEnv.GIT_CONFIG_NOSYSTEM=1` |
| T-04 | 远端常无 `rg`，而 `FileSystem` **没有 grep/glob** | `binDir` + shellEnv PATH 前置；`doctor` 会告警 |
| T-05 | `github.com` 在目标网络被墙（`raw.githubusercontent` / `codeload` / `objects` 却通） | 镜像前缀 / gitcode；反向隧道见 roadmap |
| T-06 | 经 WebSocket 跳板机的冷启动 SSH 要 3.6–7.3s | 探测超时设 20s；Connection 缓存后不再付 |
| T-07 | daemon 放 `/tmp` 会被清 | 放 bind-mount 持久路径；`deploy` 命令可重部署 |
| T-08 | `connection.info()` 会启动 daemon 且有 60s 固定超时 | 探测必须 `AbortSignal.timeout(...)` |
| T-09 | pi-env 的 ssh 参数硬编码 `ControlMaster=no` | 不能复用 shell 的连接；冷启动成本不可避免 |
| T-10 | `pi.live.tools[].output` 节流 100ms | 短命令无中间态；完整输出在落库 tool result |
| T-11 | assistant-ui 的 `unstable_useSlashCommandAdapter` 是 experimental（承诺不移除） | 已隔离在 `web/src/chat/slash-commands.tsx` 单文件 |
| T-12 | `@assistant-ui/react-ui` / `styles` 已 deprecated | 永不安装；样式组件是 CLI 复制进仓库的源码 |
| T-13 | **第三方 provider 会被 `npm install` 清掉**：`providerModule` 指向 `<pkg>/src/extension.ts` 这类裸标识符时，包必须在 `node_modules/` 里；它不在 `package.json`（D-05：不内置 provider 偏好）→ npm 视为 extraneous 直接删。表现是 `serve` 启动即抛 `Cannot find module '<pkg>/...'` | 重装**并去掉它自带的 `node_modules`**（否则多一份 `pi-ai`，触发 I-12/I-13）：<br>把该扩展包的源码（**去掉它自带的 `node_modules`**，否则多一份 `pi-ai`，触发 I-12/I-13）复制到 `node_modules/<pkg>/`|

| T-14 | **ssh 会无限挂起**：`pi-env` 的 `ConnectTimeout=15` 只约束 TCP 连接；DNS、ProxyJump 后的握手、已建连却不说话的 sshd 可能永远不返回。曾经导致「页面上新增环境一直转圈、跳过也点不了」 | `withTimeout` 包住 `scanHostKey` / `deploy`（45s / 180s）+ 客户端 `AbortSignal.timeout`；向导的「跳过」永不禁用（I-21） |

## 3. 数据与清理

- `session.sqlite` 会持续增长；**没有 prune 命令**（roadmap）。会话数多时 `foreman conversations` 查看
- 会话元数据（环境 / cwd / 标题 / 归档）与 AsksDoc 都在 `session.sqlite` 的 durable doc 里；首次启动会自动导入旧的 `conversations.json`
- 远端 daemon 在 `~/.pi/mobile/tools/pi-env-<sha256前32>`（裸 SSH）或配置的 `daemonPath`（容器）；旧版本文件需手工清

## 4. 留白（已知未做）

- JS bundle 1.12MB 单块（Vite 警告）；`manualChunks` 两行可解
- `/exec` 结果仅内存，刷新即失
- 菜单选前缀命令会整段替换 composer（丢 `/` 之前打的字）
- `tool-group.aui.tsx` 当前未被使用，可删
- 无认证/ACL（单用户本地；开源前必须写进 README）
- SSE 断线重连的 resume 窗口未实测
- 共享 bind-mount 多环境并发写（`sharedFsId`）未实测

## 5. 依赖清单（精确版本，升级时对照）

```
后端  @earendil-works/{chord,pi-ai,pi-durable,pi-env,pi-schema} 1.6.1
      undici 8.13.1 · jiti 2.7.0
前端  react/react-dom 19.2.0 · @assistant-ui/react 0.15.38 · @assistant-ui/react-markdown 0.14.26
      tailwindcss + @tailwindcss/vite 4.1.17 · vite 7.2.4 · typescript 5.9.3
      @base-ui/react · lucide-react · class-variance-authority · remark-gfm · react-markdown ^10.1.0
      cn · shadcn(仅 CSS) · tw-animate-css · tw-shimmer · @fontsource-variable/geist
```
