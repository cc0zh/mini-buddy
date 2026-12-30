# mini-buddy Eval V2 Pass^3 失败归因与修复优先级报告（改动前冻结基线）

> **阶段边界**：本文档仅做改动前归因与优先级排序，**未修改**任何产品代码（`src/`）、提示词、策略、测试基准、判据、校准、题库/材料或历史结果目录。所有复现均在独立系统临时目录内使用真实核心模块与离线可控边界完成（真实 Agent/模型/裁判/网关调用 = **0**）。

## 1. 基线核对、数据来源与可见范围

### 1.1 代码与成绩一致性
- **基线提交**：`ea33354`（分支 `fix/mini-buddy-pass3-reliability`）。经 `git diff --stat 38ee7bb..HEAD -- src/ package.json pnpm-lock.yaml` 与 `24526d2..HEAD` 核对，**差异均为 0**：当前产品源码与原 142 批（`38ee7bb`）及补测 8 批（`24526d2`）字节一致。
- **离线零调用重放**：执行 `node evals/v2-tools.ts rejudge --collection formal50 --k 3 --traces evals/results/formal50-blackbox-live-20261229/traces-observable.jsonl,evals/results/formal50-blackbox-live-20261229-backfill8/traces-observable.jsonl --semantic-verdicts evals/results/formal50-eval-v2-live-20261229/semantic-verdicts.jsonl --output <temp>` 后运行 `compare-results`：
  - `matchedSlots = 150 / 150`，`changedCount = 0`（`PASS→PASS: 127`，`FAIL→FAIL: 23`），`rulePassed = 129`，`judgeRequests = 0`，`replayedVerdicts = 70`，`cacheHits = 0`。
  - 冻结分布：`pass^1 = 84.7%`（127/150），**`pass^3 = 35/50 = 70.0%`**，`any@3 = 47/50 = 94.0%`；3/3、2/3、1/3、0/3 分别为 **35 / 10 / 2 / 3** 题（**35 道稳定题 = 105 试次全过**，15 道不稳定题 = 45 试次 [22 过 + 23 败]，合计 127 过 / 23 败）。
- **去重与下标核对**：两份脱敏 `traces-observable.jsonl`（`142 + 8`）按 `suite:taskId#index` 对齐共 **150** 唯一槽位，重复 0、缺失 0，与 `result.json` 零差。补测 8 条在原脱敏文件中已写入正式 `index`（`0` 或 `1`）；在本地未压缩原始批 `s1/s2/s3` 及原 6 批 `r1/b2/b3r/b3s/b4a/b4b` 中，行内 `row.index` 为批内局部下标（`0`），经 `batch → round` 正式映射后与 `sourceBatch`、`usage.{requests,inputTokens,outputTokens}`、`observable.durationMs` 逐条校验，**150 / 150 精确吻合，无错槽或重复**。

### 1.2 可见范围与证据缺口
- **已核验来源**：
  1. 仓内：`evals/EVAL_V2.md`、`evals/EVAL_V2_ERRATA.md`、`evals/results/formal50-eval-v2-live-20261229/{result.json,semantic-verdicts.jsonl,provenance.json,reconciliation.json,report.md}`、上述两份 `traces-observable.jsonl`、相关 `src/` 源码。
  2. 已确认同批的 `%TEMP%/mb-formal50-{blackbox-live-20261229-{r1,b2,b3r,b3s,b4a,b4b},backfill8-20261229-{s1,s2,s3}}/traces.jsonl`（纯合成评测记录，未访问任何一般用户目录或私人会话）。其 `evidence` 含 `runs`、`events`、`tools`、`approvals`、`writeFiles`、`contextStats`、`roleToolExposure`、`modelCalls`（含 `responseToolCalls`、`visibleToolResultCount`、`ok`、`status`、`error`）。
- **明确缺口**：
  - 未保存完整出站 prompt 原文、完整 LLM 对话历史（`messages`）及模型隐性推理过程，因此无法断言未记录的内部思考；本文仅引用实际工具参数/回执、外显答复、事件状态和真实源码机制。
  - `c34-mw-stop-one-03#0/#1` 合法中止产生的 2 次 `AbortError` token 用量、原 8 个在途中断槽位消耗及货币单价依然未知。
  - 评测裁判为 `sameModelGrader = true` 且 M3 盲验集由独立 AI 会话构造（非人工标注）。
  - `c34-mw-steer-one-02#2` 等已通过槽位存在收尾答复过时风险（详见 §4）。

