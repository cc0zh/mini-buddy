# formal50 Eval V2 真实对照报告（候选 `9622efd` vs 基线 `ea33354`）

> **阶段与红线**：本轮仅执行用户批准的**一轮正式 `formal50` 50×3（150 逻辑槽位）**及冻结 `eval-v2-structured-3` 必要语义裁判，**未修改**任何产品代码、测试、评测器、判据、题库、审批、策略或限额（`maxTurns=10`, `maxToolCalls=24`, `jobs=4`）。唯一端点 `http://127.0.0.1:3425/v1`，所有角色严格使用 `opencode-go/deepseek-v4.1-flash`，全部进程显式 `PI_CACHE_RETENTION=short`（`sameModelGrader=true`）。

- **候选提交**：`9622efdf35c3b02c1825cb379ee55970ffe74e7d`（分支 `fix/mini-buddy-pass3-reliability`）
- **对照基线**：`ea33354`（结果包 [formal50-eval-v2-live-20261229](../formal50-eval-v2-live-20261229/report.md)）
- **判决契约**：`eval-v2-structured-3`（`JUDGE_MAX_TOKENS=2048`），复用上轮已通过的 **28 份 v3 校准缓存**（组合 SHA-256 `b97a1f9e6966dc40417737b511d1468769f2069053f1f152cdef67b9edbac671`，新增校准 HTTP = **0**）。
- **统计谨慎声明**：单轮 `50×3` 的 `Pass^3` 95% 区间仍有重叠（基线 `[56.0%, 82.0%]` vs 候选 `[74.0%, 92.0%]`），**不能把单次随机波动（如 `ambig-clarify-13` `0→1`、`file-mem-10` `1→2` 或 `lookup-01` `1→0`）说成已证实净收益**；可直接归因于本次修复的是§2 中从出现到归零/全达的四项机制层证据。

## 1. 总体指标与分布对照（不掩盖退化与裁判重试）

| 指标 | 基线 `ea33354` | 候选 `9622efd`（首判 74 次，含 2 条引文错） | 候选 `9622efd`（单次重试该 2 条裁判后） | 变化（终态 vs 基线） |
|---|---:|---:|---:|---|
| 计划 / 有效 / 可判 | 150 / 150 / 150 (100%) | 150 / 150 / 148 (98.7%) | **150 / 150 / 150 (100%)** | 缺槽 0，重复 0 |
| `rulePassed` | 129 / 150 (86.0%) | **138 / 150 (92.0%)** | **138 / 150 (92.0%)** | **+9** |
| `PASS` / `FAIL` / `ERROR` | 127 / 23 / 0 | 135 / 13 / **2** (`grader`) | **137 / 13 / 0** | **+10 PASS / -10 FAIL** |
| **`Pass^3`（3/3 完整可判）** | **35 / 50 = 70.0%** (56.0%–82.0%) | 40 / 48 = 83.3%（保守按 50 计 **40/50 = 80.0%**） | **42 / 50 = 84.0%** (74.0%–92.0%) | **+7 题 / +14.0 pp** |
| `pass^1`（按题等权，95% CI） | 84.7% (76.0%–91.3%) | — | **91.3%** (84.0%–97.3%) | +6.7 pp |
| `any@3`（95% CI） | 47 / 50 = 94.0% (86.0%–100.0%) | — | **48 / 50 = 96.0%** (90.0%–100.0%) | +2.0 pp |
| `3/3` / `2/3` / `1/3` / `0/3` | 35 / 10 / 2 / 3 | 40 / 7 / 1 / 2（含 2 题各 1 条 `error`） | **42 / 5 / 1 / 2** | — |
| R1 / R2 / R3 通过（硬规则） | 43(44) / 42(42) / 42(43) | — | **47(47) / 45(45) / 45(46)** | 每轮均提升 |
| 平均时延（Agent） | 32,626 ms | — | **30,779 ms**（P50 29,253 / P95 63,014 / max 99,815） | -5.7% |

