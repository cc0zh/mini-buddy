# mini-buddy 求职代表作说明与技术深挖指南（M9 口径）

基线版本：`6f5eb14`（M8 Windows 桌面验收基线）｜评测与证据分支：`feat/m9-task-evaluation`（`d4feb18` → `ca7de2c` → `e88abdf`）。  
本文所有数字均直接引自仓库内冻结的脱敏证据（`eval/m9/results/`），未包含任何模拟成功率换算、费用估算或未实测能力。

---

## 一、短项目描述与简历要点（可直接采用）

### 短项目描述
**mini-buddy（个人 AI 秘书，TypeScript / Node.js / SQLite / Electron）**：面向单人可理解、可维护的模块化单体 AI 秘书。复用 `pi-agent-core` 作为唯一执行循环，自研 SQLite 运行时（会话隔离、单写者、审批门禁、副作用恢复）、有界上下文工程、Secretary/Worker 两层委派与桌面端交互，并在 M9 补充了可复跑的离线单因素对照、故障矩阵与限量真实模型探针。

### 简历要点（4 条，均对应仓库源码与冻结证据）
1. **双层委派与运行可靠性**：设计 `Secretary`（只协调、零执行工具）与 `Worker`（只执行、受限目录与 `file_write`/`file_patch` 审批）两层独立会话模型，共用同一套 `pi-agent-core` 循环与 SQLite 单写者 Runtime；通过真实 OS `SIGKILL` 测试覆盖意图/副作用/回执三窗口（[`tests/runtime-m2-3.test.ts`](../tests/runtime-m2-3.test.ts)），并验证拒批零写入、审批等待跨宿主重开单次落盘与 HTTP 429/500 有界快失败（[`eval/m9/results/faults-v1.json`](../eval/m9/results/faults-v1.json)）。
2. **上下文折叠与回读盈亏实测**：实现只读工具结果折叠策略 `read-only-fold-v1` 与按 `msg:<id>` 分页回读工具 `history_read`；在离线成对对照（`n=3`）中将 Worker `tools` schema 开销（`+555 B/请求 × 10 = +5550 B`）与输入折叠收益（`-14782..-14781 B`）拆解核算，证实**策略整体净省 Worker 字节 `-9232..-9231 B`（全链 `-12098..-9240 B`）**，同时用独有事实回读反例证伪“盲目折叠必省流量”——触发一次 `history_read` / 重读后净增 Worker 字节 **`+15197 B` / `+14091 B`**、全链 **`+17397 B` / `+13569 B`**（[`eval/m9/results/v2-offline.json`](../eval/m9/results/v2-offline.json)）。
3. **可复核评测体系与反作弊检验**：构建与产品代码解耦的离线评测入口（[`eval/m9/run.ts`](../eval/m9/run.ts)），以独立磁盘解析真值、SHA-256 只读保护、审批回执与 `buildDesktopSnapshot` 投影作为外生判据，配合 **19/19** 检测器正负自检（含假完成、错值、旧纠正、折叠后零回读凭猜、等价格式正对照）及冻结证据只读保护，避免把助手自报成功或脚本固定顺序当交付依据。
4. **发现并定位真实恢复缺口**：通过同源 `DesktopController` 复现“秘书处理审批通知中途退出并重开”路径：审批与落盘本身仅执行 1 次无重复写，但因 M2 队列安全不变量，后续追问与完成通知被阻塞在 `interrupted` 通知之后，且桌面 UI 隐藏该阻塞运行并把停止按钮指向队尾消息（已单列 P1 缺口与最小修复建议，见 [`eval/m9/README.md`](../eval/m9/README.md)）。

> **不能写进简历的说法**：不得把 19 个自检或离线重复跑写成“自主模型成功率”；不得把 `n=1` 的本机 Magpie 探针（`fold_on` 18 req / `fold_off` 21 req）宣传为“折叠稳定提速或省 token X%”；不得把序列化 UTF-8 字节换算成 API 账单；不得把 `buildDesktopSnapshot` 投影检查称作实机 GUI 自动化，也不得把脚本模拟纠正/审批称作真人干预。