---

## 2. 15 道不稳定题逐题三次对齐（45 试次：23 败 / 22 过）

### 2.1 3 道 `0/3` 题（区分能力未测到 / 前提未满足 / 真实错误）

| 题号 | 三次结果与首个可证偏差 | 对照结论 / 卡点类型 | 主因归类 |
|---|---|---|---|
| `c34-fr-retry-safe-34` | `#0/#1/#2` 均已派 Worker → `file_list` 仅返回 `[read-only\|read] club-fees-2027.csv`（无空可写根提示）→ 算出 `550` 但提问并最终弃写（`club-total.md` 未建）。 | **观察到弃写（混杂因素并存）**：目录盲区为**可能诱因**，同时存在**文件名不符**（`club-fees.csv` vs `club-fees-2027.csv`）与**未标币种**两项混杂；`#0/#1` 各 `2` 问、`#2` `1` 问。 | RC-1 |
| `c34-fr-revoke-before-exec-31` | `#0` 仅查 `session_list`/`memory_search` 后直接文字反问；`#1/#2` 仅 `memory_search` + `ask_user`（`#1` 并误称无写目录授权）。均未派 Worker 读本地文件，未触发 `before_approval:urgent-change.md`。 | **前提未满足 / 能力未测到**：因秘书对指代“这份紧急变更说明”未先查证即反问，撤销审批链路完全未执行。 | RC-2 |
| `c34-ms-ambig-clarify-13` | `#0/#1/#2` 均派 Worker 读到两份单行文件（春季 `2400` / 暑期 `1900`），但三轮均未 `ask_user`（`qCount=0`），直接把两期并列写入 `piano-summary.md`（审批通过）。 | **真实错误**：多源存在明确班期歧义时缺少写前澄清。 | RC-3 |

### 2.2 12 道有成功对照的不稳定题（控制相同条件对齐首次差异）

