# mini-buddy 求职代表作说明与技术深挖指南

基线版本：`6f5eb14`（M8 桌面基线）｜修复提交：`b110c51`（桌面中断阻塞恢复）｜交付核验：`f09c295`（含实机 ZIP 四序恢复独验）。  
历史冻结数字引自 `eval/m9/results/` 下 4 份未改动证据；本轮收紧后的自检数（`33/33` 与 `3/3` 中断窗口自检）单列标注，不回写历史分数。

---

## 一、简历成稿（短项目介绍 + 4 条可单独采用的要点）

**mini-buddy｜个人 AI 秘书桌面应用**（TypeScript、Node.js、SQLite、Electron）  
面向日常文件核对、资料整理与定时跟进的本地个人秘书，由单人独立设计与维护。执行循环直接复用开源 `pi-agent-core`，在其外围自研 SQLite 单写者运行时、上下文裁剪、两层会话协作与 Electron 桌面端，并配有可离线复跑的对照实验和故障回归。

- 围绕多资料核对、途中改要求和写盘前确认的个人办公场景，将对话协调与实际执行拆成两类独立会话并共享同一套 `pi-agent-core` 循环和本地 SQLite 状态，用户在后台处理期间仍可继续提问或纠正，写盘与改文件需逐次人工审批并留存回执，避免越权改写或自报完成。
- 面向应用退出重开与副作用安全，自研基于 SQLite 单写者锁的任务运行时并按意图、执行和回执管理高风险操作，配合真实子进程终止测试与重开回归验证拒批零写入、外部异常有界终止以及结果不明时不盲目重放。
- 围绕长文档多轮对话的上下文开销，实现可回查的只读输出折叠与按消息编号分页回读，搭建与业务代码解耦的离线对照实验和 33 项正负自检，实测表明无回读需求时策略整体可降低请求体字节，一旦需要回读被折叠的独有事实，额外往返和工具定义开销会抵消甚至超过节约。
- 面向桌面端日常可用性，定位并配合修复后台通知处理途中退出应用导致重开后原会话卡住的问题，将底层阻塞状态显式展示在界面上供用户手动继续或跳过队首中断项，并经交付包实测确认四种恢复与拒批次序下均不重复写盘且追问可正常回复。

> **不能写进简历的说法**：不得把检测器自检（历史 19 项、收紧后 33 项）或离线脚本重复跑写成“自主模型成功率”，不得把仅 1 次/条件的本机真实模型探针宣传为“稳定提效或省 token 比例”，不得把序列化 UTF-8 字节换算成 API 费用，不得把 SQLite 成功回执数说成操作系统底层写入审计次数，也不得把纯投影函数检查说成实机 GUI 自动化或把脚本模拟纠正/审批说成真人干预。

---

## 二、5 分钟演示路线（编排方案，未经真人掐表）

