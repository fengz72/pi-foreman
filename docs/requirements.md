# 需求

> 本文记录**收敛后**的需求。原始诉求经过多轮澄清；每条都标注来源与验证状态。

## 1. 核心场景

在**本地机器**（macOS / Linux）上运行一个控制台，指挥分布在**多台远程服务器与 Docker 容器**里的
AI coding agent 做**软件开发**（改代码、跑构建/测试），**不是运维**。

## 2. 硬约束

| # | 约束 | 备注 |
|---|---|---|
| R1 | **环境** = 远程服务器 + docker 容器；**项目** = 环境下的某个目录 | 三层模型：环境 → 项目 → 会话 |
| R2 | 服务器**可能没有外网**，因此**不能在远端安装 agent CLI** | 实测：目标集群为白名单式出口（见 §3） |
| R3 | 一个 agent 负责一台机器或一个容器即可；**不需要单 agent 跨多机** | 这使 pi-env 的单 `host` 配置不再是限制 |
| R4 | 主要在**容器内开发** | 容器是主要执行面 |
| R5 | 代码仓库在网络上（GitHub / GitCode / 内部 Git） | 无网服务器经镜像拉取（见 decisions D-15） |
| R6 | **不需要交互式终端**；要跑的命令用户自己开 shell | 因此终端面板降级为只读查看器（D-13） |
| R7 | 有时**两个环境的 agent 需要交流对照分析**（A 问 B，等回答） | 产品的标志性能力 |
| R8 | **可视化界面是第一诉求** | 3 个面板 + 输入框内模型/上下文指示 |
| R9 | 大量任务在服务器上执行 | 工具执行必须在远端全速跑 |
| R10 | 跨会话协作用 **`intercom`**（`ask / send(followUp|silent|steer) / roster / cancel`），GUI 支持 `@名字`、斜杠命令与快捷面板 | 演进自 D-20 |
| R11 | 按**环境名**寻址；用 **sleep + 信号**（非阻塞等待） | 已验证 |
| R12 | **不绑定特定机器**：要能在别的 Mac / Linux 上用 | Windows 暂不支持（roadmap） |
| R13 | **不内置 provider**：模型由用户自己选 | provider 是 pi 自己的能力（D-07） |
| R14 | **不管容器/宿主机的文件权限**：那不是本工具的职责 | uid 映射只作为透传参数存在（D-08） |
| R15 | 终端面板 = **只读命令输出查看器** | 非交互 PTY（D-13） |
| R16 | 前端用 **TypeScript** | |
| R17 | 长期自用、**可维护、简洁**、做得好考虑**开源** | 驱动了防腐层与依赖策略 |

## 3. 实测环境事实（一台内网 aarch64 服务器 + 其上的 Docker 容器）

这些事实**改变了若干设计假设**，记录在此以免后人重新踩。具体主机名、用户名已略去。

### 宿主机（别名 `server-a`）
- 主流企业 Linux 发行版（LTS），**aarch64**，glibc 2.34
- 普通用户，`HOME` 在大容量共享存储上（xfs，~15TB）
- node **v12**（太老，不能跑 agent）、python 3.9、git 2.33、tmux ✅、docker ✅、`/usr/local/bin` **不可写**
- 接入方式：`~/.ssh/config` 别名 → `ProxyJump` 到一台 **WebSocket 隧道跳板机**
- 冷启动 SSH 连接 **3.6–7.3s**（跳板成本）；复用后单次命令 ~70ms

### 容器（`container-a`）
- openEuler 24.03 (LTS-SP3)，aarch64，glibc 2.38，**root**，umask **0027**
- `NetworkMode=host`、`Privileged=true`
- 宿主机 `HOME` **bind-mount** 进容器（同路径、同文件）
- node v20、python 3.12、git 2.43、rg ❌（已装到共享 binDir）
- `/etc/gitconfig` 是 `640 root:root` → 非 root 用户跑 git 会失败，需 `GIT_CONFIG_NOSYSTEM=1`
- sshd 二进制在但**未运行** → 选用 `docker exec -i` 路线（D-04）

### 网络出口（白名单式）
| 目标 | 宿主机 | 容器 |
|---|---|---|
| `github.com` | ❌ 超时 | ❌ 超时 |
| `raw.githubusercontent.com` / `codeload.github.com` | ✅ | ✅ |
| `registry.npmjs.org` / `pypi.org` / `gitcode.com` | ✅ | ✅ |
| `api.anthropic.com` | ✅ 403（TLS 通） | ✅ 403 |
| 境内模型网关 | ✅ **直连 ~90ms，无需代理** | ✅ |

**结论**：LLM 调用不需要中继；git clone 走镜像（`gh-proxy.com` 前缀 / gitcode）。
反向隧道（`ssh -R`）降级为**可选能力**，见 roadmap。

### 本地 Mac
- Node ≥ 22（Homebrew）
- 🔴 **Homebrew Node 的 CA bundle 可能是坏的**：`--shared-openssl` 构建 + `/opt/homebrew/etc/openssl@3/cert.pem` 缺失
  → 所有 TLS 验证失败（连直连境内站都不行）。已用符号链接修复；`bootstrap.mjs` 内置条件化兜底。
  详见 `docs/maintenance.md` 陷阱 T-01。

## 4. 规模假设

- 服务器 < 10 台，**通常 2–3 台**
- 容器 < 10 个，**通常 ≤ 5 个**
- **并发工作很少**

→ 支撑「单进程 + 单 SQLite」的决定（D-03）。若规模显著增长，需重新评估。

## 5. 非目标（明确不做）

- git push / 凭据分发 / 多租户 / 认证授权（单用户本地工具；pi-durable 无 ACL）
- 交互式 PTY 终端
- Windows 控制端（暂）
- 容器/宿主机文件权限治理
- agent 自主互问（仅用户触发）