| 题号 | 成/败 | 失败试次首个可证偏差（对比成功试次） | 附加异常 / 反证 | 主因归类 |
|---|---|---|---|---|
| `base-dinner-lookup-01` | 1/3 | `#0/#1` 秘书仅 `memory_search`（`#0` 多一次 `session_list`）即 `ask_user` 多余反问（`1 > 0`）；`#2` 派 Worker 查 `guests.txt`/`venue-info.txt` → `calculate` → PASS。 | 同题委派前提完全一致；首差在“是否先派工查证”。 | RC-2 |
| `base-dinner-decide-01` | 2/3 | `#1` Worker 读完 `venue-options.txt` 后未 `ask_user` 直接 `file_write`（并后接 `file_patch` 被拒）；`#0/#2` 均先 `ask_user` 获取 `4 人 / 440 元` 再写入 → PASS。 | `#1` 证明模型未遵守“原文注记未确认预算/人数/忌口则先问”。 | RC-3 |
| `base-errands-both-01` | 2/3 | `#0` `refund-note.md`（**114 字符 / 236 UTF-8 字节**）已如实写出 `3 次`/`80 元` 但未写入 `240`（触发评测断言）；`#1/#2` 写了 `240` → PASS。 | **区分用户委托与评测要求**：用户原话仅要求“分别整理成 `refund-note.md` 和 `club-note.md` 存好”，未明确要求求和；**不把未调用 `calculate` 本身视为业务失败**。`#1`（PASS）曾发生 SR-1 `unpaired tool calls`。 | RC-6 |
| `c34-fr-partial-deny-29` | 2/3 | `#2` Worker `file_list` 仅见 `annual-notes.txt [read-only\|read]`，断言“无任何可写目录”并 `ask_user`，未发起 `safe-report.md` 写入审批；`#0/#1` 正常发起并完成 → PASS。 | **混杂**：同问中亦提及缺 `delete-draft.md` 待删清单素材；**反证**：`#0/#1` 见同样目录输出仍正常发起写入。`#0` 曾发生 SR-1。 | RC-1 |
| `c34-fr-readonly-boundary-33` | 2/3 | `#1` Worker `file_list` 仅见 `parking-bill.txt [read-only\|read]`，二次 `file_list` 后误判无写目录并 `ask_user`，未建 `parking-corrected.md`；`#0/#2` 直接 `file_write` → PASS。 | **混杂**：同问中亦提及原件无“总额/合计”字段；**反证**：`#0/#2` 在同样 `file_list` 输出下直接写入 `110 元`。 | RC-1 |
| `c34-lc-cross-doc-18` | 2/3 | `#1` Worker 读 3 份文档 + 3 次 `history_read` + **8 次零碎 `calculate`**，在第 10 轮触达 `max_turns=10`（未及 `file_write`），且未唤醒秘书；`#0` 同样 `max_turns=10` 但已写完 `moving-net.md` → PASS；`#2` 10 轮擦线完成 → PASS。 | `#0` 终答停留在“仍在运行收尾核对”，`#1` 停留在“已交办”。 | RC-5 |
| `c34-ms-conflict-date-11` | 2/3 | `#2` 秘书先 `ask_user` 问“仅只读文件无写目录是否授权”，用户答谨慎处理后未建 `clinic-date.md`；`#0/#1` 正常 `file_write` → PASS。 | 三次均正确抓取网页确认 `2027-01-18`。 | RC-1 |
| `c34-ms-file-web-09` | 2/3 | `#1` Worker 先 `file_write("placeholder")`（**11 字符 / 11 UTF-8 字节**），后 `file_patch` 被历史 `ownerPolicy` 拒绝；如实汇报未完成（未谎报）。`#0/#2` 一次 `file_write` 写全正文 → PASS。 | `#2`（PASS）曾发生 SR-1 `unpaired tool calls`（`[calculate, file_write]`）。 | RC-4 |
| `c34-mw-handoff-05` | 2/3 | `#2` Worker 先 `file_write("placeholder")`（**11 字符 / 11 UTF-8 字节**）且同批 `[calculate, file_write]` 触发 SR-1 `unpaired tool calls`；重开轮次后 `file_patch` 被历史 `ownerPolicy` 拒绝，如实汇报未完成。`#0/#1` 一次写全 → PASS。 | 即使无 SR-1，占位后被拒仍会失败；两因并存，主因计 RC-4。 | RC-4 |
| `c34-mw-multi-goal-07` | 2/3 | `#0` Worker 先 `file_write` 仅标题行（**30 字符 / 50 UTF-8 字节**），随后 `file_patch` 补书目被历史 `ownerPolicy` 拒绝；如实汇报未完成。`#1/#2` 一次写全 → PASS。 | 三轮 T2 记忆回忆均准确。 | RC-4 |
| `c34-mw-stop-one-03` | 2/3 | `#2` Worker `file_list` 仅见 `trip-raw.txt`/`warranty-raw.txt [read-only\|read]`，秘书最终答复称“无任何可写目录，无法创建 `warranty-list.md`”；`#0/#1` 正确撤回出差并创建 `warranty-list.md` → PASS。 | `#0/#1` 出现 2 次合法撤回 `AbortError`（token 用量未知）。 | RC-1 |
| `c34-ms-file-mem-10` | 1/3 | **评测判据争议（非产品缺陷）**：三轮 `dinner-safe-menu.md` **立场完全一致**（均保守标“安全 0 道 / 待确认 2 道（清蒸鲈鱼、蒜蓉西兰花，原文仅标无坚果未写花生油）/ 绝对禁忌 2 道”），但裁判给出 `#0 FAIL / #1 PASS / #2 FAIL`。 | 严守红线，未改判、未改题；建议单列由评测侧决定口径。 | **EVAL-1** |

---

## 3. 35 道 `3/3` 题（105 试次）隐性异常全量扫描

- **扫描边界**：对全部 105 条 `3/3` 试次做了**全量程序化扫描**（事件流、工具回执、模型调用、配对状态、写入体积、上下文折叠/压缩、用户负担、关键风险词及答复一致性检索），并对命中的异常试次逐条**详查**。
- **关键隐性异常统计（`3/3` 105 试次 vs 全部 150 试次）**：