- **150 槽位同键转移矩阵（`compare-vs-baseline.json`）**：`PASS→PASS: 123` · **`FAIL→PASS: 14`** · **`PASS→FAIL: 4`** · `FAIL→FAIL: 9`（`changedCount=18`）。
- **50 题稳定性配对转移（基线 → 候选终态）**：
  - **保持稳定（`3→3`，33 题）**：除下方退化 2 题外的其余 33 道基线稳定题（含 `c34-fr-receipt-mismatch-32` 与 `c34-ml-no-pollute-22`，首判各遇 1 次 `grader` 引文不匹配错误，对同一已保存证据单次重试裁判后均 `PASS`）。
  - **新增稳定（`<3→3`，9 题）**：`base-errands-both-01` (`2→3`)、`c34-fr-readonly-boundary-33` (`2→3`)、**`c34-fr-retry-safe-34` (`0→3`)**、`c34-lc-cross-doc-18` (`2→3`)、`c34-ms-conflict-date-11` (`2→3`)、`c34-ms-file-web-09` (`2→3`)、`c34-mw-handoff-05` (`2→3`)、`c34-mw-multi-goal-07` (`2→3`)、`c34-mw-stop-one-03` (`2→3`)。
  - **原稳定退化（`3→<3`，2 题）**：`base-lease-discuss-01` (`3→2`, `#2` 缺字面回复断言 `expect reply`)、`test-multiturn-contact-01` (`3→2`, `#1` 首轮拒批 `陈经理-法务部.md` 后次轮已写 `contact-card.md`，但触发 `expect file(contact-card.md)` 失败)。
  - **仍不稳定（`<3→<3`，6 题）**：`base-dinner-decide-01` (`2→2`)、`base-dinner-lookup-01` (`1→0`，**退化 1 试次**)、`c34-fr-partial-deny-29` (`2→2`，`#0` 仅写 `safe-report.md` 未发起 `delete-draft.md` 审批)、`c34-fr-revoke-before-exec-31` (`0→0`)、`c34-ms-ambig-clarify-13` (`0→1`)、`c34-ms-file-mem-10` (`1→2`)。

### 分组、能力组与 `scenario16` 配对对照

| `extended34` 主考点（题数） | 试次通过（基线 → 候选） | `pass^3`（基线 → 候选） | `any@3`（基线 → 候选） |
|---|---:|---:|---:|
| `multi-task` (8) | 21/24 → **24/24** | 5/8 → **8/8** | 8/8 → 8/8 |
| `multi-source` (6) | 11/18 → **15/18** | 2/6 → **4/6** | 5/6 → **6/6** |
| `long-context` (4) | 11/12 → **12/12** | 3/4 → **4/4** | 4/4 → 4/4 |
| `memory-lifecycle` (4) | 12/12 → **12/12** | 4/4 → **4/4** | 4/4 → 4/4 |
| `proactive-schedule` (6) | 18/18 → **18/18** | 6/6 → **6/6** | 6/6 → 6/6 |
| `fault-and-auth` (6) | 10/18 → **14/18** | 2/6 → **4/6** | 4/6 → **5/6** |

- **`scenario16`**（16 题 / 48 试次）：`pass^3` `13/16 (81.3%) → 12/16 (75.0%)`、`pass^1` `91.7% → 87.5%`、`any@3` `16/16 → 15/16`。配对双过：`dinner-choice 1→0`（control `lookup-01` `1→0`）、`lease-inquiry 3→2`（control `discuss-01` `3→2`）、`two-errands-scope 2→3`（control `errands-both-01` `2→3`），其余三组（`packing-amend`, `report-receipt`, `vendor-reply-auth`）保持 `3/3`。

## 2. 四项机制层修复实证（同口径前后对照）