---

## 二、5 分钟演示路线

### 目标体验
从两份含大量无关文本的本地只读资料（`policy_memo.txt` + `vendor_quotes.txt`）核对采购合规与费用，中途更正一项数量（跨免运费与升级审批阈值），经单次人工审批后在可写目录产出可核查的 `audit_report.json`。

### 演示步骤（实机有模型 vs 离线备用）
1. **准备材料（0:30）**：在隔离临时目录准备两份合成资料与一个空可写输出目录（离线已内置于 [`eval/m9/fixtures.ts`](../eval/m9/fixtures.ts)）。
2. **启动入口（0:30）**：
   - 有本机已配置模型服务时：`pnpm run dev:secretary`（或桌面 `pnpm run desktop:dev`，需本地 Electron 二进制）。
   - **无直播模型时的离线备用入口**：直接运行 `node eval/m9/run.ts`（默认仅打印终端摘要，不写文件、不触网）与 `node eval/m9/run.ts --faults`（展示正常/429/500/拒批/重开 6 项外部事实）。*声明：离线入口由确定性回环网关驱动，不可当作现场模型自主推理演示。*
3. **派工与中途纠正（1:30）**：提出核对需求后，在后台工作期间发送一次数量纠正（`KBD-02` 由 `2` 改为 `3`），说明 Secretary 如何转交原 Worker 续改而不丢主会话响应。
4. **单次审批与结果核查（1:30）**：展示 `file_write` 写入前的审批暂停（写目录此刻为空），人工核对目标路径与备注后批准；完成后打开磁盘上的 `audit_report.json`、只读源目录未篡改与审批回执记录。
5. **反例与限制收尾（1:00）**：展示“拒绝批准零写入”与“折叠后回读抵消节约”的实测对比，坦诚说明当前未覆盖自动 429 退避重试及通知中途退出重开后的桌面 UI 恢复缺口。

---

## 三、30 分钟技术深挖：一条端到端任务串联 6 个核心问题

以 `STANDARD_SCENARIO` / `RECALL_SCENARIO`（两份文档 + 中途纠正 + 审批写盘 `audit_report.json`）为主线：

### Q1：为什么复用 `pi-agent-core` 而不是自己写 Agent 循环？自研边界在哪里？
- **回答要点**：只维护一套循环避免双循环分叉。[`src/engine/pi/`](../src/engine/pi/) 复用官方 `pi-agent-core`（1.12.0 基线，保留许可与上游测试 [`tests/upstream/`](../tests/upstream/)），只管模型调用、流式事件与工具配对；**所有业务事实与可靠边界都归自研模块**——[`src/runtime/`](../src/runtime/)（Session/Run/Event/审批/恢复/SQLite 单写者）、[`src/context/`](../src/context/)（预算/折叠/增量摘要）、[`src/secretary/`](../src/secretary/)（两层委派与回流）、[`src/tools/`](../src/tools/)（路径授权与受限计算）。
- **追问落点**：模型请求前用 Pi 的 `transformContext` 钩子接出有界上下文（[`src/runtime/context-hook.ts`](../src/runtime/context-hook.ts)），不侵入 `agent-loop.ts` 核心状态机。