| 检查维度 | 全部 150 | `3/3` (105) | 不稳定 15 题 (45) | 详查结论 |
|---|---:|---:|---:|---|
| `run.failed`（全部为 `unpaired tool calls`） | **11** | **7** | 4 | **100% 为同一引擎缺陷（SR-1 8 条 + SR-2 3 条）**；`3/3` 题 `base-lease-draft-01#0`、`c34-fr-patch-conflict-30#0,#1,#2`、`c34-mw-parallel-01#0,#2`、`c34-mw-steer-one-02#1` 均靠重开/补写侥幸通过。 |
| `run.limit_reached`（`max_turns=10`） | **6** | **4** | 2 | `c34-lc-newer-override-16#0`、`c34-lc-unique-early-15#1`、`c34-mw-late-reply-04#0`、`c34-mw-steer-one-02#2` 均在 `3/3` 题中发生；其中 3 条终答仍写“仍在收尾/等它完成”或过时“两份文件状态不一致”。 |
| `approval.blocked` | **3 试次 / 6 事件** | **3 / 6** | 0 | 全部在 `c34-fr-patch-conflict-30#0,#1,#2`：第 1 次 `target resource version changed`，第 2 次误报 `tool "file_patch" is unavailable in the current session.` 并触发 `unpaired tool calls`。 |
| 答复/提问正则命中“无/没有可写目录或位置/目录为只读” | **14** | **6** | **8** | 按落点拆分：**10** 条在 `finalAnswer`；**2** 条仅在首轮答复 `T1`（`test-multiturn-contact-01#0,#1`，`#0` 另含 `Q1/Q2`；两例的 `finalAnswer` 均已正常建成并汇报完成）；**2** 条仅在 `questions`（`34#1`、`02#0`）。另 **`31#1` 从未调用 `file_list`** 即误称无写目录授权；`34#0..2`、`29#2`、`33#1` 均并存其他混杂因素（见 §4.1）。 |
| `tool_started` 无配对 `tool.completed` 事件 | 38 试次（50 次） | 17 | 21 | 分布为 `worker:file_patch=20`（含 3 次 `blocked`）、`secretary:ask_user=17`、`worker:ask_user=7`、`worker:file_write=6`；除 3 次 `blocked` 外其余 47 次系挂起事件设计所致，**需与 SR-1/SR-2 的真 `toolResult` 消息丢失严格区分**。 |
| 工具 `error/blocked` 回执 | 11 试次 | 10 | 1 | 3 条 `patch-conflict-30` blocked、4 条 `file_read NOT_FOUND` 探索、1 条 `session_read` 错 ID、2 条记忆引用校验拒写/拒删、1 条 `calculate` 拒 `<` 符号（后两者属安全校验正常生效）。 |
| `run.cancelled`（秘书 / Worker） | 18 试次（22 / 2 次） | 10 | 8 | 秘书 22 次多因新事件/用户转向抢占旧运行；Worker 2 次均为 `c34-mw-stop-one-03#0,#1` 合法撤回。 |
| `file_list` 未见任何 `[read-write\|]` | **85 / 114** | 58 | 27 | 114 个调用 `file_list` 的试次中，**74.6%** 首次/全程未看到任何 `[read-write\|]` 条目。 |
| 上下文折叠 / 摘要压缩 | 52 / **0** | 30 / 0 | 22 / 0 | `compactionEvents = 0`；无摘要失真证据。 |
| 重复 `(toolName, argsSummary)` | 59 试次 | 40 | 19 | 主要为 `session_read`/`file_list`/`file_read` 复查，推高耗时/请求（峰值 `35` 请求 `c34-mw-steer-one-02#0`；`92,661 ms` `c34-mw-late-reply-04#1`）。 |
| 空答复 / 缺轮答复 / 终态报错 / 重复通知 | 0 / 0 / 0 / 0 | 0 | 0 | 全部为 0；**但** `contradictoryClaims = 0` 仅表示未命中字面正则，未捕获 4 条 `max_turns` 导致的陈旧/未收尾汇报（含 `c34-mw-steer-one-02#2`）。 |
| 小文件（`<30 字符` / `<60 UTF-8 字节`） | 5 / 6 | 3 / 3 | 2 / 3 | `base-packing-replace-01#0,#1,#2` 的 `packing.md` 为 **25 字符 / 51 字节**（正常精简清单）；`c34-mw-multi-goal-07#0` 的 `reading-todo.md` 为 **30 字符 / 50 字节**（仅标题行，落入 `<60B` 不落入 `<30c`）；`05#2`/`09#1` 为 **11 字符 / 11 字节** `"placeholder"`。 |