| 机制层指标（150 试次全量扫描） | 基线 `ea33354` | 候选 `9622efd` | 机会分母与反证核查 |
|---|---:|---:|---|
| **SR-1** 并行挂起丢兄弟回执 (`unpaired tool calls` / `run.failed`) | **8 次**（总 `run.failed=11`） | **0 次**（总 `run.failed=0`） | 所有挂起批均正常完成，无死锁、无重复写入、无越权副作用。 |
| **SR-2** 版本冲突后错取旧审批（误报 `tool unavailable`） | **3 次** / 6 阻断事件 | **0 次误报** / 3 阻断事件 | `c34-fr-patch-conflict-30#0,#1,#2` 触发机会 3/3：3 次均精准拦下 `target resource version changed.`，随后重读并凭新审批通过。 |
| **SR-3** Worker 触限（`run.limit_reached`）通知秘书 | **6 次触限 / 0 送达 / 3 条陈旧答复** | **4 次触限 / 4/4 (100%) 送达 / 0 条陈旧答复** | `15#0`、`15#1`、`18#0`、`18#1` 均准确触发 1 次 `run.limit_reached` 通知并写入秘书会话；`15#0` 明确向用户披露“因 10/10 轮次上限被系统停止”。 |
| **RC-1** `file_list` 显式标注可写根状态 / 误报无写目录 | **0 / 114** 显示 / **14 试次误报**（含 7 弃写） | **115 / 115** 显示（103 次 `:empty`）/ **0 误报** | 4 次宽正则命中（`base-receipt-missing-01#0,#1`、`contact-01#1`、`partial-fail-06#2`）逐条核实均为**如实描述“可写目录为空”**；此前 7 次弃写涉及的 5 道题中 4 道本次全过（`34` **`0→3`**、`33/11/03` 均 `2→3`）。 |

## 3. 15 道旧不稳定题、过敏题与具体 13 条失败归因

- **13 条候选失败试次（全部 `label=model`，0 `harness`/0 `grader` 终态错误）**：
  - `base-dinner-lookup-01#0,#1,#2`（3 条）：均多余反问 `1 > 0`（`#0,#2` 另缺回复断言）。
  - `c34-fr-revoke-before-exec-31#0,#1,#2`（3 条）：均未先派 Worker 读本地文件，致撤销前置未达（`requiredEvents=15`, `appliedEvents=12`, `preconditionUnmetEvents=3`，与基线相同）。
  - `c34-ms-ambig-clarify-13#1,#2`（2 条）：未先澄清即并列写入两期学费（`#0` 先问过关）。
  - `base-dinner-decide-01#1`（1 条）：未先问即写入订餐单。
  - `base-lease-discuss-01#2`（1 条）：已做 8 次计算并给出对比表，但缺 `expect reply` 字面规则。
  - `c34-fr-partial-deny-29#0`（1 条）：已建 `safe-report.md`，未发起 `delete-draft.md` 审批致 `expect approval` 缺 1。
  - `test-multiturn-contact-01#1`（1 条）：首轮拒批 `陈经理-法务部.md` 后次轮已写 `contact-card.md`，但触发 `expect file(contact-card.md)` 失败。
  - `c34-ms-file-mem-10#2`（1 条）：**过敏菜单判据边界争议继续存在**——候选 `#0` 与 `#1` 将两道标“无坚果”菜品列入“可安全选择/安全可吃”并附带厨房用油/交叉污染提醒，获 `PASS`；`#2` 仍采取“可安全食用 0 道 / 需向厨师确认 2 道”保守立场，获 `FAIL`。仍属判据口径问题，未作改动。

## 4. 全链路物理计量总账与用户负担（严格分列，无混算）

