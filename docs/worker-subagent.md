# Worker 内部只读子 Agent 与七项能力集成说明

## 1. 架构定位（P2）

在 `Secretary → Worker` 主链路基础上，为 Worker 增加**一层独立上下文只读子 Agent（`subagent`）**，仅用于当前 Worker 单次交付内的取证（`explore`）与独立核验（`verifier`）：

- **借鉴与简化**：参考 EnsoCode `childProfileTools.ts` 的只读工具档位与禁止再委派边界，以及 MiniMax `explore` / `verifier` 角色分离，收束为个人助手所需的最小机制。
- **深度限制（Host 强制）**：严格限制为 **1 层**（`role="subagent"`，`parentSessionId=<workerSessionId>`）。`subagent` 工具仅在 `role="worker"` 且存在至少一个合规只读工具时挂载；秘书与子 Agent 均不挂载，`Runtime.createSubagentBridge().beginSubagentRun()` 在宿主侧再次校验父会话角色，非 Worker 一律拒绝（`SUBAGENT_NESTING_FORBIDDEN`）。
- **不冒充顶层派单**：`SecretaryCoordinator` 仅投递 `role="worker"` 子事件，桌面投影仅展示 `parentSessionId === secretarySessionId && role === "worker"`；内部子 Agent 不会向秘书发 `CHILD_SESSION_UPDATE`、不会直接向用户汇报。
- **无死锁并发设计**：子 Agent 通过独立 `SubagentSemaphore`（宿主级共享，默认 `maxConcurrentSubagents=2`）与既有 `createConversationAgent` + SQLite 持久化执行，**不占用** Runtime 的 `maxConcurrentRuns` / `maxChildConcurrentRuns` 队列槽位。并发 Worker 同时调用 `subagent` 不会互相等待死锁，也不会挤占秘书响应。

## 2. 权限分级与隔离

- **只读白名单（`SUBAGENT_ALLOWED_READONLY_TOOLS`）**：`file_list`、`glob`、`grep`、`file_read`、`calculate`、`skill_read`、`web_search`、`web_fetch`。
- **硬拒绝黑名单（`SUBAGENT_DENIED_TOOLS`）**：`subagent`、`shell`、`bash`、`powershell`、`exec`、`run_code`、`codemode`、`file_write`、`file_patch`、`file_delete`、`file_edit`、`ask_user`、`plan_update`、`history_read`、`memory_*`、`schedule_*`、`session_*`。
- **严格交集与实时撤销**：子 Agent 工具集仅取父 Worker 当前实时候选只读快照（在挂载 `shell`/`run_code`/`subagent` 之前截取）∩ `SUBAGENT_ALLOWED_READONLY_TOOLS` ∩（可选 `allowedTools` 窄化参数）。显式请求禁止工具直接返回 `SUBAGENT_TOOL_FORBIDDEN`。每次子工具调用前实时重验父级可用性与 `verifyPermission`（如运行中关闭联网会立即阻断后续 `web_fetch`/`web_search`）。
- **双向防越权**：`run_code` 的 `RUN_CODE_DENIED_TOOLS` 同步包含 `subagent`，JS 沙箱无法间接委派子 Agent。
- **上下文隔离**：子 Agent 从全新空消息列表启动，仅接收显式传入的 `task` / `context` / `acceptance`；不继承父 Worker 历史、秘书会话或个人记忆。

## 3. 有界预算、取消与失效保护

- **默认上限（可下调、宿主封顶）**：`maxTurns=6`（上限 10）、`maxToolCalls=12`（上限 20）、`timeoutMs=60000`（上限 120000）、`maxSubagentsPerParentRun=4`（SQLite 持久化计数）、`maxConcurrentSubagents=2`（宿主共享）、`maxResultChars=12000`。
- **取消与关闭**：父 Worker `stopRun` / `Runtime.close()` 通过 `AbortSignal` 立即中止运行中子 Agent，并落盘为 `cancelled`；超时落盘为 `failed`（`SUBAGENT_TIMEOUT`）。
- **中途改口与旧运行防护**：
  - 若父运行已被取消或 `supersede`，丢弃迟到结果并返回 `STALE_PARENT_RUN`（`isError: true`），绝不误报成功。
  - 若子 Agent 运行期间父 Worker 收到新 `steer` 指令，返回结果显式标注 `parentSteeredDuringRun: true` 与 `[STALE_WARNING: parent_steered_during_run]`，要求父 Worker 按最新指令复核。
- **重启恢复**：子 Agent 运行持久化在 `sessions`/`runs`/`messages`/`tool_executions` 中；进程重启时 `Runtime.recover()` 会将遗留 `running` 状态转为 `interrupted`。
- **失败显式回报**：达到轮次/工具上限、`length` 截断、空回复、`ROLE_MISMATCH` 均返回 `isError: true` 与清晰错误码，并在输出头附上 `[evidence_calls]` 工具实调摘要。

## 4. 七项能力集成与本地复现

本分支已合入：
- `feat/buddy-worker-execution`（`27e2856`）：受控 `shell`、隔离 QuickJS `run_code`
- `feat/buddy-worker-materials`（`d67f571`）：`glob`/`grep` 共享有界遍历与完整性标注、桌面 Web、`file_read` PDF（含 `pageOffset` 同页续读）与图片（视觉开关与预算去重）、4 个文档处理 Skills（含 PowerShell 5.1 语法与 XLSX sharedStrings）
- 本分支 P2：Worker 内部一层只读 `subagent`

### 验证命令

```powershell
# 1. 类型检查、静态检查与桌面构建
pnpm run typecheck
pnpm run lint
pnpm run desktop:build

# 2. 子代理与复合集成测试
pnpm exec vitest run tests/subagent-and-integration.test.ts

# 3. 完整单元测试
pnpm run test

# 4. 真实 Electron 窗口端到端验证（隔离临时 userData；可复用本机匹配的 electron@43.10.1）
$env:MINI_BUDDY_ELECTRON_PATH = "D:\Code\mini-buddy\node_modules\.pnpm\electron@43.10.1\node_modules\electron\dist\electron.exe"
node tests/desktop/run-capabilities-e2e.mjs
```

### 已知限制与待合入项

- **待上游增量修复合入**：独验在 `shell` 审批通过后发现 `stopRun` 取消时实际进程可能仍有晚到写入；执行分支原作者正在修复，待提供增量 ref 后再合入本候选并复跑验证。
- **开发环境 Electron 二进制**：本工作树自身 `node_modules` 未单独下载 `electron.exe`，上述 E2E 通过只读复用本机主仓完全匹配的 `electron@43.10.1` 二进制完成（独立临时 `userData`，未修改主检出）。
