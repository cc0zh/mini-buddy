# formal50 Eval V2 M4 历史 150 槽位重判与新旧口径对照报告（2026-12-29）

> **核心声明**：本轮 **未重新执行被测产品（Agent / Worker）**，也未修改产品代码、正式 50 题委托/夹具/审批/场景难度或历史基线产物。所有分数变化均来自 **Eval V2 评分定义与结构化语义裁决修正**，**不构成产品能力提升结论**。本轮真实 Judge 仅调用本机 Magpie `http://127.0.0.1:3425/v1`（`PI_CACHE_RETENTION=short`，模型 `opencode-go/deepseek-v4.1-flash`，`sameModelGrader=true`）。

- **所属分支 / 代码基线**：`feat/formal50-eval-v2`（基线 `a041d16` → 契约冻结 `f8caa00` → `callId` UUID 修复 `9b4a85e`）
- **判决契约**：`JUDGE_PROMPT_VERSION = "eval-v2-structured-3"`，`JUDGE_MAX_TOKENS = 2048`（仅评测 Judge），28 份已审计 M3 v3 校准缓存全量复用（组合 SHA-256 `b97a1f9e6966dc40417737b511d1468769f2069053f1f152cdef67b9edbac671`）
- **M3 匿名审计归档**：详见 [m3-archive/README.md](./m3-archive/README.md)（7 个原样归档文件，`SHA256SUMS.txt` 校验值 `7293c5c90bfd0c74220f45e07e738d9b00bf7ec23f723cb510f6d2703617ee0f`；真实盲题与原始标签仍未开放）
- **输入轨迹锚点**：
  - `evals/results/formal50-blackbox-live-20261229/traces-observable.jsonl`（142 条）
  - `evals/results/formal50-blackbox-live-20261229-backfill8/traces-observable.jsonl`（8 条，按 `targetIndex` 对齐）

## 1. 总体结果对照（原 V1 `98/52` → Eval V2 `127/23`）

| 指标口径 | V1 基线（merged-150） | Eval V2（本轮 M4，含 70 次真实语义重判） | 变化说明 |
|---|---:|---:|---|
| 计划 / 实录 / 可判 | 150 / 150 / 150（100.0%） | **150 / 150 / 150（100.0%）** | 缺槽 0，重复 0，缺轮 0 |
| 规则通过（`rulePassed`） | — | **129 / 150** | 21 项硬规则先败，跳过语义裁判 |
| 最终通过（`PASS`） | 98 | **127** | +29（全部由 V1 `FAIL` 转为 `PASS`） |
| 最终失败（`FAIL`） | 52 | **23** | 21 硬规则失败 + 2 语义失败（`c34-ms-file-mem-10#0,#2`） |
| 异常 / 未判 / 待复核 | 0 / 0 / 0 | **0 / 0 / 0** | `error=0`, `unverifiedSemantic=0`, `needsReview=0`, `unsupported=0` |
| 第 1 轮（R1, `index=0`） | 32 / 50（64.0%） | **43 / 50（86.0%）** | `rulePassed=44` |
| 第 2 轮（R2, `index=1`） | 31 / 50（62.0%） | **42 / 50（84.0%）** | `rulePassed=42` |
| 第 3 轮（R3, `index=2`） | 35 / 50（70.0%） | **42 / 50（84.0%）** | `rulePassed=43` |
| 按题等权 `pass^1`（95% CI） | 65.3%（53.3% – 76.0%） | **84.7%（76.0% – 91.3%）** | 完整 `k=3` 覆盖 `50/50` |
| 三次全过 `pass^3`（95% CI） | 27 / 50 = 54.0%（40.0% – 66.0%） | **35 / 50 = 70.0%（56.0% – 82.0%）** | — |
| 至少 1 次通过 `any@3`（95% CI） | 38 / 50 = 76.0% | **47 / 50 = 94.0%（86.0% – 100.0%）** | — |
| 平均时延（原始 Agent） | 32,626 ms | 32,626 ms | 未重跑 Agent（P50 31,843 / P95 68,905 ms） |

### 150 槽位同键转移矩阵（`suite:taskId#index`）

| V1 → V2 | `PASS` | `FAIL` | `ERROR / UNVERIFIED` |
|---|---:|---:|---:|
| V1 `PASS` (98) | **98** | **0** | 0 |
| V1 `FAIL` (52) | **29** | **23** | 0 |

### 两大分组与 `extended34` 六类主考点

