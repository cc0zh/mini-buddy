# Mini Buddy

Mini Buddy 是一款跨平台 **Agentic Development Environment (ADE)** 与个人 AI 工作台（支持 macOS / Linux / Windows）。它采用「秘书协调 + 后台执行者（Worker）」隔离架构：你可以把多项带先后依赖的编码、查证或文档任务一起交给它，在后台并行执行、用隔离脚本汇总资料、查看红绿差异与检查点一键撤销，同时保持主对话随时可打断、在途改向或单独停止。

[日常用途](#日常用途) · [快速开始](#快速开始) · [架构示意](#架构示意) · [核心设计](#核心设计) · [技术与许可](#技术与许可)

![Mini Buddy 桌面端主界面，展示并行处理与依赖排队任务、QuickJS 脚本汇总压测后的交付文件、在途改向保留未受影响成果，以及右侧任务详情与补充说明输入](docs/assets/mini-buddy.png)

*截图来自实际运行的 Electron 桌面端，使用虚构资料和本地模拟的模型回复。*

## 日常用途

**同时处理几件事** — 一件事在后台查资料时，另一件事仍可继续整理，随时给单个任务补充要求或单独停止。

<details>
<summary>查看并行任务与补充说明界面</summary>

![读书会任务中两项处理中、一项排队，右侧详情正输入给报名任务的候补规则补充说明](docs/assets/parallel.png)

</details>

**写入前先看改动** — 内置文件工具只在授权文件夹内写入，改动前先展示预览或差异，确认后才会执行。

<details>
<summary>查看文件修改差异与确认卡片</summary>

![试读会通知的编辑审批卡片，展示红绿行差异与拒绝、允许本次按钮，尚未批准](docs/assets/review.png)

</details>

**找回文件，接着修改** — 已写入的文件汇总在「成果库」，方便预览、定位到文件夹，或带着目标文件回到对话继续修改。

<details>
<summary>查看成果库列表与操作菜单</summary>

![成果库列出六份已写入文件，菜单展开显示预览内容、在文件夹中显示、带着目标续改与复制文件路径](docs/assets/library.png)

</details>

**让它记住你的偏好** — 启用个人记忆后，通过对话让秘书引用原话即可记下或更新偏好，在设置里可以查看、搜索和删除。

**到点提醒或定期检查** — 提醒到点不调用模型，定期检查会在后台核对并回报结果，没收到回报时会标为不确定。

<details>
<summary>查看深色日程管理界面</summary>

![深色模式日程页，列出两项每周自动检查和两项单次提醒及其下次运行时间](docs/assets/schedules.png)

</details>

## 快速开始

支持 **macOS / Linux / Windows**，需从源码启动。开始前请准备 Node.js `>=22.19.0`、`pnpm@10.4.1`，以及支持工具调用的 OpenAI 兼容模型服务（仓库不内置模型或密钥）。

```bash
git clone https://github.com/cc0zh/mini-buddy.git
cd mini-buddy
pnpm install --frozen-lockfile
pnpm run desktop:dev
```

启动后在欢迎页点 **「前往设置」**（或左侧齿轮进入 **「设置 → 模型连接」**）：
- 可直接点选内置供应商预设（OpenAI / Anthropic / DeepSeek / OpenRouter / Ollama / LM Studio）一键填充地址与默认模型。
- 认证方式支持 **「系统钥匙串加密保存 API Key」**（通过系统 `safeStorage` 加密存储，磁盘不落明文）、**「读取系统环境变量」** 或 **「免密钥（仅本机回环地址）」**。
- 点击 **「测试连接」** 可立即校验端点与鉴权，无需重启运行时；授权目录可随时添加并立即生效。

日常开发校验与端到端测试：

```bash
pnpm run check          # TypeScript 类型检查 + Biome Lint + Vitest 单元测试
pnpm run test:desktop   # Electron 桌面端 E2E 回归测试（Linux 无头环境加 xvfb-run -a）
```

连上后无需授权目录，可以直接发送下面这段话，在对话里核对整理结果。

> 请只在对话里回复，不要写文件、记偏好或建提醒。
> 把三条记录整理成待办清单，标出负责人、截止时间和日期冲突。
> 1. 小林周四 15:00 前提交新版说明草稿，标题还没定。
> 2. 阿周周五上午发测试版，前提是周四晚完成回归检查。
> 3. 另一份纪要写的是「周三晚完成回归检查」。

你可以查看回复是否标出「周四晚」与「周三晚」的时间冲突。想进一步体验文件交付，确认模型已连接后，再到 **「设置 → 文件目录权限」** 添加临时可写目录并放入笔记，让它起草文档并在卡片上确认写入。之后可以在「成果库」列表菜单里点 **「带着目标续改」**，或在预览弹窗底部点 **「继续修改」**，把目标文件带回对话继续调整。

### 关键边界

- **数据与外发** — 配置和数据库保存在本机用户数据目录（如 Windows `%APPDATA%\mini-buddy\`、macOS `~/Library/Application Support/mini-buddy/`、Linux `~/.config/mini-buddy/`），系统钥匙串模式仅落盘加密密文，环境变量模式仅保存变量名。使用远程模型服务本身需要联网，发往该服务的内容可能包括对话、任务说明、经授权读取的文件片段、工具结果、开启视觉输入时的图片，以及启用记忆时的记忆视图。
- **内置网页搜索和抓取默认开启（`webEnabled: true`）** — 可在设置中随时关闭。开启后优先使用模型自带搜索，不可用或失败时回退到免密钥 Exa MCP 并发送检索词。网页抓取拦截本机与内网地址，支持域名白名单。
- **命令与脚本默认关闭** — 启用本机 `shell` 后每次运行需人工确认，但它以当前系统用户权限执行，可能访问授权目录之外的文件或网络。隔离脚本 `run_code` 不直接访问文件系统或网络。
- **后台运行** — 托盘可用时关窗会转入后台调度定时任务，休眠、关机或「设置 → 托盘与后台 → 彻底退出」后无法准时触发。当前无代码签名与自动更新。

<details>
<summary>远程密钥设置、数据隔离与本地打包</summary>

- **启动前隐藏输入远程密钥** — 在同一 PowerShell 窗口先执行下面两行，再运行上面的启动命令。

```powershell
$sec = Read-Host "输入 API 密钥（留空跳过）" -AsSecureString
if ($sec.Length -gt 0) { $env:OPENAI_API_KEY = [Net.NetworkCredential]::new("", $sec).Password }
```

- **修改环境变量后重启** — 先在托盘或 **「设置 → 托盘与后台」** 点 **「彻底退出」**，再于新环境生效的窗口重启。
- **隔离数据目录** — 启动时可传 `--user-data-dir="<目录>"` 使用独立配置与数据库。
- **本地打包与命令行** — Windows 未签名构建见 [docs/desktop-candidate.md](docs/desktop-candidate.md)，命令行入口见 [src/dev/secretary.ts](src/dev/secretary.ts)。

</details>

## 架构示意

```mermaid
flowchart TB
    User["用户"]
    Host["桌面端或 CLI"]

    subgraph Core["共享运行时"]
        Sec["秘书 · 协调、记忆与日程"]
        Worker["后台执行者"]
        Sub["只读子任务（可选）"]
        Gate["权限检查与按需审批"]
    end

    User --> Host
    Host --> Sec
    Sec -->|"委派 / 补充 / 停止"| Worker
    Worker -->|"进展与结果回传"| Sec
    Worker -->|"只读委托"| Sub
    Sub -->|"核验回传"| Worker
    Sec -->|"权限检查"| Gate
    Worker -->|"权限与审批"| Gate
    Sub -. "只读检查" .-> Gate
    Host -. "人工确认" .-> Gate
```

对话与后台任务各自调用你配置的模型服务，内置网页搜索和抓取默认开启（可在设置中关闭），网页抓取会拦截本机与内网地址。运行状态、消息、记忆与日程保存在本地 SQLite（由单写者锁保护），内置文件工具仅读写你单独授权的文件夹。只读子任务仅可使用内建只读工具子集，不含写文件或 MCP 扩展。桌面端与 CLI 共用装配层 [src/host/secretary-host.ts](src/host/secretary-host.ts)。

## 核心设计

### 任务并行时，怎么防止旧结果覆盖新要求？

运行时为主对话预留并发槽位，让多个后台执行者各自运行，减少长任务对主对话的阻塞。只读子任务默认启用一层，走独立并发计数且禁止继续委派，避免嵌套等待互锁。补充要求绑定到具体那一次运行，如果父任务在子任务返回前被取消或替代，晚到结果会尽量标记过期或丢弃，不盖过新要求（见 [协调器](src/secretary/coordinator.ts)、[只读子任务](src/tools/subagent.ts) 与 [并发与改向测试](tests/m5-concurrency-steer.test.ts)）。

### 确认期间文件被别人改了，原来的修改还会生效吗？

修改已有文件会带着读取时的内容版本，在生成确认卡前和点击「允许本次」后各核对一次，检测到外部版本变化就会阻止写入并保留对方改动。执行记录和结果写进同一个数据库，无法确认上一次写入是否成功时，重启后不会自动重试，界面只提供「跳过并继续」（见 [工具执行器](src/runtime/tool-runner.ts)、[单写者锁](src/runtime/owner-lock.ts) 与 [中断恢复测试](tests/desktop-recovery.test.ts)）。

### 长对话折叠后，怎么核对当时的原文？

送给模型的请求视图会按估算预算做只读折叠和增量摘要，报错、冲突和待确认项会被保留，历史图片在视图中换成占位符，以控制输入长度。数据库里的原始消息不会被改写，会话需要核对细节时只能按自身权限分页读回原文（见 [预算与折叠](src/context/budget.ts) 与 [原文回读](src/runtime/history-read.ts)）。

### 隔离脚本怎么省掉反复调用，又不绕过权限？

多文件统计若全靠模型逐轮调用工具，往返次数会很快增加。可选的隔离脚本跑在无直接文件与网络权限的独立线程中，只能复用白名单内且当前已授权、免审批的只读工具子集，每次内部调用仍经过权限检查和审计记录，并计入本次运行的调用预算。文件检索默认避开敏感路径，内置网页抓取拦截内网地址，内置时间服务不继承宿主环境变量（见 [隔离脚本](src/tools/run-code/index.ts)、[联网工具](src/tools/web.ts) 与 [脚本边界测试](tests/run-code-tool.test.ts)）。

### 偏好记错了、检查漏报了怎么办？

仅秘书通过模型工具写入和删除记忆时，必须引用当前真实用户消息里的原话，减少猜测或外部网页内容混入长期偏好的可能，删除后也不会改写历史对话或已生成文件。定时检查结束时必须提交结果，漏报会被标成不确定，不会安静地当成正常。休眠或离线期间错过的单次执行任务会跳过并记录，避免恢复后盲目补跑（见 [记忆存储](src/memory/store.ts)、[定时调度](src/scheduler/scheduler.ts) 与 [定时边界测试](tests/scheduler-m7-boundaries.test.ts)）。

## 技术与许可

- **技术栈** — TypeScript ESM、Node.js `>=22.19.0`、内置 `node:sqlite`、Electron 43、React 19、Vite，校验使用 Vitest、Biome 与 Playwright。
- **入口与界面** — [src/desktop/](src/desktop/) 桌面端 · [src/dev/](src/dev/) 命令行入口 · [src/host/](src/host/) 共用装配层。
- **角色与能力** — [src/secretary/](src/secretary/) 协调与委派 · [src/memory/](src/memory/) 个人记忆 · [src/scheduler/](src/scheduler/) 定时调度 · [src/mcp/](src/mcp/) 本地扩展服务。
- **运行时与工具** — [src/engine/](src/engine/) 执行内核 · [src/runtime/](src/runtime/) 状态机与审计 · [src/context/](src/context/) 上下文视图 · [src/tools/](src/tools/) 读写、检索、PDF、图片、联网、脚本、命令与只读子任务。
- **相关文档** — [本地构建与使用](docs/desktop-candidate.md) · [命令与隔离脚本](docs/worker-execution.md) · [只读子任务](docs/worker-subagent.md) · [既有评测记录索引](evals/external/README.md)。

### 上游来源与许可

- **Pi** — 执行内核源码直接收入仓库，来自 `earendil-works/pi` `v1.12.0`（MIT），仅保留本地取消边界修改，见 [UPSTREAM.md](src/engine/pi/UPSTREAM.md) 与 [LICENSE](src/engine/pi/LICENSE)。模型、MCP 与 Schema 依赖 `@earendil-works/pi-ai`、`@earendil-works/pi-mcp`、`@earendil-works/pi-schema` `1.12.0`。
- **EnsoCode** — 补丁解析改编自 `J3n5en/EnsoCode` `v0.3.11`（MIT），增加了多处匹配拒绝与尾换行保留，见 [UPSTREAM.md](src/tools/apply-patch/UPSTREAM.md) 与 [LICENSE](src/tools/apply-patch/LICENSE)。
- **随包声明** — 其他依赖包含 `pdfjs-dist` 离线 CMap（Apache-2.0）、`croner`（MIT）、`quickjs-emscripten`、`@mozilla/readability`、`linkedom`、`turndown`、`unpdf`、Electron 与 React 19。Windows 打包时由 [generate-notices.mjs](scripts/generate-notices.mjs) 生成 `resources/THIRD_PARTY_NOTICES.txt`。

本仓库根目录目前无 `LICENSE` 文件，上述上游代码与依赖各自保留原有许可。
