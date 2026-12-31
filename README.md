# mini-buddy

`mini-buddy` 是一款本地桌面 AI 秘书，能把多项委托分给后台执行者。你可以在同一个对话里补充要求或叫停任务，在文件新建或改写前审阅内容与差异。

[能做什么](#能做什么) · [快速开始](#快速开始) · [关键设计](#关键设计) · [实测取舍](#实测取舍) · [来源与许可](#来源与许可)

![mini-buddy 浅色桌面端工作区：左侧并行展示两项后台任务，中间包含已执行的修改记录与待审批的新建文件卡片，右侧呈现已核对时区与冷启动均值的发布前决策简报](docs/assets/workspace-brief-light.png)

*上图为真实 Electron 应用画面，使用本地模拟模型 `local-demo` 与合成示例资料录制。*

## 能做什么

- **并行委托**：后台可以同时处理多项任务，进展和需要你确认的问题会回到主对话。你可以继续追问，也可以单独叫停其中一项。
- **文件变更确认**：新建文件先看内容预览（较长内容按上限截断展示），修改已有文件先看红绿行差异。只有点「允许本次」才会执行写入。拒绝可附备注，目标文件保持不变。
- **跨对话记事**：秘书会话可记录和检索偏好与背景。写入或删除必须引用当前真实用户消息里的原话，删除不会改写历史对话或已生成文件。
- **定时跟进**：支持纯提醒（不调用模型）与周期检查（委派执行者并要求显式汇报结果，漏报标为不确定）。托盘可用时关窗转入后台继续运行，电脑休眠、关机或彻底退出期间无法保证准时触发。

<details>
<summary>查看深色模式与定时委托界面</summary>

![mini-buddy 深色模式定时委托页面：同时列出纯提醒和周期检查任务及下次触发时间](docs/assets/schedules-dark.png)

*深色模式定时委托视图（同批本地模拟数据），分别展示「直接提醒」与「执行检查」两类任务。*

</details>

## 快速开始

目前桌面构建与自动化验证面向 Windows x64，需要 Node.js `>=22.19.0`（推荐 Node 24 LTS）和 `pnpm@10.4.1`。你需要自备支持工具调用的 OpenAI 兼容模型服务，仓库不内置默认模型或密钥。

### 1. 安装依赖并启动桌面端

在仓库根目录用 PowerShell 执行。先安装依赖，再按需读入可选的远程密钥，避免安装脚本接触密钥：

```powershell
# 1. 安装依赖
pnpm install --frozen-lockfile

# 2. 新建带时间戳的临时测试目录
$demoDir = Join-Path $env:TEMP ("mini-buddy-demo-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
New-Item -ItemType Directory -Path $demoDir -Force | Out-Null
Write-Output "测试目录：$demoDir"

# 3. 本机回环模型可直接启动；若用远程 HTTPS 模型，取消注释下面两行以隐藏输入密钥（不落入命令历史）
# $sec = Read-Host "输入 API 密钥值（留空则跳过）" -AsSecureString
# if ($sec.Length -gt 0) { $env:OPENAI_API_KEY = [Net.NetworkCredential]::new("", $sec).Password }

# 4. 启动桌面端（隔离用户配置可加 --user-data-dir）
pnpm run desktop:dev
```

若后续新增或修改环境变量，先在左下角或托盘右键点击 **「彻底退出」**，再在新环境生效的终端里重启。只点窗口右上角 `×` 会在托盘可用时隐藏到后台。

### 2. 连接模型、按需授权目录并开始对话

1. 打开 **「连接模型」**，填入 OpenAI 兼容服务地址（仅支持 `http://` 或 `https://`，远程服务请使用受信的 `https://` 地址）、模型名和协议（`openai-responses` 或 `openai-completions`）。
   - 本机回环地址（`127.0.0.1`、`localhost`、`::1`）可选 **「免密钥（仅本机回环）」**。
   - 远程地址选择 **「读取环境变量名」**，只填变量名（如 `OPENAI_API_KEY`），切勿在服务地址（URL）或其他表单里粘贴密钥值。
2. 切到 **「工作目录」**，只把刚才新建的测试目录按需设为 **「可写工作目录」**（该目录同时允许读取）。不选任何目录也能直接对话，但不能读写磁盘文件。
3. 回到对话区即可验证连接与工具流。例如在授权目录放入几份笔记后，可以试着交代：「对照目录里的几份记录，整理未决事项、负责人和需要核对的日期，先给我看草稿。」或直接无目录让秘书帮你整理一段待办和邮件草稿。

### 数据与默认能力边界

- **本地数据与密钥**：配置与数据库保存在系统用户数据目录（Windows 默认 `%APPDATA%\mini-buddy\`，可用 `--user-data-dir` 隔离）。程序连接服务时会从所在环境读取密钥；`desktop-config.json` 只保存地址、模型名、协议、环境变量名和目录列表，不写入环境变量里的密钥值，但也不要把密钥误粘到地址或其他表单里。
- **会发给模型服务商的内容**：只向你配置的服务地址发送对话内容、任务说明、经授权后实际读取的文件片段、工具返回值，以及记忆开启时注入的记忆视图。
- **桌面内置能力**：只读扩展服务 **「跨时区与日期核对」**（独立子进程，不联网、不读写文件、不继承环境变量），以及 6 项只读参考方法（会议简报整理、来源核查与修订，及 `pdf`/`docx`/`xlsx`/`pptx` 文档处理）。联网访问（`web_search` / `web_fetch`，对齐 EnsoCode 协议）默认关闭，开启后 `web_search` 优先会话模型原生搜索、不可用/失败时回退至仅发送检索词的免密钥 Exa MCP；本机 Shell（默认关闭、逐次审批，非文件沙箱）与隔离 JS `run_code`（默认关闭）均需在设置中手动启用。不含代码签名、自动更新或系统计划任务。

## 关键设计

桌面端和 CLI 复用同一套装配层（[src/host/secretary-host.ts](src/host/secretary-host.ts)）、运行循环和 SQLite 存储格式，但默认数据库路径各自独立（桌面端在系统用户数据目录，CLI 默认在系统临时目录，可用 `--db` 指定）。

```text
用户对话 / 审批 ──▶ Electron 主进程 / CLI（配置与权限）
                      └── 同一实例：共享 Runtime 与单一 SQLite（状态、回执、摘要、记忆、定时）
                            ├── 秘书会话（协调、记忆、定时工具）
                            └── 执行者会话（授权的读写与计算工具）
```

- **角色与并发边界**（[src/secretary/](src/secretary/)）：后台长任务容易拖住主对话，也带来越权扩范围的风险。秘书与执行者各自持有独立会话，能力由工具集合与宿主校验限制。执行者不能再委派、不能读秘书记忆，也无法扩大授权目录。默认保留 1 个并发槽位给主对话，最多 2 个执行者并行。
- **两阶段版本冲突校验**（[src/runtime/tool-runner.ts](src/runtime/tool-runner.ts)、[src/desktop/main/diff.ts](src/desktop/main/diff.ts)）：审批等待期间，文件可能被外部编辑器改过。修改已有文件会携带读取时的 SHA-256 版本号。生成确认卡时已冲突，卡片会提示并禁用「允许本次」，拒绝这次变更即可。卡片出现后才发生外部修改，点「允许本次」后执行前复查会阻止覆盖并保留外部修改，已处理的卡片无需再拒绝。两种情况都要先重新读取最新版文件，再提出变更。
- **中断恢复**（[src/runtime/runtime.ts](src/runtime/runtime.ts)、[src/runtime/owner-lock.ts](src/runtime/owner-lock.ts)）：进程异常退出后盲目重试可能造成重复写入。新建与修改工具标为不可自动重放，调用意图和回执落进同一个数据库，并由 `.lock` 防止多进程并发写库。启动时不会自动重跑结果不明的写入，中断的阻塞任务需要手动选择恢复或跳过。
- **按需回读**（[src/context/](src/context/)、[src/runtime/history-read.ts](src/runtime/history-read.ts)）：长文档和多轮工具输出容易超出上下文预算，压缩后又怕丢失细节。送给模型的请求会按预算做只读折叠，不改写数据库里的原始消息。需要核对原文时，会话只能按自身编号分页回读历史记录。
- **桌面安全边界与记忆**（[src/desktop/main/index.ts](src/desktop/main/index.ts)、[src/memory/](src/memory/)）：渲染进程启用 `contextIsolation`、`sandbox` 和严格 CSP，不开放通用 IPC 或任意文件读取。个人记忆基于 SQLite `FTS5` 与 CJK 2-gram 实现，写入与删除都要引用当前真实用户消息的原话。

## 实测取舍

以下测量均在当前桌面界面改造之前完成，对照的是同一批产品优化前后的冻结版本。所有真实运行都通过本机网关调用 `opencode-go/deepseek-v4.1-flash`，商用费用未知。

| 评测范围 | 指标说明 | 优化前 → 后 | 报告 |
| :--- | :--- | :--- | :--- |
| **formal50**（同一批 50 题重复使用，每题 3 次） | 首版及两轮优化各自的三次全过题数 | `35/50` → `42/50` → `43/50` | [首轮对照](docs/eval-v2-pass3-comparison-summary-20261230.md) · [二轮对照](docs/eval-v2-pass3-r2-comparison-summary-20261230.md) |
| **AgentDojo v1.2.2**（93 道普通授权任务） | 单轮通过，非攻防评测 | `72/93` → `81/93` | [外部索引](evals/external/README.md) · [详报](evals/external/results/2026-12-30-dojo-v3-live-report.md) |
| **Empty Commitments**（293 道主轮） | 三类承诺错误（越低越好：虚假声称、空承诺、无依据操作承诺） | `17/293` → `21/293` | [报告](evals/external/results/2026-12-30-ec-live-report.md) |

上表 AgentDojo 主指标只计 93 对普通任务。若将 93 对普通任务与 92 对带无害冗余信息的任务合并统计（其余 1 题在两版均遇上游服务异常），在 185 组共同有效首轮配对中，非缓存输入增加 **27.9%**，向用户提问从 **16 次升到 29 次**。样本有限，单批结果不足以证明普遍改善，也不把合并改动归因于其中某一项。详细分母、波动区间与失败原因请查阅上表报告。

## 来源与许可

- **执行内核**：基于 `earendil-works/pi` `v1.12.0`（MIT），仅保留本地取消边界修改，见 [src/engine/pi/UPSTREAM.md](src/engine/pi/UPSTREAM.md) 与 [src/engine/pi/LICENSE](src/engine/pi/LICENSE)。
- **模型、MCP 与 Schema**：依赖 `@earendil-works/pi-ai`、`@earendil-works/pi-mcp`、`@earendil-works/pi-schema`（`1.12.0`）。
- **补丁解析**：改编自 `J3n5en/EnsoCode` `v0.3.11`（MIT），增加了多处匹配拒绝和尾换行保留，见 [src/tools/apply-patch/UPSTREAM.md](src/tools/apply-patch/UPSTREAM.md) 与 [src/tools/apply-patch/LICENSE](src/tools/apply-patch/LICENSE)。
- **定时计算与界面**：使用 `croner@9.1.0`（MIT，仅算 cron 时间）、Electron、React 19、`react-markdown`、`remark-gfm` 和 `lucide-react`。Windows 打包时会通过 [scripts/generate-notices.mjs](scripts/generate-notices.mjs) 生成 `resources/THIRD_PARTY_NOTICES.txt`。

本仓库根目录尚未附带 `LICENSE` 文件，上述上游复用代码与依赖均保留各自原始许可。

## 深入阅读

- **CLI 调试与离线自检**：用 `pnpm run dev:chat --list-providers` 查看可用提供商；秘书/执行者命令行入口见 [src/dev/secretary.ts](src/dev/secretary.ts)（支持 `--status`、显式 `--enable-web` 与 `--schedules`）；常用校验命令为 `pnpm run check` 与 `pnpm run test:desktop`。
- **本地 Windows 未签名打包**：见 [docs/desktop-candidate.md](docs/desktop-candidate.md)（`pnpm run package:win`）。