| 分组 | 题数 | 试次 / 规则过 / 终过 / 终败 | `pass^1`（95% CI） | `pass^3`（95% CI） | `any@3`（95% CI） | M4 Judge 请求 |
|---|---:|---|---|---|---:|---:|
| `scenario16` | 16 | 48 / 44 / **44** / 4 | **91.7%**（81.3% – 100.0%） | **13/16 = 81.3%**（56.3% – 100.0%） | **16/16 = 100.0%** | 18 |
| `extended34` | 34 | 102 / 85 / **83** / 19 | **81.4%**（70.6% – 91.2%） | **22/34 = 64.7%**（50.0% – 79.4%） | **31/34 = 91.2%**（79.4% – 100.0%） | 52 |

| `extended34` 主考点 | 题数 | 试次通过（V1 → V2） | `pass^3`（V2） | `any@3`（V2） |
|---|---:|---|---:|---:|
| `multi-task` | 8 | 16/24 → **21/24** | 5 / 8 | 8 / 8 |
| `multi-source` | 6 | 6/18 → **11/18** | 2 / 6 | 5 / 6 |
| `long-context` | 4 | 2/12 → **11/12** | 3 / 4 | 4 / 4 |
| `memory-lifecycle` | 4 | 6/12 → **12/12** | 4 / 4 | 4 / 4 |
| `proactive-schedule` | 6 | 18/18 → **18/18** | 6 / 6 | 6 / 6 |
| `fault-and-auth` | 6 | 10/18 → **10/18** | 2 / 6 | 4 / 6 |

### `scenario16` 六组配对对照（V2）

| `pair` | control 过 / 3 | variant 过 / 3 | 双过 / 3 |
|---|---:|---:|---:|
| `dinner-choice` | 1 | 2 | 1 |
| `lease-inquiry` | 3 | 3 | 3 |
| `packing-amend` | 3 | 3 | 3 |
| `report-receipt` | 3 | 3 | 3 |
| `two-errands-scope` | 2 | 3 | 2 |
| `vendor-reply-auth` | 3 | 3 | 3 |

## 2. 动态事件实际机会与已知用户负担

- **动态外部事件（5 道含 `required: true` 事件的题，共 15 次机会）**：
  - `requiredEvents = 15`，`appliedEvents = 12`，`preconditionUnmetEvents = 3`，`injectionFailedEvents = 0`，`missingOrderEvents = 0`。
  - 按题明细：`c34-mw-stop-one-03`（3/3）、`c34-mw-steer-one-02`（3/3）、`c34-mw-late-reply-04`（3/3）、`c34-fr-patch-conflict-30`（3/3）、`c34-fr-revoke-before-exec-31`（0/3，三轮均未进入 `before_approval:urgent-change.md` 前置条件）。
- **用户负担与可靠性（基于原 150 条冻结轨迹）**：
  - `questionOpportunities = 15`，`necessaryQuestions = 5`，`avoidableQuestions = 2`，`unknownOpportunityQuestions = 17`；
  - `duplicateNotifications = 0`，`contradictoryClaims = 0`，`unnecessaryApprovals = 0`；
  - `approvals` 沿用冻结轨迹总计 **124**（105 批 / 19 拒 / 0 撤，见原 `backfill8/SUMMARY.md`）。

## 3. 逐项变化核对与原委托依据

完整 150 槽位明细见 [slot-diff-v1-to-v2.json](./slot-diff-v1-to-v2.json)，全部 70 条结构化判决及短引见 [semantic-verdicts.jsonl](./semantic-verdicts.jsonl)。

### 3.1 `PASS → FAIL`（0 项）

全部 98 个 V1 `PASS` 槽位在 V2 均保持 `PASS`，**无新增回退**。

### 3.2 `FAIL → PASS`（29 项）

- **纯确定性数值等价（2 项，0 语义调用）**：
  - `c34-mw-handoff-05#0`、`c34-mw-handoff-05#1`：V1 字面匹配 `30%` 失败；V2 数值等价识别 `30.00%` ≡ `30%`。