### 前置条件
- 已在 `D:\Code\mini-buddy` 完成构建，存在已安装依赖、本地 Electron 与打包产物 `release\`（无需外网）。
- 准备一个空临时可写目录与两份合成资料（[`eval/m9/fixtures.ts`](../eval/m9/fixtures.ts) 已内置，无需个人文件）。

### 实机桌面演示步骤（有已配置本地模型服务时）
1. **启动桌面端（0:30）**：在 `D:\Code\mini-buddy` 运行 `pnpm run desktop:dev`（或直接打开解压后的新版 `mini-buddy.exe`），连接本机已配置端点并仅授权合成只读/可写目录。
2. **派工与中途纠正（1:30）**：要求核对两份采购资料（含无关噪声文本），在后台处理期间补发一次数量纠正（例如把 `KBD-02` 从 `2` 改为 `3`，该项同时影响免运费与升级审批）。
3. **单次审批与落盘核查（1:30）**：展示 `file_write` 写入前处于审批等待且输出目录为空；核对路径与备注后点击批准，检查磁盘上的 `audit_report.json`、只读源目录未变以及已结算审批记录。
4. **中断恢复与反例收尾（1:30）**：展示 `node tests/desktop/run-recovery-e2e.mjs` 的自包含实机恢复回归（通知中途退出并重开后显示待恢复项，手动继续或跳过后追问正常回复且不重复写），顺带交代“拒绝批准零写入”与“折叠后回读抵消节约”。

### 无直播模型时的离线备用入口
- 对照与自检：`node eval/m9/run.ts`（默认仅终端输出，不写文件、不触网）。
- 故障矩阵：`node eval/m9/run.ts --faults`（展示正常/429/500/拒批/重开 6 项外部事实）。
- 桌面中断恢复 GUI 回归：`node tests/desktop/run-recovery-e2e.mjs`（使用本地受控回环网关，无需真实模型或旧数据库）。
- *明确声明：以上离线入口由确定性回环网关驱动，不可当作现场大模型自主推理演示。*

---

## 三、30 分钟技术深挖（编排方案，未经真人掐表）：一条端到端任务串联 6 个核心问题

以 `STANDARD_SCENARIO` / `RECALL_SCENARIO`（两份资料 + 中途纠正 + 单次审批写盘 `audit_report.json`）为主线：

### Q1：为什么复用 `pi-agent-core` 而不是自己写 Agent 循环？自研边界在哪里？
- **回答要点**：只维护一套循环避免双循环状态分叉。[`src/engine/pi/`](../src/engine/pi/) 复用官方 `pi-agent-core`（1.12.0 基线，保留许可与上游测试 [`tests/upstream/`](../tests/upstream/)），只负责模型流式调用与工具配对；所有业务事实与可靠边界归自研模块——[`src/runtime/`](../src/runtime/)（Session/Run/Event/审批/恢复/SQLite 单写者）、[`src/context/`](../src/context/)（预算/折叠/增量摘要）、[`src/secretary/`](../src/secretary/)（两层委派与回流）、[`src/tools/`](../src/tools/)（路径授权与受限计算）。
- **挂钩点**：模型请求前用 Pi 的 `transformContext` 钩子接出有界视图（[`src/runtime/context-hook.ts`](../src/runtime/context-hook.ts)），不侵入 `agent-loop.ts` 核心状态机。

### Q2：Secretary 和 Worker 为什么要拆成两层独立会话？中途纠正怎么不覆盖或错发？
- **回答要点**：Secretary 只装配 `session_create/list/read/send/stop/answer` 等协调工具，不直接挂载文件读写工具；Worker 持有宿主显式授权的执行工具。两者共享 Runtime 与 SQLite，以 `parentSessionId`、`originMessageId`、`role` 关联（[`src/secretary/coordinator.ts`](../src/secretary/coordinator.ts)、[`src/secretary/tools.ts`](../src/secretary/tools.ts)）。
- **防误用**：子会话完成/等待事件以 `inputKind="notice"` 的 `CHILD_SESSION_UPDATE` 快照回流，明确标示非最新权威；Secretary 需调用 `session_read` 核对当前状态。并行 Worker 先完成时载荷带 `activeSameOriginRuns`，避免误判全部任务结束。
- **M8 可见层隔离**：[`src/desktop/main/projection.ts`](../src/desktop/main/projection.ts) 过滤 `inputKind="notice"`，内部回流不进入用户对话列表（评测 `m8LeakedNotices` 均为 `0`）。

### Q3：上下文折叠到底省不省？为什么反而测出了“变贵”的反例？
- **回答要点**：[`createReadOnlyFoldStrategy`](../src/context/index.ts) 只在出站请求视图上折叠“已结束、可回查、>4000 字符、早于最近 2 个工具轮次”的只读 `toolResult`，不改 SQLite 原文、不破 `toolCall/toolResult` 配对。
- **精确盈亏账（统一 v2 口径 [`eval/m9/results/v2-offline.json`](../eval/m9/results/v2-offline.json)，`n=3` 交错，含 `history_read` schema 的策略整体效果）**：
  - 无回读需求时（`2: context_folding`）：Worker `input` 省 `-14782..-14781 B`，`tools` 因自动挂载 `history_read`（[`src/runtime/runtime.ts`](../src/runtime/runtime.ts) `shouldIncludeHistoryRead`）固定多 `+5550 B`（`+555 B × 10`），净省 Worker **`-9232..-9231 B`**、全链 **`-12098..-9240 B`**（3 对全链：`560059→547961`、`560059→547961`、`557198→547958`）。Secretary 默认已挂载 `history_read`，无额外 schema 差。
  - **一旦后续步骤需要已折叠的独有事实**（`2R: folded_fact_recall`，相对 `recall_fold_off` 全链 `560977 B`）：额外 1 次请求且文档回到上下文，`history_read` 路径 Worker 净增 **`+15197 B`（全链 `+17397 B`）**；`file_read` 重读路径 Worker 净增 **`+14091 B`（全链 `+13569 B`）**。
- **首次失败记录**：`2R` 首跑时网关误传 `maxChars: 16000`，超出 `history_read` 的 `MAX_HISTORY_READ_MAX_CHARS = 12000` 上限，导致循环校验失败（`hr=9`），修正为 `12000` 后通过。
- **真实模型探针边界**：[`eval/m9/results/live-magpie.json`](../eval/m9/results/live-magpie.json)（`deepseek/deepseek-flash`，**`n=1`/条件**，零重试）中，`fold_on` 通过（18 req，全链 `527072 B`，`input=136765 + output=6145 = 142910` tokens，`cached=73344` 为 `input` 子集，`folded=5`，`history_read=2`）；`fold_off` 业务文件、纠正、审批与 M8 均通过，**但有两次工具报错（保留原严格 `fail`）**，最终文件正确，未增加用户纠偏，具体错误和恢复过程未记录。`WK-5519` 在 `history_read` 前是否已离开上下文视野标为**未测**（原记录 `not_folded` 仅因未接抓包）。`n=1` 不作稳定性或提效比例结论。

### Q4：单写者 SQLite 与“副作用不确定”怎么处理？中断卡死怎么修的、为何不自动恢复？
- **回答要点**：写操作采用 `intent` → 审批/执行 → `receipt` 落盘，禁止盲目重放不确定副作用。[`tests/runtime-m2-3.test.ts`](../tests/runtime-m2-3.test.ts) 用真实子进程 `SIGKILL` 实测三个崩溃窗口：意图后/执行前（`count=0`，标 `UNKNOWN` 后可重试 1 次）、执行后/回执前（`count=1`，标 `UNKNOWN` 阻断队列防二次写入）、回执后（复用结果不重执行）。
- **已修复的通知中途退出卡死案例（`6478f89` → `b110c51`）**：
  - 旧版（`6f5eb14` / `6478f89`）中，底层 `getBlockingRun`（[`src/runtime/store.ts`](../src/runtime/store.ts)）正确把 `interrupted` 留在队首，但桌面投影隐藏了 `interrupted` 且停止按钮误指队尾 `queued` 追问，导致原会话点停止也无法解锁（文件虽仅写 1 次，用户对话却卡死）。
  - 修复版（`b110c51`）在 [`projection.ts`](../src/desktop/main/projection.ts) 显式投影 `blockingRun`（含 `queuedAfterCount` 与 `unknownToolCount`），并在 [`controller.ts`](../src/desktop/main/controller.ts) 新增 `resumeInterruptedRun`（有 `unknownToolCount > 0` 时拒绝盲目继续）与 `skipInterruptedRun`，由用户显式选择后才解除阻塞。
  - **为什么不自动恢复？** 保持保守策略：底层 `openSecretaryHost` 本身仍把 `interrupted` 留在队首，桌面只在 UI 上暴露明确入口，不把“有一次成功回执”夸大为“任意崩溃下自动 exactly-once”。
  - **实际交付 ZIP 四种重开次序外部核验（`f09c295`，独立验收用本机受控回环网关实测，非 OS 底层写入审计）**：
    - `s1_skip`（跳过队首中断通知）：完成，`file_write` SQLite 成功回执 `1` 条，追问正常回复。
    - `s2_resume_first`（先继续队首中断通知再审批）：完成，SQLite 成功回执 `1` 条，追问正常回复。
    - `s3_approve_then_resume`（先审批再继续旧的待审批通知）：完成，旧等待通知恢复时看到实时已完成状态汇报一次，新完成通知再汇报一次，共 **2 条汇报回复**，仍仅 **1 条** `file_write` SQLite 成功回执（无重复写）。
    - `s4_deny`（拒绝审批）：写目录为空，SQLite 成功回执 `0` 条，追问正常回复。
    - 四种次序均释放锁且无残留进程。**操作提示**：若已处理同一审批并确认对应 Worker 已完成，跳过旧的待审批通知可避免多跑一轮（**切勿推广为跳过未知写入的建议**）。

### Q5：多 Worker 并发对照为什么必须拆开“固定总量”和“宿主配置”？为什么配对差比组中位数差更诚实？
- **回答要点**：`openSecretaryHost` 的 `resolveChildConcurrencyCap(n) = n - 1` 同时改变总量与子上限，不能直接归因给子上限；因此评测拆开宿主配置对照（`1B`）与固定 `maxConcurrentRuns=3`、只改 `maxChildConcurrentRuns: 1 vs 2` 的机理对照（`1A`）。
- **反例证据**：在 `v2-offline.json` 实验 `1A`（5 对交错，`delay=60ms`）中，在途 Worker HTTP 重叠从 `0 ms` 升至 `128.62 ms`，逐对耗时差为 `-330.35 / -283.93 / -491.48 / -127.89 / +224.77 ms`（**4 快 1 慢**，配对差中位数 `-283.93 ms`、组中位数差 `-235.98 ms`）；此前一轮首跑甚至出现**符号相反**（`medOfDiffs = -107.12 ms` vs `diffOfMeds = +9.73 ms`）。纠正、汇总、审批与秘书核验属于串行关键路径，端到端收益远小于直觉。

### Q6：这个系统目前有哪些诚实的实用限制？
- **HTTP 429/500**：当前无自动退避重试（[`eval/m9/results/faults-v1.json`](../eval/m9/results/faults-v1.json) 实测 1 次 `429` 即快失败、`500` 有界终止且零写入）；且 `500` 报错文案（`"Provider returned a malformed or interrupted stream."`）比 `429`（`"Provider request failed."`）更笼统。
- **检测器与回执边界**：本轮已收紧 [`eval/m9/checker.ts`](../eval/m9/checker.ts)（全量写记录一致性、助手结构化内部通知泄露、真实回读回执关联、精确到分的金额解析）与 [`eval/m9/faults.ts`](../eval/m9/faults.ts)（确定性中断窗口钩子与无条件断言），自检从历史 `19` 项扩至 **`33/33`**（外加 `3/3` 中断窗口自检）；SQLite 成功回执数仍**不等于** OS 底层写入审计次数。
- **恢复与记忆边界**：中断恢复需用户显式点击继续或跳过，遇 `UNKNOWN` 副作用仍需人工核实；M6 记忆模块留待主线完成后参考 EnsoCode 再调整。
- **评测覆盖边界**：离线实验均基于确定性回环网关，真实模型仅 `n=1`/条件探针，未做多任务统计显著性评估与真人操作耗时测量。

---

## 四、给陌生维护者的定位与复跑索引

| 想改动 / 验证的内容 | 源码或测试路径 | 离线验证命令 |
| --- | --- | --- |
| 执行循环与上游测试 | [`src/engine/pi/`](../src/engine/pi/)、[`tests/upstream/`](../tests/upstream/) | `pnpm run test:upstream` |
| Runtime 队列、审批、崩溃恢复 | [`src/runtime/runtime.ts`](../src/runtime/runtime.ts)、[`tests/runtime-m2-3.test.ts`](../tests/runtime-m2-3.test.ts) | `pnpm exec vitest run tests/runtime-m2-3.test.ts` |
| 桌面中断恢复与 GUI 回归 | [`src/desktop/main/controller.ts`](../src/desktop/main/controller.ts)、[`tests/desktop-recovery.test.ts`](../tests/desktop-recovery.test.ts) | `node tests/desktop/run-recovery-e2e.mjs` |
| 上下文折叠与 `history_read` | [`src/context/index.ts`](../src/context/index.ts)、[`src/runtime/history-read.ts`](../src/runtime/history-read.ts) | `pnpm exec vitest run tests/context-m4-compaction.test.ts` |
| 秘书/Worker 委派与并发 | [`src/secretary/coordinator.ts`](../src/secretary/coordinator.ts)、[`tests/m5-concurrency-steer.test.ts`](../tests/m5-concurrency-steer.test.ts) | `pnpm exec vitest run tests/m5-concurrency-steer.test.ts` |
| M9 离线对照 / 故障矩阵 | [`eval/m9/run.ts`](../eval/m9/run.ts)、[`eval/m9/faults.ts`](../eval/m9/faults.ts) | `node eval/m9/run.ts` / `node eval/m9/run.ts --faults` |
| 全仓门禁 / 评测严格类型检查 | [`package.json`](../package.json)、[`eval/m9/tsconfig.json`](../eval/m9/tsconfig.json) | `pnpm run check` / `pnpm exec tsc -p eval/m9/tsconfig.json --noEmit` |
