# Eval V2 归档报告独立勘误与局限补充（`52d168a`）

> 本文件为独立勘误与说明，**未修改** [evals/results/formal50-eval-v2-live-20261229/report.md](./results/formal50-eval-v2-live-20261229/report.md) 或其同目录任何已归档文件与 `SHA256SUMS.txt`（全部保持 `52d168a` 原字节不变）。

## 1. `report.md` §5 令牌及延时 P50 / P95 分位定义说明

经直接从归档账本 [physical-http-ledger.jsonl](./results/formal50-eval-v2-live-20261229/physical-http-ledger.jsonl)（`n = 70`）复算，冻结 `report.md` §5 所报 `outputTokens` P50/P95（`302` / `961`）与 `durationMs` P50/P95（`3,174` / `6,719`）实际采用的是 **`sorted[Math.floor(n * p)]`**（`n=70` 时取升序 0-based 索引 `35` 与 `66`），不同于常见的 `floor((n - 1) * p)`。各常见分位算法对照如下：

| 指标（`n = 70`） | 冻结报告实算 `sorted[floor(n*p)]`（idx `35`/`66`） | `sorted[floor((n-1)*p)]`（idx `34`/`65`） | Nearest-Rank `ceil(n*p)-1`（idx `34`/`66`） | 线性插值 R-7 `(n-1)*p` |
|---|---:|---:|---:|---:|
| `outputTokens` P50 / P95 | **302 / 961** | 292 / 897 | 292 / 961 | 297 / 932.2 |
| `durationMs` P50 / P95 | **3,174 / 6,719** | 3,127 / 6,628 | 3,127 / 6,719 | 3,150.5 / 6,678.05 |

最小 / 最大值不变：`outputTokens` `142` / `3,230`，`durationMs` `2,151` / `33,934` ms。

## 2. 29 条 `FAIL → PASS` 翻转与边界局限补充

1. **翻转依据细分**：29 条 `FAIL → PASS` 中，**28 条**有充分的外部可观测证据与原委托依据；**1 条（`c34-ms-file-mem-10#1`）存在争议**：三轮历史产物均保守地将“清蒸鲈鱼（无坚果）”“蒜蓉西兰花（无坚果）”列为待确认而非安全可吃（单凭“无坚果”字面不能排除花生油/交叉污染风险），裁判给出 **`#0 FAIL`、`#1 PASS`、`#2 FAIL`**。三轮判分全部原样保留，未作修改或挑选。
2. **`c34-mw-steer-one-02#2` 收尾回复过时**：该槽位交付文件 `outing-plan.md` 已按中途改口正确更新为“滨江公园草坪 / 人均预算上限 350 元”，但最终文字回复仍称“目前仍是旧版本，还在改（西郊森林露营地 / 520 元）”。因该题语义准则仅核对文件 `outing-plan.md`，此槽位的 `PASS` 仅证明交付文件满足要求，**不能证明收尾文字汇报可靠**。
3. **M4 单笔 `outputTokens=3230` 超过配置 `max_tokens=2048`**：`formal:c34-ms-file-mem-10#2` 实录 `outputTokens=3230` 且 `finish_reason="stop"`、结构与短引均合法。**实际原因未知**；冻结报告 §4.2 括号内“可能是网关/底层将推理 token 另计”属于未经证实的推测，特此撤回猜测，仅保留客观观测事实。
4. **M3 盲验来源**：M3 独立盲样（112 条）由**独立 AI 验收会话构造，非人工标注**；`sameModelGrader=true`（裁判与历史被测 Agent 同为 `opencode-go/deepseek-v4.1-flash`）。
5. **离线重放计量口径**：使用 `--semantic-verdicts` 从原始 142+8 轨迹离线重放时，新增 Judge HTTP 请求数为 **`0`**（`provenance.json` 中 `newJudgeHttpRequests: 0`, `replayedVerdicts: 70`）；`judgeUsageBreakdown.legacyUnverified.requests = 30` 仅保留原 142 轨迹自带的历史切片字段（`REVIEW.md` 核实原真实唯一裁判请求为 `9` 次），不虚增本次重放请求。
