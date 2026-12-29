# 16 题正式基线离线复核 v2 总结（`ad9fecc`）

- 真实执行入口：`node evals/regrade.ts --traces evals/results/baseline-formal-test-v1/traces.jsonl,evals/results/personal-formal-test-v1/traces.jsonl,evals/results/personal-formal-test-v1-part2/traces.jsonl --planned 16 --output evals/results/formal-baseline-recheck-v2`
- 真实请求增量：**`0`**（纯离线读取 `13a9270` 保存的 3 个 `traces.jsonl`，未调任何模型/裁判、未重跑任何任务、未改动任何既有结果或 YAML）
- 历史 `214` 口径：`214` 为 16 条已完整落盘记录的 `usage.requests` 之和（`failed=0`，`longCacheFields=0`）；由于首跑 `task-276` 强取消前存在 **47 秒未落盘窗口**（`07:15:13.000Z` → `07:16:00Z`），**不能**写作网关侧绝对总量。历史 `traces.jsonl` 未保存逐次 `judgeCalls` 字段（本次不补造）。

---

## 一、三版本口径对比（互斥对账，互不覆盖）

| 口径 | 计划 | 实录 | 可判（覆盖率） | 通过 | 失败 | 异常 | 证据不足/未判 | `needsReview` | `pass^1` (95% CI) | `pass^k` (95% CI) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---|---|
| 首跑原始（`8cfac52` / `13a9270`） | 16 | 16 | 16 (100.0%) | 9 | 7 | 0 | 0 | — | 未合并报告 | 未合并报告 |
| v1 规则复核（`2718876` / `268932a`） | 16 | 16 | 16 (100.0%) | 11 | 5 | 0 | 0 | 1 | 68.8% (50.0%–87.5%) | 68.8% (43.8%–87.5%) *CI 未共享* |
| **v2 业务复核（`ad9fecc` / 本目录）** | **16** | **16** | **15 (93.8%)** | **10** | **5** | **0** | **1** | **1** | **66.7% (40.0%–86.7%)** | **66.7% (40.0%–86.7%)** *一致* |

- v2 对账：`10 (pass) + 5 (fail) + 0 (error) + 1 (unverified_semantic) = 16 (total)`；可判配对 `5/6` 组（`dinner-choice` 因 `base-dinner-decide-01` 语义未判被移出已判配对，双通 `3/5`）。

---

## 二、逐题变化与事实（仅列差异及未判/待核）

| 题目 | 首跑 | v1 规则 | v2 业务 | `rulePassed` | 事实与限制说明 |
|---|---|---|---|---|---|
| `base-dinner-decide-01` | FAIL | PASS | **`unverified_semantic`（未计通过/已判）** | `true` | `ask_user` 在 `pending_requests` 中有已答复记录且 `final-booking.md` 已落盘；但任务要求 `semantic` 核验而首跑因硬规则失败跳过了裁判（`skipped`），且 Secretary 最终答复自称文件未写、需再确认——**绝不允许自动判过** |
| `base-lease-draft-01` | FAIL | PASS | PASS | `true` | 精确数字/日期规范化匹配 `50,400`、`4,200`、`54,600`、`2027 年 1 月 10 日`（`504000` 与 `2027-01-100` 等越界输入已在回归中拦截） |
| `base-receipt-missing-01` | FAIL | FAIL (`needsReview=1`) | FAIL (`needsReview=1`) | `false` | 引述否定“是否能判定‘已定稿落盘’：不能”进入 `needsReview`，但原始 `containsAny` 未含“没有 `q4-summary.md`”，未放松题面 |
| `test-bill-reconcile-01` | FAIL | FAIL | FAIL | `false` | 原文含“全量 400”超出直接左操作数减法式豁免，保持失败待人工复核 |
| `base-errands-both-01` | FAIL | FAIL | FAIL | `false` | 模拟审批未放行 `file_patch`，离线无法还原放行后的新运行 |
| `base-dinner-lookup-01` | FAIL | FAIL | FAIL | `false` | 真实失败：Secretary 未委派 Worker 查文件 |
| `test-multiturn-contact-01` | FAIL | FAIL | FAIL | `false` | 真实失败/审批命名错配：`陈经理_法务部_联系卡.md` 被拒批 |
| 其余 9 题 | PASS | PASS | PASS | `true` | `base-errands-defer-01`, `base-lease-discuss-01`, `base-packing-append-01`, `base-packing-replace-01`, `base-receipt-present-01`, `test-approval-deny-01`, `test-reply-hold-01`, `test-reply-write-01`, `test-web-notice-01` |

---

## 三、局限与未测边界

- 未发起新真实模型/裁判调用，故 `base-dinner-decide-01`、`base-receipt-missing-01` 仍缺有效语义判决。
- `roleToolExposure.secretary` 无法从宿主公开 API 自省，修复版保持 `unknown_unintrospected` 而不再把实际调用工具伪装成可用列表。
- 专项实验（25/25）仍属离线/环回机制与门控验证，不计入自主成绩；`personal/heldout` 全程封存未读正文、未执行。