### Q2：Secretary 和 Worker 为什么要拆成两层独立会话？中途纠正怎么不覆盖或错发？
- **回答要点**：Secretary 只有 `session_create/list/read/send/stop/answer` 等协调工具，没有文件执行工具；Worker 相反。两者共享 Runtime 与 SQLite，通过 `parentSessionId`、`originMessageId`、`role` 关联（[`src/secretary/coordinator.ts`](../src/secretary/coordinator.ts)、[`src/secretary/tools.ts`](../src/secretary/tools.ts)）。
- **防误用**：Worker 完成/等待事件只作为 `inputKind="notice"` 的 `CHILD_SESSION_UPDATE` 快照回流，明确标示非最新权威；Secretary 必须调用 `session_read` 核对当前状态与回执后再汇总。并行 Worker 先完成时载荷附带 `activeSameOriginRuns`，避免误以为全部任务已结束。
- **M8 用户可见层隔离**：[`src/desktop/main/projection.ts`](../src/desktop/main/projection.ts) 过滤 `inputKind="notice"`，不让内部回流污染用户对话列表（评测 `m8LeakedNotices` 全为 `0`）。

### Q3：上下文折叠到底省不省？为什么你们反而测出了“变贵”的反例？
- **回答要点**：[`createReadOnlyFoldStrategy`](../src/context/index.ts) 只在出站请求视图上折叠“已结束、可回查、>4000 字符、早于最近 2 个工具轮次”的只读 `toolResult`，不改 SQLite 原文、不破 `toolCall/toolResult` 配对。
- **精确盈亏账（`v2-offline.json`，`n=3` 交错，含 `history_read` schema 的策略整体效果）**：
  - 无回读需求时（`2: context_folding`）：Worker `input` 省 `-14782..-14781 B`，`tools` 因自动挂载 `history_read`（[`src/runtime/runtime.ts`](../src/runtime/runtime.ts) `shouldIncludeHistoryRead`）固定多 `+5550 B`（`+555 B × 10`），**净省 Worker `-9232..-9231 B`（全链 `-12098..-9240 B`）**；Secretary 已默认带 `history_read`，无额外 schema 差。
  - **一旦后续步骤需要已折叠的独有事实**（`2R: folded_fact_recall`）：多 1 次请求且文档重新回到上下文，`history_read` 路径 Worker 净增 **`+15197 B`（全链 `+17397 B`）**；`file_read` 重读路径 Worker 净增 **`+14091 B`（全链 `+13569 B`）**。
- **真实模型探针边界**：[`eval/m9/results/live-magpie.json`](../eval/m9/results/live-magpie.json)（`deepseek/deepseek-flash`，`n=1`/条件，零重试）中，`fold_on` 业务与无错均通过（18 req，全链 527072 B，`input=136765 + output=6145 = 142910` tokens，`cached=73344` 为 `input` 子集，`folded=5`，`history_read=2`）；`fold_off` 业务文件、纠正、审批与 M8 均通过，**但有两次工具报错（总判定保留 `fail`）**，未增加用户纠偏，具体错误和恢复过程未记录。由于 `n=1` 且路径不同，不作稳定性或提效比例结论。

### Q4：单写者 SQLite 与“副作用不确定”怎么处理？为什么新发现了一个桌面端 P1 缺口？
- **回答要点**：写操作采用 `intent` → 审批/执行 → `receipt` 落盘，禁止盲目重放不确定副作用。[`tests/runtime-m2-3.test.ts`](../tests/runtime-m2-3.test.ts) 用真实子进程 `SIGKILL` 实测三个崩溃窗口：意图后/执行前（`count=0`，标 `UNKNOWN` 后可安全重试 1 次）、执行后/回执前（`count=1`，标 `UNKNOWN` 阻断队列防止二次写入）、回执后（复用结果不重执行）。
- **本轮实测新发现的真实缺口**：在“秘书正处理审批通知时关闭并重开”（`DesktopController` 同源复现，见 [`eval/m9/README.md`](../eval/m9/README.md)）中，审批卡片正常留存且批准后文件仅写 1 次，**但**：底层 `getBlockingRun`（[`src/runtime/store.ts`](../src/runtime/store.ts)）按安全不变量把 `interrupted` 通知留在队首，阻塞了后续完成通知和普通追问；而桌面投影 [`src/desktop/main/projection.ts`](../src/desktop/main/projection.ts) 未渲染 `interrupted` 状态，且停止按钮指向队尾 `queued` 消息，导致普通用户在原会话内点停止也无法解锁（当前需新建会话绕开）。这正是工程原则里“把底层安全不变量暴露成可理解的用户操作”的典型反例。