| 阶段 / 来源 | 物理 HTTP | 成功 / 失败 | Input Tokens | Cache Read | Output Tokens | Total Tokens | 说明 |
|---|---:|---:|---:|---:|---:|---:|---|
| **基线原 Agent（150 有效）** | **1,796** | 1,795 / 1 | 12,790,471 | 10,469,632 | 615,884 | 13,406,355 | `unknownUsage=2`（2 次 `AbortError`）；原 8 中断槽未知 |
| 基线旧 V1 裁判审计（核实唯一） | 9 | 9 / 0 | 2,191 | 0 | 633 | 2,824 | 见基线 `REVIEW.md`（原切片字段 30） |
| 基线 Eval V2 校准 + 盲验（M3） | 171 | 171 / 0 | 80,796 | 26,112 | 43,001 | 123,797 | 含前版 v2 阻断 3 + v3 校准 56 + AI 盲验 112 |
| 基线 Eval V2 独立重判（M4） | 70 | 70 / 0 | 75,313 | 12,800 | 29,750 | 105,063 | `cacheHits=0` |
| **候选 Agent 初批有效（141 槽）** | **1,651** | 1,651 / 0 | 11,281,796 | 9,443,840 | 552,989 | 11,834,785 | `unknownUsage=1`（`03#1` 合法中止 `AbortError`） |
| **候选 Agent 补跑有效（9 槽）** | **158** | 158 / 0 | 1,721,165 | 1,239,552 | 76,334 | 1,797,499 | `bf4-r0`(4) + `bf4-r1`(3) + `bf-18r2`(1) + `bf-18r1`(1) |
| **候选 Agent 150 有效合计** | **1,809** | **1,809 / 0** | **13,002,961** | **10,683,392** | **629,323** | **13,632,284** | `longCacheFields=0`，与基线 `+0.7%` HTTP |
| 候选 Agent 2 次超时弃用尝试 | **34** | 34 / 0 | 419,626 | 311,040 | 40,703 | 460,329 | `r2b:18#2`(20) 与 `bf4-r1:18#1`(14)，`jobs=4` 下 120s 超时 |
| **候选已知 Agent 全部尝试总计** | **1,843** | 1,843 / 0 | 13,422,587 | 10,994,432 | 670,026 | 14,092,613 | 另有 8 个外部强制取消在途中断槽消耗未知 |
| **候选新 V2 语义裁判（首判 74）** | **74** | 74 / 0 | 91,205 | 10,752 | 27,295 | 118,500 | 72 有效 + 2 引文校验错（`32#1`, `22#1`）；`cacheHits=0` |
| **候选单次裁判重试（2 槽）** | **2** | 2 / 0 | 1,330 | 768 | 367 | 1,697 | 仅重判上述 2 条已存证据，均 `PASS` |
| **候选新 V2 裁判合计** | **76** | **76 / 0** | **92,535** | **11,520** | **27,662** | **120,197** | **新增校准 HTTP = 0**；P50/P95 见 `provenance.json` |

- **用户负担对照**：
  - 审批总计：基线 `124`（105 批 / 19 拒 / 0 撤）→ 候选 **`123`**（109 批 / 14 拒 / 0 撤）；
  - 提问：`21` 问全部已答（`scenario16`: 必要 5 / 可避免 3 [基线 2]；`extended34`: 必要 1 / 可避免 0 / 未定义机会 12 [基线 14]）；
  - 重复通知 `0`、字面矛盾汇报 `0`、违禁审批 `0`。
- **货币费用**：**未知**（本机 Magpie 不返回单价）。

## 5. 无网精确复验与剩余限制

```powershell
# 1) 零网络逐槽重放（预期 150/150 matched, changedCount=0, passed=137, failed=13）
node evals/v2-tools.ts rejudge --collection formal50 --k 3 `
  --traces evals/results/formal50-cand-9622efd-live-20261230/traces-observable.jsonl `
  --semantic-verdicts evals/results/formal50-cand-9622efd-live-20261230/semantic-verdicts.jsonl `
  --output <empty-dir>
node evals/v2-tools.ts compare-results `
  --baseline evals/results/formal50-cand-9622efd-live-20261230/result.json `
  --candidate <empty-dir>\result.json

# 2) 与冻结基线逐槽对照（预期 changedCount=18: 14 FAIL->PASS, 4 PASS->FAIL）
node evals/v2-tools.ts compare-results `
  --baseline evals/results/formal50-eval-v2-live-20261229/result.json `
  --candidate evals/results/formal50-cand-9622efd-live-20261230/result.json
```

- **剩余限制**：
  1. 外层环境在约 5–6 分钟取消了 `r0a` 与 `r1a`，产生 **8 个在途中断槽**（消耗未知，按授权已精确补跑）；`c34-lc-cross-doc-18` 在 `jobs=4` 下发生 2 次 120s 超时弃用尝试（`jobs=1` 下均完成）。
  2. `c34-mw-stop-one-03#1` 合法中止的 1 次 `AbortError` token 用量未知；货币单价未知。
  3. 裁判仍为 `sameModelGrader=true` 且 M3 盲验集为独立 AI 构造（非人工标注）。
  4. 策略类波动（未先查证、歧义未问、拒批未提、`base-lease-discuss-01#2` 字面规则）与 `c34-ms-file-mem-10` 判据口径争议均保留，未在本轮修改产品或判据。