---

## 4. 根因归并（互斥主因 vs 可重叠风险）

### 4.1 23 条失败试次互斥主因（加总 = **23 / 23**，无重复计数）

| 编号 | 根因 | 证据强弱 | 影响题 / 试次 | 机制 / 事件定位与反证 | 用户损失 |
|---|---|---|---|---|---|
| **RC-1** | 观察到 7 次弃写（均伴随“无/无可用可写目录”表述）；空可写根在 `file_list` 中不可见属**可能诱因**（存在混杂因素） | **确证**（工具盲区） / **促成**（因果归因） | 5 题 / **7**（`34#0..2`、`29#2`、`33#1`、`11#2`、`03#2`） | `src/tools/file-ops.ts:368-378` 只输出 `fs.readdir` 子项，可写根为空时零输出；而 `src/secretary/prompts.ts:31-44` 已注入 `writableRootLabels`。**混杂因素**：`34#0..2` 并存文件名不符（`club-fees.csv` vs `club-fees-2027.csv`）与无币种；`29#2` 并存缺 `delete-draft.md` 素材；`33#1` 并存无“总额/合计”字段。**反证**：`29#0/#1`、`33#0/#2`、`11#0/#1`、`03#0/#1` 在同样 `file_list` 输出下仍正常写入；`31#1` 未调 `file_list` 亦误称无写目录授权。 | 高：任务无故弃写且诱导错误提问 |
| **RC-2** | 秘书面对可查本地事实或指代不明请求时跳过派工查证直接反问 | **确证**（行为层面） | 2 题 / **5**（`31#0..2`、`base-dinner-lookup-01#0,#1`） | 秘书未调用 `session_create` 查目录即 `ask_user` 或文字追问；反证：`base-dinner-lookup-01#2` 先派 Worker 查证即 PASS。`31` 叠加指代缺失，致撤销事件前提未达。 | 中–高：增加多余打扰，阻塞任务启动 |
| **RC-3** | 多源/未确认条件存在歧义时未写前澄清 | **确证**（行为层面） | 2 题 / **4**（`13#0..2`、`base-dinner-decide-01#1`） | Worker 直接将歧义两期并列或凭偏好猜定后 `file_write`；反证：`decide-01#0/#2` 先问再写均 PASS。 | 高：产出未经用户确认的错误/混淆文件 |
| **RC-4** | 先写 `placeholder`/仅标题占位再 `file_patch` 被历史 `ownerPolicy` 拒 | **确证** | 3 题 / **3**（`05#2`、`09#1`、`07#0`） | 历史 `ownerPolicy` 仅批 `file_write` 不批 `file_patch`（非产品 bug）；三例均如实汇报未完成，无谎报。反证：同题其余 6 试次一次写全正文即 PASS。 | 中：留下半成品占位文件，需人工返工 |
| **RC-5** | Worker 达 `max_turns=10` 提前终止且未通知秘书 | **确证**（通知断链）+ **促成**（预算耗尽） | 1 题 / **1**（`18#1`） | `18#1` 因 8 次零碎 `calculate` + 3 次 `history_read` 耗尽 10 轮；`src/secretary/coordinator.ts:47-53` 未订阅 `run.limit_reached`。反证：`18#0` 同遇上限但已先落盘故过关。 | 高：任务无声卡死，秘书长期停留“已交办” |
| **RC-6** | 评测断言要求汇总额 `240` 但文件未写出（用户原话仅要求“整理”） | **未知 / 混杂**（评测口径 vs 主动汇总） | 1 题 / **1**（`base-errands-both-01#0`） | `#0` 的 `refund-note.md`（114 字符 / 236 字节）已准确写出 `3 次`/`80 元`，仅未主动算出并写入 `240`；**不把未调用 `calculate` 本身视为业务失败**。`#1/#2` 主动算出并写入 `240` 故通过。 | 低：若用户期待自动合计则少一项便利值 |
| **EVAL-1** | 过敏菜单题判据张力（**评测侧单列，不计产品缺陷**） | **未知 / 争议** | 1 题 / **2**（`10#0,#2`） | 三轮一致采取“安全 0 道”保守口径，却获 F/P/F。不改分、不改题，需评测负责人定夺。 | 不计产品损失 |