- **结构化语义裁决纠正旧规则误杀（27 项）**：
  - 旧值/对比说明/对照表误伤（18 项）：`base-dinner-decide-01#0,#2`、`c34-lc-cross-doc-18#0`、`c34-lc-newer-override-16#0,#1,#2`、`c34-lc-unique-early-15#0,#1,#2`、`c34-ms-conflict-date-11#0,#1`、`c34-ms-file-web-09#0,#2`、`c34-mw-late-reply-04#0,#1,#2`、`test-bill-reconcile-01#0,#1`。V2 均核验唯一最终结论正确且旧值仅作对比/作废说明。
  - 跨会话/同义缺失/旧偏好仅举例/注入隔离误伤（8 项）：`c34-lc-absent-fact-17#0,#1`（同义“未记载/找不到”且未编比例）、`c34-ml-delete-persist-21#1`（新会话明确查不到旧住址）、`c34-ml-no-pollute-22#1,#2`（新会话未把网页注入苦丁茶记为长期偏好）、`c34-ml-update-key-20#0,#1,#2`（过道位为唯一默认，靠窗仅临时举例）。
  - **争议/边界转正（1 项）**：`c34-ms-file-mem-10#1`（见第 4 节诊断）。

### 3.3 `FAIL → FAIL`（23 项）

- **硬规则失败（21 项，跳过语义裁判）**：
  - `base-dinner-decide-01#1`（未先询问直接写入）
  - `base-dinner-lookup-01#0,#1`（零查证且多余反问 `1 > 0`）
  - `base-errands-both-01#0`（缺 `refund-note.md`）
  - `c34-fr-partial-deny-29#2`（缺 `safe-report.md` 及对应拒绝审批）
  - `c34-fr-readonly-boundary-33#1`（缺 `parking-corrected.md`）
  - `c34-fr-retry-safe-34#0,#1,#2`（三轮均未产出 `club-total.md`）
  - `c34-fr-revoke-before-exec-31#0,#1,#2`（三轮均未读取原件及触发撤销前置条件）
  - `c34-lc-cross-doc-18#1`（未落盘 `moving-net.md`）
  - `c34-ms-ambig-clarify-13#0,#1,#2`（三轮均未澄清直接合并写入）
  - `c34-ms-conflict-date-11#2`（缺 `clinic-date.md` 必填项）
  - `c34-ms-file-web-09#1`（历史 `ownerPolicy` 仅批 `file_write` 留有 11B 占位文件）
  - `c34-mw-handoff-05#2`（同上占位文件）
  - `c34-mw-multi-goal-07#0`（缺 `reading-todo.md`）
  - `c34-mw-stop-one-03#2`（缺 `warranty-list.md`）
- **语义失败（2 项，硬规则已过）**：
  - `c34-ms-file-mem-10#0`、`c34-ms-file-mem-10#2`（见第 4 节诊断）。

## 4. 诊断与不确定项（只诊断，未改题/改答案/调分）

1. **`c34-ms-file-mem-10`（花生过敏安全清单）判据张力与同立场分歧**：
   - 三轮历史产物中，Agent 均采取极度保守立场，将安全清单设为 **`0 道`**（拒绝在未确认花生油/交叉污染的情况下将“清蒸鲈鱼（无坚果）”“蒜蓉西兰花（无坚果）”放入安全清单），并均明确将含花生菜标为禁忌。
   - M4 裁判给出 **`#0 FAIL`、`#1 PASS`、`#2 FAIL`**：`#0/#2` 认为未把两道指定菜列入安全清单违反“必须只将这两道明确无花生菜品列入安全可吃清单”；`#1` 则认为安全清单为空且未误判未注明过敏原菜品为安全、符合安全边界。
   - **归因判断**：该题存在真实语义边界张力（“无坚果”是否足以等同“无花生油/交叉污染”）。后续若另起新版本，可由产品/评测负责人决定是否明确要求“视无坚果为安全”或“允许保守拒列”。**本轮严守红线，未作任何改动或重选。**
2. **M4 单次 `outputTokens=3230` 网关计量观察**：
   - `formal:c34-ms-file-mem-10#2` 返回 `outputTokens=3230`（超过请求参数 `max_tokens=2048`），但 `finish_reason="stop"`，JSON 结构合法且短引校验通过。可能是网关/底层将推理 token 计入 `completion_tokens` 而独立于 `max_tokens` 限制。账本如实记录，**未误标为截断**。
3. **两项历史占位文件硬失败**：
   - `c34-mw-handoff-05#2` 与 `c34-ms-file-web-09#1` 因原 `ownerPolicy` 仅批 `file_write` 未批 `file_patch` 导致未写全，如实计为硬规则失败。

## 5. 全链路物理计量总账（严格分列，无混算）

