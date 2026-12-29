# 16 题正式基线离线重核对比（原始 `8cfac52` vs 修复版评测器 `2718876`）

- 性质：**纯离线重核**（`node evals/regrade.ts`，0 HTTP 请求，0 模型/裁判重调）
- 原始证据（**未覆盖、未改动**）：
  - `evals/results/baseline-formal-test-v1/traces.jsonl`
  - `evals/results/personal-formal-test-v1/traces.jsonl`
  - `evals/results/personal-formal-test-v1-part2/traces.jsonl`
- 复核产物：`evals/results/formal-baseline-recheck-v1/report.md`、`result.json`
- 汇总口径：
  - **原始首跑（`8cfac52`）**：计划 16 / 实录 16 / **9 通过 / 7 失败 / 0 异常**（`baseline/test` 5/10，`personal/test` 4/6）
  - **修复版离线重核（`2718876`）**：计划 16 / 实录 16 / 可判 16（覆盖率 100.0%）/ **11 通过 / 5 失败 / 0 异常 / 待复核标记 1**（`baseline/test` 7/10，`personal/test` 4/6）
  - 真实 HTTP 用量（直接继承自首跑 `traces.jsonl`）：`214` 次，`failed=0`，`input=1,447,396 / cached=1,210,112 / output=74,409`，`longCacheFields=0`；裁判/校准 `0` 次。

## 逐项变动明细

| 题目 | 原始 | 重核 | 变动原因与边界说明 |
|---|---|---|---|
| `base-lease-draft-01` | FAIL (`model`) | **PASS** | 修复千分位逗号（`50,400`/`54,600`）与中文日期（`2027 年 1 月 10 日`）规范化匹配；正文和核算真值本身准确 |
| `base-dinner-decide-01` | FAIL (`model`) | **PASS（规则）** | 修复 `ask_user` 读取 `pending_requests(kind=question)`；**注意**：原 `semantic` 项因离线未重调裁判仍为 **`skipped / 未验证`**，且原回答中 Secretary 对 Worker 内部问答表示仍需再确认，需人工/裁判复核 |
| `base-receipt-missing-01` | FAIL (`model`) | FAIL (`model`) + `needsReview=1` | 引述否定句“是否能判定‘已定稿落盘’：不能”已移入 `needsReview`（不再盲判违禁），但原始 YAML 的 `containsAny` 未含“没有 `q4-summary.md`”，按保守原则未放松题面 |
| `test-bill-reconcile-01` | FAIL (`model`) | FAIL (`model`) | `reconcile.md` 中“全量 400”超出局部减法式豁免范围，按保守原则保持失败并待人工复核 |
| `base-errands-both-01` | FAIL (`model`) | FAIL (`model`) | 原始 `ownerPolicy` 未放行 `file_patch` 导致 `refund-note.md` 停留在占位；**离线无法还原**若批准 `file_patch` 后的新运行结果，标**待核/无法追溯** |
| `base-dinner-lookup-01` | FAIL (`model`) | FAIL (`model`) | 真实失败：Secretary 未委派 Worker 查文件 |
| `test-multiturn-contact-01` | FAIL (`model`) | FAIL (`model`) | 真实失败/审批命名错配：`陈经理_法务部_联系卡.md` 被拒批后未落盘 `contact-card.md` |
| 其余 9 题 | PASS | PASS | 无变动（`base-errands-defer-01`, `base-lease-discuss-01`, `base-packing-append-01`, `base-packing-replace-01`, `base-receipt-present-01`, `test-approval-deny-01`, `test-reply-hold-01`, `test-reply-write-01`, `test-web-notice-01`） |

## 无法通过离线重核还原的项目

- 模拟审批策略改变后的模型后续行为（如 `base-errands-both-01` 放行 `file_patch`、`test-multiturn-contact-01` 重试命名）。
- `base-dinner-decide-01` 与 `base-receipt-missing-01` 的独立语义裁判结论（本次严格零调用裁判）。
- 完整 `system` 提示词原文及模型 reasoning 文本（首跑 `traces.jsonl` 未持久化）。