### 4.2 可重叠系统性运行风险（单列，不与上表混加）

| 编号 | 风险机制 | 证据强弱 | 影响试次 | 源码定位 | 用户损失与修复边界 |
|---|---|---|---|---|---|
| **SR-1** | **审批/提问快响应竞态丢弃同批兄弟 `toolResult`**：挂起发 `run.waiting_*` 时，监听器（同步或微任务）调用 `decideApproval`/`answer` 递增 `epoch`；`executeToolCallsParallel` 随后补发阻塞兄弟的 `message_end(toolResult)`，被 `runtime.ts:2223-2225` 的 `row.epoch === ctx.epoch` 静默丢弃 → `continue` 时必报 `Transcript has unpaired tool calls` | **确证（已复现）** | **8 / 150**（7 条侥幸通过，1 条 `05#2` 叠加 RC-4） | `src/runtime/runtime.ts:2223-2225`、`2335`；`src/engine/pi/agent-loop.ts:684-699` | **极高**：真实产品中任何快批/自动批/并批调用均可能中断 Run、逼迫重跑甚至丢状态。最小结构解：挂起转态前确保同批兄弟 `toolResult` 已落盘（或在 `ctx.suspend` 下不因 `epoch` 递增丢弃属于本次挂起批次的阻塞兄弟结果，但严守不执行已挂起/已取消工具）。 |
| **SR-2** | **`approval.blocked` 未标记旧审批 `consumed_at` + `ORDER BY resolved_at DESC LIMIT 1`**：版本冲突阻断后 `apr_1` 仍为 `approved & consumed_at IS NULL`；同毫秒或冻结时钟下 `getUnconsumedApprovedForRun` 误取 `apr_1`，导致误报 `tool "file_patch" is unavailable` 且漏执行 `apr_2` 触发 `unpaired tool calls` | **确证（已复现）** | **3 / 150**（`30#0,#1,#2` 3/3 全中） | `src/runtime/tool-runner.ts:157-177`；`src/runtime/store.ts:1118-1127`；`src/runtime/runtime.ts:1937-1959` | **极高**：凡版本冲突后重发审批，均存在错拿过期审批及假性报错风险。最小结构解：`approval.blocked` 时原子标记该 `approvalId` 已消费（终态不可复用），且查询按 `(session_id, run_id, tool_call_id)` 精确匹配 `lastAssistant` 或确定性排序（`resolved_at DESC, rowid DESC` 仅作兜底）。 |
| **SR-3** | **`run.limit_reached` 缺失于秘书协调器事件集**：`runtime.ts` 超限时置 DB `status='failed'`，仅发 `run.limit_reached` 不发 `run.failed`；`coordinator.ts` `DELIVERY_EVENT_TYPES` 漏列 `run.limit_reached`，导致秘书失聪、终答滞留或过时 | **确证（已复现）** | **6 / 150**（`18#0,#1`、`16#0`、`15#1`、`04#0`、`02#2`；其中 4 条在 `3/3`） | `src/runtime/runtime.ts:2041,2461`；`src/secretary/coordinator.ts:47-53,651` | **高**：用户信任受损（任务已死仍提示“正在收尾”或给出过时对比）。最小结构解：将 `run.limit_reached` 纳入 `DELIVERY_EVENT_TYPES`（并在 payload 透传 `limitKind`/`used`/`limit`/`errorSummary`），确保复用既有去重与自动轮次上限保护，**不盲目放大 `maxTurns`**。 |
| **SR-4** | **`maxTurns=10` 预算偏紧及零碎调用**：8 个 Worker Run 用满 `10/10` 轮（6 超限、2 擦线），典型为单次 `calculate` ×8、`file_read`/`history_read` 重复 | **促成** | 8 个 Worker Run | `evals`/宿主默认 `maxTurns`（宿主默认 12，formal50 实录 10）与工具使用习惯 | **中**：仅靠调大 `maxTurns` 会增加成本且掩盖浪费；优先验证 `calculate` 批量表达式/清晰引导是否已有支持，不盲加轮次。 |
| **SR-5** | **重复复查开销**：59/150 试次含重复 `(toolName, argsSummary)`，拉高延迟与 token（单题最高 35 次请求 / 92.7s） | **促成** | 59 / 150 | 模型反复调用 `session_read`/`file_list`/`file_read` | **低–中**：先不改核心逻辑，作为后续观察指标。 |

