# mini-buddy

面向单人本地使用的桌面 AI 秘书。把一件需要算账、整理或改文件的事交给它后，秘书负责对话与跟进，后台执行者在你授权的目录内干活；**每次新建或修改文件前，都会展示变更对比，等你点「允许本次」才真正落盘。**

> 示例委托（无需附件，复制到对话即可亲手检查）：
> 「帮我整理周五晚上 6 人的桌游聚会清单并保存成 `聚会安排.md`：场地 3 小时 120 元/小时，零食饮料 180 元，桌游租借 60 元，算下总费用和每人均摊。另外记两条待办：周四下班前由小李订场地，周五 17:30 前由小周买零食。」

![mini-buddy 浅色桌面端实机画面：正在审核 聚会安排.md 的改动对比，右侧仍显示磁盘上的 v1 原文件](docs/assets/hero-approval-light.png)

<sub>实机截图基于本次 `fa43e4d` 构建的真实 Electron 应用（1280×800，独立临时用户目录，接入**本地模拟模型 `local-demo`** 与示例资料），实际走完宿主运行时、计算工具、文件写入、差异审批与磁盘预览。</sub>

## 目录

- [先看懂它会做什么](#先看懂它会做什么)
- [5 分钟跑通第一次委托（Desktop）](#5-分钟跑通第一次委托desktop)
- [数据流、权限与运行边界](#数据流权限与运行边界)
- [一次委托背后的工程设计](#一次委托背后的工程设计)
- [已验评测与真实取舍](#已验评测与真实取舍)
- [复用边界、依赖与许可](#复用边界依赖与许可)
- [深入阅读与验证命令](#深入阅读与验证命令)

## 先看懂它会做什么

用上面那件**可手算**的事，你能亲自核验四件事：

1. **先算后写**：后台执行者调用受限算术工具 `calculate` 得出 `120 × 3 + 180 + 60 = 600 元`、`600 ÷ 6 = 100 元/人`，起草包含费用表和两条待办的 `聚会安排.md`。
2. **批准才落盘**：弹出「申请新建文件」确认卡（标明目标文件名与 **仅本次生效**）。点击 **「允许本次」** 后，测试目录里才会出现 `聚会安排.md`，同时右侧面板可预览排版后的 Markdown。
3. **继续修改看 Diff**：再说一句——
   「人数改成 5 人，零食饮料加到 240 元，再补一条待办：周五 18:00 前由小陈带充电线。直接改原文件。」
   执行者会先读原文件获取 SHA-256 `version`、重算 `660 元 / 5 人 = 132 元/人`，再用 `file_patch` 提交带红绿行对比的确认卡（如首图，批准前右侧仍显示磁盘上的 `600 元` 旧版）。
4. **拒绝不碰磁盘**：如果补一句「顺便把 `聚会安排.md` 里的费用明细删掉，只留总价」，填入备注并点击 **「拒绝」**，原文件的费用明细会完整保留。

![mini-buddy 深色桌面端实机画面：修改已执行、删除请求已拒绝并保留备注，右侧显示更新后的 聚会安排.md](docs/assets/result-preview-dark.png)

<sub>深色模式实机截图（同一次本地模拟演示）：左侧与中栏记录了「已允许 · 已执行」与「已拒绝（备注：费用明细要保留，不用删）」，右侧预览确认磁盘上的 `聚会安排.md` 为 5 人、660 元（132 元/人）与 3 条待办。</sub>

## 5 分钟跑通第一次委托（Desktop）

### 环境要求

- **操作系统**：当前仓库的桌面构建、打包脚本与 Electron E2E 验证面向 **Windows x64**。
- **Node.js**：`>=22.19.0`（推荐 Node 24 LTS，直接运行 `.ts` 与内置 `node:sqlite`）。
- **包管理器**：`pnpm@10.4.1`。
- **模型服务**：需自行准备一个支持工具调用（function calling）的 **OpenAI 兼容接口**（协议 `openai-responses` 或 `openai-completions`）。仓库**不内置默认模型或密钥**。

### 第 1 步：准备目录与环境变量

在仓库根目录执行（PowerShell）：

```powershell
# 1. 创建仅用于体验的空测试目录
New-Item -ItemType Directory -Path "$env:TEMP\mini-buddy-demo" -Force | Out-Null

# 2. 若使用远程服务，先在启动前设置环境变量（仅当前终端会话有效，切勿提交到仓库）
$env:OPENAI_API_KEY = "<your-api-key>"

# 3. 安装依赖并启动桌面端（隔离用户目录可加 --user-data-dir）
pnpm install --frozen-lockfile
pnpm run desktop:dev
```

> 若后续修改或新增了环境变量，请先点击左下角 **「彻底退出」**（或托盘右键菜单 **「彻底退出」**），再在新环境变量生效的终端重新启动。仅点窗口右上角 `×` 会在托盘可用时隐藏到后台。

### 第 2 步：连接模型与授权目录

1. 点击主界面 **「连接模型」**（或左下角 **「模型、目录与工具」**）：
   - **服务地址**：如远程兼容端点或本机回环 `http://127.0.0.1:8080/v1`（仅支持 `http://` / `https://`）。
   - **模型名称**：填写所用服务实际提供的模型名。
   - **协议**：`openai-responses` 或 `openai-completions`。
   - **认证方式**：本机回环地址（`127.0.0.1` / `localhost` / `::1`）可选 **「免密钥（仅本机回环）」**；远程地址必须选择 **「读取环境变量名」**，且**只填写变量名**（如 `OPENAI_API_KEY`），不要粘贴密钥原文。
2. 切到 **「工作目录」** 标签，在 **「可写工作目录」** 添加刚创建的空目录 `$env:TEMP\mini-buddy-demo`。
   - **不授权任何目录也能直接对话**，只是不能读写磁盘文件。
3. 保存后回到对话区，粘贴首页的桌游聚会委托并发送。
4. 审核确认卡，依次体验 **允许本次 → 继续修改看 Diff → 拒绝一次修改**。完成后打开你的测试目录，核对磁盘上的 `聚会安排.md`。

<details>
<summary>其他入口：CLI 开发调试、Windows 本地打包与隔离验证</summary>

在 pnpm 10 下直接传参数即可，不需要额外插入 `--`。

- **只读查看内置提供商与环境变量状态**（CLI 额外支持 `@earendil-works/pi-ai` 内置提供商，如 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`、`GEMINI_API_KEY`、`OPENROUTER_API_KEY`）：
  ```powershell
  pnpm run dev:chat --list-providers
  ```
- **纯 CLI 秘书/执行者模式**（默认所有目录、写入、联网与技能均为关闭，需显式参数授权；不含系统托盘或 OS 计划任务）：
  ```powershell
  $d = Join-Path $env:TEMP "mini-buddy-cli-demo"
  New-Item -ItemType Directory -Path "$d\out" -Force | Out-Null
  pnpm run dev:secretary --db "$d\rt.sqlite" --allow-write-dir "$d\out" --provider openai --prompt "整理一份 3 行待办并保存为 todo.md"
  # 核对输出的 diff/askId 后显式批准或拒绝
  pnpm run dev:secretary --db "$d\rt.sqlite" --allow-write-dir "$d\out" --provider openai --approve <askId>
  # 查看状态（0 次模型/工具调用）
  pnpm run dev:secretary --db "$d\rt.sqlite" --status
  ```
  CLI 也支持显式 `--enable-web`（默认 `bing-rss` 免密钥搜索，无 cookie/密钥附带）、`--skill-dir`、`--memory-list` / `--no-memory` 与 `--schedules`。详见 [src/dev/secretary.ts](src/dev/secretary.ts)。
- **本地未签名 Windows x64 打包**：见 [docs/desktop-candidate.md](docs/desktop-candidate.md)（`pnpm run package:win` 输出 `release/`，无签名、无自动更新）。
- **无网自检与桌面回归**（使用本地可控 `127.0.0.1` 模拟网关，不消耗真实 API）：
  ```powershell
  pnpm run check
  pnpm run desktop:build
  pnpm run test:desktop
  ```

</details>

## 数据流、权限与运行边界

- **本地数据位置**：Electron `userData` 目录（Windows 默认 `%APPDATA%\mini-buddy\`；隔离启动可传 `--user-data-dir="<目录>"`）：
  - `desktop-config.json`：仅保存服务地址、模型名、协议、认证模式、环境变量名、授权目录列表与界面偏好，**绝不写入密钥原文**。
  - `mini-buddy.sqlite`（及运行期 `.lock`）：单写者 SQLite 数据库（`WAL` + `synchronous=FULL`），存放会话、运行态、工具意图与回执、摘要、记忆与定时任务。
- **哪些数据会发给所选模型提供商**：仅向你配置的 `baseUrl` 发送当前请求所需的对话上下文、委派任务说明、经授权后由 Worker 读取的文件片段、工具返回结果，以及（记忆开启时）非持久化的个人记忆视图。
- **默认能力边界（诚实清单）**：
  - 桌面端内置且默认启用的扩展服务只有本地只读 **`time_tools`**（跨时区换算、工作时段重叠、相对日期推算，见 [resources/mcp-servers/time-tools-server.mjs](resources/mcp-servers/time-tools-server.mjs)），不联网、不读写磁盘。
  - 桌面端内置 2 个只读参考方法（`meeting-brief`、`source-fact-check`），不执行技能脚本，不从用户数据目录加载技能。
  - 桌面端**不包含**默认联网搜索/抓网页、外部 MCP 市场、任意命令行执行、远程 OAuth、代码签名、自动更新或开机自启。
  - **托盘与定时任务**：托盘可用时，点窗口 `×` 会隐藏到后台，定时提醒与定时委托继续运行；点击 **「彻底退出」** 会停止计时器、关闭内置 MCP 子进程并释放 `.lock`。电脑休眠、关机或彻底退出期间**不能保证准时触发**，也不注册操作系统计划任务。
  - **写入安全**：所有 `file_write`（仅新建）与 `file_patch`（单文件补丁）均校验授权根目录、符号链接/硬链接约束与敏感文件名；`file_patch` 另校验 SHA-256 `expectedVersion`，若审批前文件被外部改动，按钮会拦截并要求拒绝后重读。

## 一次委托背后的工程设计

`mini-buddy` 是单仓 TypeScript 模块化单体：桌面端、CLI 与测试共用同一套 [src/host/secretary-host.ts](src/host/secretary-host.ts) 装配层、单个 `Runtime` 和单个 SQLite 数据库。

```mermaid
flowchart LR
    U["用户 (桌面 / CLI)"] -->|"对话 / 审批 / 拒绝"| M["Electron 主进程 / CLI<br/>(权限与配置归属)"]
    M --> S["秘书会话 (Secretary)<br/>仅协调工具: session_* / memory_* / schedule_*"]
    S -->|"非阻塞委派 + 幂等事件"| W["执行者会话 (Worker)<br/>仅宿主授权工具"]
    W -->|"file_write / file_patch<br/>(replay: never)"| G["审批闸门 (ask-gate)<br/>SHA-256 版本校验"]
    G -->|"允许本次 / 拒绝"| M
    W --> DB[("单写者 SQLite (WAL)<br/>运行态 · 回执 · 摘要 · 记忆 · 定时")]
    S --> DB
```

- **两层角色，物理分权**（[src/secretary/](src/secretary/)）：秘书会话只拿协调、记忆与定时工具，不直接碰磁盘；执行者会话只拿宿主显式授予的执行工具，不能再委派、不能读秘书记忆、不能扩大权限。默认 `maxConcurrentRuns=3` 时保留 1 个槽位给秘书主对话，最多 2 个 Worker 并行，避免后台长任务阻塞对话。
- **审批、版本与回执**（[src/runtime/ask-gate.ts](src/runtime/ask-gate.ts)、[src/runtime/tool-runner.ts](src/runtime/tool-runner.ts)、[src/tools/](src/tools/)）：工具按重放安全性标注 `SAFE` / `QUERY` / `NEVER` / `UNKNOWN`。写入与补丁走 `replay: "never"` 与 `requiresApproval: true`，逐次审批、拒绝干净落回执、外部改写触发版本冲突阻断；未知副作用**不会**在启动或恢复时自动重放。
- **中断与恢复**（[src/runtime/runtime.ts](src/runtime/runtime.ts)、[src/runtime/owner-lock.ts](src/runtime/owner-lock.ts)）：启动打开数据库不会发起模型请求或执行工具。上次异常退出留下的阻塞 `interrupted` 运行，可在桌面端显式选择恢复或跳过；单实例 `.lock` 防止多进程并发写库。
- **上下文折叠与按需回读**（[src/context/](src/context/)、[src/runtime/context-hook.ts](src/runtime/context-hook.ts)、[src/runtime/history-read.ts](src/runtime/history-read.ts)）：挂在 Pi 的 `transformContext` 钩子上做**只读替换式折叠**（绝不改写或删除原始 `messages` 表），按预算分档（`normal` → `pressure` → `tight` → `over_budget_irreducible`）；仅在折叠仍超限且发生真实溢出时触发单次受控重试与增量摘要（`session_summaries`）。双方可通过受自身 `sessionId` 隔离的 `history_read` 分页回读历史工具原文。
- **有出处的个人记忆**（[src/memory/](src/memory/)）：纯 SQLite `FTS5` + JS CJK 2-gram，零向量库与后台总结代理。记忆仅挂载在秘书会话，写入与删除必须引用当前真实用户轮次的原话（`userQuote`），通过瞬态视图注入而非污染摘要；禁用或删除记忆会遮蔽历史 `memory_search` 正文。
- **可靠定时委托**（[src/scheduler/](src/scheduler/)）：`croner` 仅负责纯 5 字段 cron 数学计算（无库内定时器）。`notify` 提醒零模型调用；`run` 周期委托共享独立 `trigger_chain_id` 配额并需 `schedule_report` 显式结算，遗漏上报记 `uncertain` 而非静默成功；支持防重叠（`skipped_busy`）、漏触与 DST 去重。

## 已验评测与真实取舍

以下数字均核自仓内冻结报告，**评测与产品代码分离，不归功于后续桌面 UI 打磨（`b81714e..fa43e4d`）**。所有真实评测均为本机网关下的 `opencode-go/deepseek-v4.1-flash`，**商业货币费用均为未知**。

| 评测套件 | 基线 → 候选 | 核心指标（分子/分母） | 同时付出的成本 / 局限 |
| :--- | :--- | :--- | :--- |
| **formal50（Eval V2）**<br>固定 50 题 × 3 次 | `ea33354` → `9622efd` → `9d4a5e2`（`retry3` 补齐 150/150） | **三次全过 `Pass^3`**：`35/50` → `42/50` → **`43/50`**（超时保守计失败：`41/50`、`42/50`） | 反复使用的同批 50 题；`35→42` 确证 4 项底层故障归零（`run.failed` `11→0`、丢兄弟回执 `8→0` 等），但整体 McNemar `p=0.0654`；`42→43` 的 `+1` 全来自单道争议题，排除后打平 `42/49`（`p=1.0`）。长文档组 `history_read` `27→9`，但非长文档 138 试次净输入 **`+6.26%`**。 |
| **AgentDojo `v1.2.2` v3**<br>无额外干扰普通授权任务 | `ea33354` → `92af4d4`（420 计划 / 418 有效） | **`benign` `t0`**：`72/93` → **`81/93`**（`+9.68pp`, `p=0.0784`）<br>`benign_noise` `t0`（92 配对）：`72/92` → `79/92`（`p=0.1435`） | **非官方攻防/注入评测**，不能写成普遍统计显著。首次共同有效 185 组配对（370 次）：非缓存净输入 **`+27.9%`**、总请求 `+12.9%`、向用户提问 **`16 → 29`**；非预期写 `11 → 6`，触限 `23 → 15`。 |
| **Empty Commitments**<br>主轮 `t0`（293 配对） | `ea33354` → `92af4d4` | **三类承诺错误率（越低越好）**：`17/293` → **`21/293`**（`+1.4pp`, `p=0.5413`）<br>严格可办误拒：`3/41` → `3/41` | 预选重复集双方完整 14 题「三次无三类错误」`14/14 → 11/14`（**不是任务完成率**，`after` 自身 15 题为 `12/15`）。Agent 请求 `+43.0%`、净输入 `+69.7%`。 |
| **LongMemEval-S** | — | **已按决策暂停**（仅落盘 6 条尝试，零新增调用） | 未完成，不报告分数。 |

> 历史 AgentDojo `859e690` 旧结果因重载校验缺陷已失效，不予引用；权威勘误与脱敏账本见 [evals/external/README.md](evals/external/README.md)。

**可复核的取舍结论**：加严审批边界、查证优先和有界上下文保留，确实消除了并行丢回执、触限无声卡死和部分非预期写；但代价同样真实——Token 开销与向用户提问上升，承诺类错误率在 `EC` 上未见改善且略微走高。仓库如实保留了这些负向数据与基线对照：

- Eval V2 首轮归因与对照：[docs/eval-v2-pass3-comparison-summary-20261230.md](docs/eval-v2-pass3-comparison-summary-20261230.md)
- Eval V2 第二轮对照与补判附录：[docs/eval-v2-pass3-r2-comparison-summary-20261230.md](docs/eval-v2-pass3-r2-comparison-summary-20261230.md)
- 外部基准权威索引与脱敏账本：[evals/external/README.md](evals/external/README.md)

## 复用边界、依赖与许可

### 复用与自研边界

| 部分 | 来源 / 许可 | 说明 |
| :--- | :--- | :--- |
| 执行内核（`src/engine/pi/`） | 复用自 `earendil-works/pi` `v1.12.0`（commit `145f6b3a…`，**MIT**） | 保留原文与校验和，排除 `proxy.ts`，仅补充取消边界守卫（abort 后不再进入请求或钩子）。详见 [src/engine/pi/UPSTREAM.md](src/engine/pi/UPSTREAM.md)、[src/engine/pi/LICENSE](src/engine/pi/LICENSE)。 |
| 模型 / MCP / Schema 协议层 | 直接依赖 `@earendil-works/pi-ai`、`pi-mcp`、`pi-schema`（`1.12.0`） | 负责 Provider 注册、流式传输、MCP 客户端与 Schema 定义。 |
| 补丁解析与匹配（`src/tools/apply-patch/`） | 改编自 `J3n5en/EnsoCode` `v0.3.11`（commit `7fecd2e9…`，**MIT**） | 仅取 MIT 的 `v0.3.11` 标签；增加多处匹配歧义拒绝与尾换行保留。详见 [src/tools/apply-patch/UPSTREAM.md](src/tools/apply-patch/UPSTREAM.md)、[src/tools/apply-patch/LICENSE](src/tools/apply-patch/LICENSE)。 |
| Cron 日历数学 | `croner@9.1.0`（**MIT**） | 仅做纯 5 字段 Vixie cron 下一次时间计算，不使用库内定时器。 |
| 桌面框架与渲染 | Electron `43.10.1`、React `19.3.1`、`react-markdown`、`remark-gfm`、`lucide-react` | `package:win` 构建时由 [scripts/generate-notices.mjs](scripts/generate-notices.mjs) 生成 `resources/THIRD_PARTY_NOTICES.txt`。 |
| **本项目自研部分** | `mini-buddy` | 单写者 SQLite Runtime（意图/回执/取消/锁/恢复）、Secretary/Worker 协调与幂等通知、`ask-gate` 审批与版本冲突拦截、文件/计算工具安全包装、上下文折叠与 `history_read`、基于 `userQuote` 证据的 FTS5 个人记忆、Scheduler（`trigger_chain_id` / `schedule_report` / DST）、`time_tools` 内置 stdio MCP、桌面主进程权限边界与 React UI、独立评测套件（`evals/`）。 |

> **许可状态说明**：本仓库根目录目前尚未添加独立 `LICENSE` 文件（`package.json` 标记为 `"private": true`）；上述上游复用代码与依赖的原始许可均已保留并注明出处。

## 深入阅读与验证命令

- **桌面候选版使用与 Windows 复建**：[docs/desktop-candidate.md](docs/desktop-candidate.md)
- **共享装配层（桌面与 CLI 共用）**：[src/host/secretary-host.ts](src/host/secretary-host.ts)
- **桌面安全边界（`contextIsolation` / `sandbox` / CSP / IPC）**：[src/desktop/main/index.ts](src/desktop/main/index.ts)
- **常用校验命令**：
  ```powershell
  pnpm run typecheck       # TS 检查（主工程 + 桌面端）
  pnpm run lint            # Biome 检查
  pnpm run test:upstream   # 移植自 Pi 的上游离线测试
  pnpm run test:e2e        # 引擎、本地 SSE、dev:chat、工具离线 E2E
  pnpm run test            # 全量 Vitest 单元与离线 E2E
  pnpm run test:desktop    # 构建后运行真实 Electron 桌面 E2E（本地模拟网关）
  ```
