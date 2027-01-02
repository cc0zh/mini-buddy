# Worker 执行能力：受控 Shell 与隔离 JS 编程式调用

本文档说明 mini-buddy 为 **Worker** 新增的两项执行能力（`shell` 与 `run_code`）的实际入口、权限边界、设计取舍与集成注意事项。

> 两项能力**默认均关闭**，且**仅面向独立 Worker**；Secretary 会话绝不会被授予 `shell` 或 `run_code`。

---

## 1. 受控本机 Shell（`shell`）

- **模块位置**：`src/tools/shell.ts`
- **默认状态**：关闭（桌面配置 `shellEnabled: false`，设置 →「工具与技能」中显式开启/关闭）。
- **审批要求**：`requiresApproval: true`、`replay: "never"`。调用经人工审批（支持单次放行或按安全命令前缀在本会话内放行），审批卡片展示：
  - 完整待执行命令（`--- command ---`）
  - 解析后的起始工作目录（`Working directory`）及当前已授权目录范围
  - Shell 方言与超时上限（Windows 默认使用 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`，即 Windows PowerShell 5.1）
  - **显式风险提示**：这是**本机当前系统用户权限执行，并非文件沙箱**；起始工作目录和最小化环境仅作默认范围与防泄漏卫生措施，**不能**阻止已批准的命令访问授权目录外的文件或网络。
- **执行与加固**：
  - 仅允许 `cwd` 解析在已授权目录（`readDirs` / `writeDirs`）内或等于授权根目录；拒绝 UNC/网络路径、NUL 字节、不存在或非目录路径。
  - **最小化环境白名单**：不继承任意 `process.env`（隔离 API Key、Token、`NODE_OPTIONS`、`ELECTRON_RUN_AS_NODE` 等），并叠加非交互变量（`GIT_TERMINAL_PROMPT=0`、`GCM_INTERACTIVE=never`、`CI=true` 等），`stdin` 为 `ignore`。
  - Windows 使用 `-NoLogo -NoProfile -NonInteractive -EncodedCommand`（UTF-16LE）传入命令并强制 UTF-8 输出编码，避免引号转义与中文乱码，不绕过系统 ExecutionPolicy。
  - 独立限制 `stdout`/`stderr` 输出字节（默认各 32 KiB），超出时持续排空防止子进程死锁并标记 `stdoutTruncated`/`stderrTruncated`。
  - 超时（默认 30s，范围 0.5s–120s）或取消时终止整棵进程树（Windows 调用 `taskkill /T /F /PID`；POSIX 使用 detached 进程组 `SIGKILL`）。
  - **动态校验**：`getResourceVersion` 绑定开关状态、授权目录集合、Shell 可执行路径和解析后 `cwd`；等待审批期间关闭开关、改目录或调用 `revokeApproval` 均会阻止执行。
  - **重启安全**：`replay: "never"`；进程重启时处于 `intent` 状态的调用自动标记为 `unknown`（`UNKNOWN_EFFECT`），绝不自动重放。

---

## 2. 隔离 JavaScript 与编程式工具调用（`run_code`）

- **模块位置**：`src/tools/run-code/`（`types.ts`、`worker.ts`、`executor.ts`、`index.ts`）
- **隔离边界**：使用 `quickjs-emscripten`（`0.31.0`，独立 `.wasm`）运行于专用 `node:worker_threads` 线程。
  - 默认不暴露 `fs`、`process`、`require`、`fetch`、`Buffer`、`setTimeout`、宿主原型或任何原生网络/模块加载器。
  - `globalThis.tools` 与 `globalThis.console` 均 `Object.freeze` 且设为不可写/不可配置。
  - 同时支持**同步 CPU 预算中断**（QuickJS interrupt handler）、**内存上限**（`setMemoryLimit`）、**墙钟超时强杀**（`worker.terminate()`）和 **AbortSignal 取消**，避免死循环或异步挂起阻塞桌面 UI。
- **能力白名单与拒绝列表**：
  - 仅桥接**当前 Worker 实际已授予**、满足 `replay === "safe"`、**无需审批**且命中只读白名单 `RUN_CODE_ALLOWED_READONLY_TOOLS` 的工具。
  - 明确拒绝：`shell`、`file_write`、`file_patch`、`run_code`、审批、记忆（`memory_*`）、定时（`schedule_*`）、会话委派（`session_*`）、`ask_user`、`plan_update`、`history_read` 等；脚本内调用会立即返回 `[TOOL_FORBIDDEN]` 诊断错误。
  - 预留只读工具名（如 `file_grep`、`file_glob`、`grep`、`glob`、`pdf_read`、`image_read`），后续集成其他分支的只读检索/读取工具时，只要在 Worker 绑定中标记 `replay: "safe"` 且无审批要求即可无配置共享。
- **不绕过预算、校验与审计**：
  - 每个桥接子调用均经过 `verifyPermission` 实时重检、Pi `runToolCall` 完整参数 schema 校验，并通过 Runtime 的 `nestedCall` 钩子：
    - **默认共享计费**：未显式传入 `maxNestedToolCalls` 时，外层 `run_code` 与桥接子调用共同扣减 Run 的 `maxToolCalls`（默认 `24`，例如 `1` 外 + `13` 内计 `14`，合计第 `25` 次在执行前阻断）。**显式分层配额**：仅通过 `openSecretaryHost` / `createWorkerBindingFactory` 或 Run 级参数显式传入正整数 `maxNestedToolCalls` 时才独立计入子调用池并持久化到 SQLite `runs.max_nested_tool_calls`（恢复仍依持久值，旧共享 Run `NULL` 不受新配置影响）。**桌面与评测路径**：桌面端仅开启 `codeExecutionEnabled` 仍共享旧池（授权工具不自动扩大预算）；评测主 A/B 保持共享池，独立 C 组对照才显式传 `maxNestedToolCalls`。
    - 以 `<parentToolCallId>:sub:<seq>` 写入 SQLite `tool_executions`（`result_message_id = NULL`），保留完整审计且不向 LLM `messages` 注入孤立 `toolResult` 或大段中间全文；
    - 重启恢复时对未完成的 `:sub:` 只读 `safe` 记录自动收敛为 `error`，不会误锁恢复流程。
- **默认资源限制**：
  - 源码上限：64 KiB
  - 堆内存上限：32 MiB
  - CPU 预算：5s；墙钟超时：30s（上限 60s）
  - 单次最多子调用：24（单脚本并发 4，宿主并发 2）
  - 单条桥接消息：512 KiB；累计桥接字节：2 MiB
  - `console` 输出：16 KiB；最终返回值：32 KiB
- **打包资源**：`src/desktop/build.mjs` 会将 `src/tools/run-code/worker.ts` 打包为 `dist/desktop/resources/ptc/quickjs-worker.mjs` 并复制 `emscripten-module.wasm`，通过 `extraResources` 随安装包分发，运行时不依赖 `node_modules` 或 `app.asar`。

---

## 3. 已知限制与集成说明

- **Shell 并非沙箱**：若需强文件/网络隔离，应依赖操作系统容器/受限账户，而非 cwd 或黑名单。
- **QuickJS 堆内存检测机制**：`quickjs-emscripten@0.31.0` 的 `setMemoryLimit` 对普通 JS 对象分配立即生效，但对单次短循环中的大块 `Array`/`TypedArray`/`String` 分配可能延迟触发；因此我们在中断处理器及每个执行切片边界叠加 `computeMemoryUsage().memory_used_size` 校验并在超限或超时后强制终止 Worker 线程。
- **无动态 `extraTools` 审批扩展**：`createWorkerBindingFactory` 在追加 `shell` 与 `run_code` 之前采集只读候选快照，因此 `shell`、`run_code` 和外部需审批工具均无法通过 `run_code` 桥接。
- **与另一分支集成时**：
  - 共享触点仅涉及：`src/tools/index.ts`、`src/tools/registry.ts`、`src/host/secretary-host.ts`、`src/secretary/prompts.ts`、`src/runtime/{types,store,tool-runner,runtime}.ts`、`src/desktop/shared/contracts.ts`、`src/desktop/main/{config,controller,diff,index}.ts`、`src/desktop/preload/index.ts`、`src/desktop/build.mjs`、`src/desktop/renderer/features/settings/SettingsView.tsx`、`src/desktop/renderer/features/chat/DecisionCard.tsx`、`src/desktop/renderer/features/side-panel/WorkerPane.tsx`。
  - 若新增只读工具（如 `grep`、`glob`、`pdf_read`、`image_read`），确保工具定义设置 `replay: "safe"` 且 `requiresApproval` 为 `false`/未设；若名称不在 `RUN_CODE_ALLOWED_READONLY_TOOLS`，可按需补充或通过 `extraAllowedReadOnlyTools` 传入。
  - 切勿在 `SecretaryCoordinator` 中向 Secretary 会话绑定 `shell` 或 `run_code`。
  - `pnpm run desktop:build` 会自动生成 `dist/desktop/resources/ptc/{quickjs-worker.mjs,emscripten-module.wasm}`。