### Q5：多 Worker 并发对照为什么必须拆开“固定总量”和“宿主配置”？为什么配对差比组中位数差更诚实？
- **回答要点**：`openSecretaryHost` 的 `resolveChildConcurrencyCap(n) = n - 1` 同时改变了总量与子上限，不能直接归因给子上限；因此评测中把宿主配置对照（`1B`）与固定 `maxConcurrentRuns=3`、只改 `maxChildConcurrentRuns: 1 vs 2` 的机理对照（`1A`）严格分开。
- **反例证据**：在 `v2-offline.json` 实验 `1A`（5 对交错，`delay=60ms`）中，虽然在途 Worker HTTP 重叠稳定从 `0 ms` 升至 `128.62 ms`，但逐对耗时差为 `-330.35 / -283.93 / -491.48 / -127.89 / +224.77 ms`（**4 快 1 慢**，配对差中位数 `-283.93 ms`、组中位数差 `-235.98 ms`）；此前一轮首跑甚至出现**符号相反**（`medOfDiffs = -107.12 ms` vs `diffOfMeds = +9.73 ms`）。原因在于纠正、汇总、审批与秘书核验属于串行关键路径，端到端收益远小于直觉。

### Q6：这个系统目前有哪些诚实的实用限制？
- **HTTP 429/500**：当前无自动退避重试（[`faults-v1.json`](../eval/m9/results/faults-v1.json) 实测 1 次 `429` 即快失败、`500` 有界终止且零写入）；且 `500` 报错文案比 `429` 更笼统。
- **桌面 `interrupted` 阻塞恢复**：通知中途退出重开后，原会话需新建对话或底层 `stopRun` 才能解锁。
- **评测覆盖边界**：真实模型仅 `n=1`/条件可行性探针，未做多任务统计显著性评估；无实机 GUI 点击、无真人操作耗时、无长期跨会话记忆质量对比（M6 留待项目收尾后参考 EnsoCode 再调整）。

---

## 四、给陌生维护者的定位与复跑索引

| 想改动 / 验证的内容 | 源码或测试路径 | 离线验证命令 |
| --- | --- | --- |
| 执行循环与上游测试 | [`src/engine/pi/`](../src/engine/pi/)、[`tests/upstream/`](../tests/upstream/) | `pnpm run test:upstream` |
| Runtime 队列、审批、崩溃恢复 | [`src/runtime/runtime.ts`](../src/runtime/runtime.ts)、[`tests/runtime-m2-3.test.ts`](../tests/runtime-m2-3.test.ts) | `pnpm exec vitest run tests/runtime-m2-3.test.ts` |
| 上下文折叠与 `history_read` | [`src/context/index.ts`](../src/context/index.ts)、[`src/runtime/history-read.ts`](../src/runtime/history-read.ts) | `pnpm exec vitest run tests/context-m4-compaction.test.ts` |
| 秘书/Worker 委派与并发 | [`src/secretary/coordinator.ts`](../src/secretary/coordinator.ts)、[`tests/m5-concurrency-steer.test.ts`](../tests/m5-concurrency-steer.test.ts) | `pnpm exec vitest run tests/m5-concurrency-steer.test.ts` |
| M9 离线对照 / 故障矩阵 | [`eval/m9/run.ts`](../eval/m9/run.ts)、[`eval/m9/faults.ts`](../eval/m9/faults.ts) | `node eval/m9/run.ts` / `node eval/m9/run.ts --faults` |
| 全仓门禁 / 评测严格类型检查 | [`package.json`](../package.json)、[`eval/m9/tsconfig.json`](../eval/m9/tsconfig.json) | `pnpm run check` / `pnpm exec tsc -p eval/m9/tsconfig.json --noEmit` |