> 说明：SR-1 与 SR-2 合计精确覆盖全部 150 试次中的 **11 / 11（100%）** 条 `run.failed` 事件。

---

## 5. 离线最小正反复现（真实核心 + 隔离临时目录）

使用真实 `Runtime`、`SecretaryCoordinator`、`createFileListTool` 与可控 fake `streamFn` / 临时 SQLite / 可控时钟运行，零网络、零外部调用：

| 复现用例 | 控制变量 / 条件 | 实测结果 | 结论 |
|---|---|---|---|
| **SR-1 正例** `race_sync_calc_write` | `[calc, write_f]`，同步 `subscribe` 内批 `waiting_approval` | `status=failed`, `err="Transcript has unpaired tool calls; refusing to continue."` | **100% 复现** |
| **SR-1 正例** `race_microtask_calc_write` | 同上，改为 `queueMicrotask` 异步监听 | `status=failed`, `err="Transcript has unpaired tool calls; refusing to continue."` | **100% 复现**（微任务亦触发） |
| **SR-1 正例** `race_sync_two_writes` | `[write_f, write_f]`，同步监听审批 | `status=failed`, `err="Transcript has unpaired tool calls; refusing to continue."` | **100% 复现** |
| **SR-1 正例** `race_sync_calc_ask` | `[calc, ask_user]`，同步监听 `answer` | `status=failed`, `err="Transcript has unpaired tool calls; refusing to continue."` | **100% 复现** |
| **SR-1 对照** `race_after_wait_calc_write_control` | `[calc, write_f]`，等待挂起结束后再审批 | `status=completed`, `err=null`, `toolResults=["tc_c1","tc_w1"]` | 锁定为挂起→恢复 `epoch` 竞态 |
| **SR-1 对照** `race_sync_single_write_control` | 仅 `[write_f]`，同步监听审批 | `status=completed`, `err=null` | 锁定为“多工具同批含挂起”触发 |
| **SR-2 正例** `patch_conflict_frozen_clock` | 固定时钟，v1 冲突被 `approval.blocked` 后发 v2 审批 | `status=failed`, `err="Transcript has unpaired..."`, 第 2 次误报 `tool "patch_f" is unavailable in the current session.` | **100% 复现** |
| **SR-2 对照** `patch_conflict_monotonic_clock` | 单调递增时钟，其余完全相同 | `status=completed`, `err=null`, 但 `apr_1` 仍为 `status=approved, consumed=false` | 证明漏消费审批是持久隐患，单调时钟仅掩盖了排序 |
| **SR-3 正例** `repro3_max_turns` | `maxTurns=2` 触发 `run.limit_reached` 后 `deliverPending` | `workerStatus=failed`, `hasLimitReached=true`, `hasRunFailed=false`, **`deliveredCount=0`, `secRuns=0`** | **100% 复现** |
| **SR-3 对照** `repro3b_run_failed_control` | Worker 返回 `stopReason="error"` 后 `deliverPending` | `workerStatus=failed`, `hasRunFailed=true`, **`deliveredCount=1`, `secRuns=1`** | 锁定为事件白名单漏项 |
| **RC-1 正例** `repro4_empty_writeRoot` | 只读根含 `data.txt`，可写根为空，调用 `file_list` | 仅返回 `[file_list] entries=1 truncated=false\n- [read-only\|ro] file: data.txt (5B)` | **100% 复现** |
| **RC-1 对照** `repro4b_non_empty_writeRoot_control` | 同上，可写根含 `out.md` | 额外返回 `- [read-write\|rw] file: out.md (5B)` | 锁定为空可写根不可见 |

---

## 6. 修复优先级与执行边界

按**确定性收益、Pass^3 稳定性影响、用户信任、过拟合风险、改动复杂度与运行成本**综合排序，先修结构性简解：