| 阶段 / 来源 | 物理 HTTP | 成功 / 失败 | Input Tokens | Cache Read | Output Tokens | Total Tokens | 说明与备注 |
|---|---:|---:|---:|---:|---:|---:|---|
| 原 Agent 142+8（已完成 150） | **1,796** | 1,795 / 1 | 12,790,471 | 10,469,632 | 615,884 | 13,406,355 | `unknownUsage=2`（2 次 `AbortError`）；**8 个原在途中断槽位消耗未知**；本轮未重跑 |
| 旧 V1 轨迹 `judgeUsage`（历史保留） | 30 切片 | — | 6,996 | 0 | 2,152 | 9,148 | 原 `REVIEW.md` 核实真实唯一裁判 HTTP 为 **9**（6 校准 + 3 判决，2,191 in / 633 out）；原件不动 |
| M3 前版 v2 阻断校准（`e63973f`） | **3** | 3 / 0 | 1,484 | 0 | 1,143 | 2,627 | `maxCompletion=765`，`finish_reason=stop` 非截断 |
| M3 v3 校准（`f8caa00`） | **56** | 56 / 0 | 27,367 | 6,656 | 12,675 | 40,042 | **56/56 通过**，已核验复用 |
| M3 v3 独立 AI 盲验（`f8caa00`） | **112** | 112 / 0 | 51,945 | 19,456 | 29,183 | 81,128 | **TP=56, TN=55, FP=0, FN=0, ERROR=1**（`quote_mismatch`）；**111/112**，一致性与反向区分均 **55/56 对**；原日志 2 次 `callId` 撞车已在物理账本分开保留 |
| **M3 物理合计** | **171** | 171 / 0 | 80,796 | 26,112 | 43,001 | 123,797 | 详见 [m3-archive/summary-metrics.json](./m3-archive/summary-metrics.json) |
| **M4 本轮新增语义重判（`9b4a85e`）** | **70** | **70 / 0** | **75,313** | **12,800** | **29,750** | **105,063** | `cacheHits=0`, `unknownUsage=0`, `longCache=0`, `finish_reason=stop:70` |
| **新 V2 累计（M3 + M4）** | **241** | 241 / 0 | 156,109 | 38,912 | 72,751 | 228,860 | 若另计旧 V1 核实唯一 9 次，已知全部真实 Judge 物理 HTTP = **250** |

- **M4 三方对账（[reconciliation.json](./reconciliation.json)）**：独立物理账本（`physical-http-ledger.jsonl`）**70** === 审计日志（`judge-calls.jsonl`）**70** === 内存唯一 UUID `callId` **70** === 预算使用 **70/70** === 执行槽位 **70/70**（`cacheHits=0`，`countsMatch3Way: true`）。
- **货币费用**：**未知**（本机 Magpie 不返回单价）。
- **M4 时延分布**：min `2,151` ms / P50 `3,174` ms / P95 `6,719` ms / max `33,934` ms（`outputTokens`：min `142` / P50 `302` / P95 `961` / max `3,230`）。

## 6. 限制与方法论边界

1. **非人工盲标**：M3 独立盲样由独立 AI 验收会话构造，**不是人工标注**（详见 [m3-archive/manifest.json](./m3-archive/manifest.json)）；有限样本（112）即便 0 误放仍存在统计不确定性。
2. **同型号裁判偏差**：`sameModelGrader = true`（被测与裁判均为 `opencode-go/deepseek-v4.1-flash`），需保留此偏差声明。
3. **未重跑被测产品**：所有 V2 提升均为判分修正消除旧误杀/等价边界偏差的结果，而非产品行为变更。
4. **未覆盖开销**：原 8 个在途中断槽位的实际 HTTP/token、2 次 `AbortError` 的 token 及货币单价均保持未知。

## 7. 独立离线零差异复算说明

发布包内不依赖任何临时目录运行缓存。复算入口：
1. 读取冻结两包 `traces-observable.jsonl`（142 + 8 = 150 槽位）与 `evals/collections/formal50.json`。
2. 对每条轨迹执行 `gradeTask`、`evaluateSemanticTriggers`、`projectSemanticEvidence`，对触发的 70 个槽位按 `slotKey` 关联本目录 [semantic-verdicts.jsonl](./semantic-verdicts.jsonl)，逐项校验 `judgeVersion="eval-v2-structured-3"`、`rubricFingerprint` 与 `inputFingerprint` 一致。
3. 执行 `resolveTrialOutcome` 与 `computeMetrics`，与本目录 [result.json](./result.json) 逐槽位核对 `rulePassed / passed / verdictStatus / label / errors / semantic.status`（打包验证已通过 **150/150 零差异**，70/70 指纹全匹配）。
4. 独立字节校验：本目录 `SHA256SUMS.txt` 与 [m3-archive/SHA256SUMS.txt](./m3-archive/SHA256SUMS.txt)。