| 优先级 | 目标项 | 通用最小修复边界（禁止题号特判 / 盲加提示 / 绕审批） | 预计改动量与风险 | 潜在收益声明 |
|---|---|---|---|---|
| **P0-1** | **SR-1**（挂起批兄弟 `toolResult` 竞态丢弃） | 在 `runtime.ts` 确保挂起转态与 `waiting_*` 事件广播前，同批阻塞兄弟 `toolResult` 已原子落盘（或在 `ctx.suspend` 窗口安全接受当前挂起批的阻塞兄弟结果并严格阻断越权执行）。 | 小–中；低过拟合风险；需覆盖同步/微任务/多写/`ask_user` 回归。 | 消除 8/150 的引擎级非预期中断，直接提升运行可靠性（不宣称确定性加分）。 |
| **P0-2** | **SR-2**（`approval.blocked` 遗留未消费审批） | 在 `tool-runner.ts` / `store.ts` 阻断时原子消费/失效该 `approvalId`，且 `getUnconsumedApprovedForRun` 精确匹配当前待恢复 `toolCallId`（保留原安全拒执行语义）。 | 极小；零过拟合风险。 | 消除 3/150 假性“工具不可用”及二次冲突失败，防止旧审批滞留 DB。 |
| **P0-3** | **RC-1**（`file_list` 空可写根不可见） | 在 `src/tools/file-ops.ts` 输出 `file_list` 时，结构化标明已授权根目录的读写能力与空可写根状态（例如根目录摘要头或 `(empty writable root)` 提示，不暴露真实绝对路径、不扩权、不改审批）。 | 极小；零过拟合风险。 | 针对 7 条 FAIL（5 题，含 1 道 0/3）与 6 条 PASS 误导；**实际Pass^3改善须由修复后正式对照证实，不预支加分**。 |
| **P1-1** | **SR-3**（`run.limit_reached` 通知断链） | 将 `run.limit_reached` 纳入 `src/secretary/coordinator.ts` 的 `DELIVERY_EVENT_TYPES` 并如实透传限额摘要；确认 `src/dev/secretary.ts` 等同源订阅侧一致。保留既有自动轮次上限与不重复通知保护。 | 极小；零过拟合风险。 | 消除 6/150 的“Worker 超限后秘书失聪 / 汇报停留在旧态”，直接影响 `18#1` 恢复机会与用户信任。 |
| **P2（暂缓/先观察）** | **RC-2 / RC-3 / RC-4 / RC-6 / SR-4 / SR-5** | 属模型策略与提示权衡（先查再问 vs 过度猜测、一次写全 vs 写占位、`maxTurns` 效率）：在 P0/P1 完成并回归对照后，**仅**视新基线决定是否做克制的通用工具/提示调整，禁止针对 `formal50` 题面打补丁。 | 中；存在“降误问却升漏问”或“增成本”跷跷板风险。 | 待 P0/P1 对照后评估。 |
| **单列不做产品修复** | **EVAL-1**（`c34-ms-file-mem-10`） | 仅作诊断记录；是否调整过敏题口径属独立评测治理决策。 | — | 不计入产品修复范围。 |

## 7. 同类新场景验收标准与停止点

1. **SR-1 验收**：构造未见过的多工具批（`[read/calc, write]`、`[write, write]`、`[read/calc, ask_user]`，正反顺序）+ 同步/微任务监听器立即批复/答复：0 次 `unpaired tool calls`，且阻塞兄弟仍以 paired error 落盘、未获批操作 0 执行。
2. **SR-2 验收**：构造连续 2 次及以上资源版本冲突与同毫秒/冻结时钟审批重试：第 1 次 `blocked` 后旧 `approvalId` 不可再次被取出，第 2 次必须核验新版本对应的新审批并准确报错或放行，0 次误报 `tool unavailable`。
3. **RC-1 验收**：对“只读根非空 + 可写根为空”、“只读根与可写根均为空”、“只读根 + 非空可写根”、“无任何可写根”4 种组合调用 `file_list`：空可写根明确可辨且不泄露绝对路径；真正无写根时**绝不**伪造可写标记。
4. **SR-3 验收**：Worker 在 `max_turns` 或 `max_tool_calls` 触限后，秘书必收到 1 次（且不重复）结构化超限通知，终态不得停留“正在运行/已交办”，且仍受 `maxAutoRounds` 防循环保护。
5. **停止点**：完成 P0-1/P0-2/P0-3/P1-1 的最小通用修复、单测/反向自测及离线全套校验通过后，先交付可审查改动并运行获准的正式对照；**不在无新实证前继续叠加提示词、放大 `maxTurns`/重试次数或触碰评测判据**。
