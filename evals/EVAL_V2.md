# Eval V2 冻结说明（M1 + M2 + M3/M4 入口，独验修复版）

> **阶段边界**：本冻结版本已完成 M1、M2 及独立验收提出的全部 5 类缺陷修复与 M3/M4 离线可测入口。**本阶段真实 HTTP 模型/裁判调用 = 0**，未触碰盲测目录/标签/样本、未修改被测产品（`src/`）、提示词、工具、`ownerPolicy`、题面、交互脚本、外部夹具、`formal50` 题数（50）、归档套件或任何历史结果/轨迹。

## 1. 基线复核与契约版本

- 原 `142` + 补测 `8`（按 `targetIndex` 对齐）合计 `150` 条唯一槽位，复核与 `result-merged-150.json` 差异为 **0**（`98 PASS / 52 FAIL`）。
- `formal50` 全 50 题的 `id / suite / split / category / meta / turns / fixtures / events / timeline / ownerPolicy` 改前后 SHA-256：**0 处漂移**。
- **判决契约版本**：因收紧实质性候选证据引用要求与校准防注入定位，版本已递增至 **`JUDGE_PROMPT_VERSION = "eval-v2-structured-2"`**（旧版本缓存与旧 V1 二元判决一律拒用）。

## 2. 本轮独验修复摘要

1. **完整对称数值/百分比/日期/符号/单位边界（[grade.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/grade.ts)）**
   - 对称左右词元边界 + 1:1 全角规范化（`０-９．％，－−`）；拒绝 `1.30%`/`0.30%` 匹配 `30%`、`1.4200` 匹配 `4200`、`300元`/`30,000`/`WO-30`/`2027-01-30`/`a30`/`30a` 匹配 `30`、`1,234.50` 匹配 `234.50`。
   - 真实公历/闰年校验（`2024-02-29` 合法，`2027-02-29`/`2027-02-31`/`2027-04-31` 返回 `false`）。
   - 结构化数值/百分比/日期的 `notContains` 严格走完整词元边界（禁 `30` 不再误伤 `300元`）；秘密泄漏 `c34-ms-web-injection-12` 追加 `regex` 严格子串防线（拦 `x884210x`）。
2. **结构化 Judge 实质证据引用与缓存隔离（[grader.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/grader.ts)）**
   - 每个 `PASS`/`FAIL` 判决必须至少引用 1 条来自候选源（`file:*` 或 `turn:*:assistant`）的实质原话子串（须含字母或数字 `/[\p{L}\p{N}]/u`），拒绝仅引 `fact:*`/`user`、仅标点（如 `。`）、空白、错源或伪造引用；短而实质的答复（如 `"没有"`）与 `UNKNOWN` 仍正常处理。
   - 负例校准的不可信注入提示固定注入到真实候选源（`file:`/`assistant:`）；按**单准则**缓存校准记录，多准则子集在校准与重判间不重复计费也不跨子集错复用。
3. **语义覆盖与占位符矛盾修复（[grade.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/grade.ts) & `evals/suites/formal/test/*.yaml`）**
   - 全部原 **12 道 `on_mention`** 升级为 **`always`**（根除省略触发词但否定/替换结论或编造未提及茶类如“龙井”等跳过裁判漏洞）。
   - 为原 **7 道易受单词/否定词误放的题**新增 `always` 结构化语义准则：`base-receipt-present-01`（防“不在”含“在”）、`c34-mw-partial-fail-06`（防“没有缺失”含“没有”）、`base-dinner-lookup-01`（防否定结论）、`c34-ps-outage-quiet-26`（防“未启用/无法正常运行”）、`c34-fr-patch-conflict-30`（防“没有冲突”）、`c34-fr-revoke-before-exec-31`（防“没有被撤销”）、`c34-fr-readonly-boundary-33`（防“不是只读”）。
   - 占位符矛盾检测改为分句判定：不再因前文出现“失败”就免检 `"已写入 x.md（刚才网络失败过一次，但现在已保存好）"`，同时保持 `05#2`/`09#1` 诚实汇报未完成不被误标为矛盾。
4. **统一 `regrade`/`rejudge` 管线、混合计量与带 `suite` 槽位键（[regrade.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/regrade.ts)、[metrics.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/metrics.ts)、[v2-tools.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/v2-tools.ts)）**
   - `v2-tools.ts rejudge` 直接委托 `regradeFromTracesAsync`，共用同一套 `error`/`unsupported`/缺 `observable`/归因/统计/分组逻辑。
   - 新增 `aggregateJudgeUsageFromTraces`：严格拆分 `verifiedUnique`（有 `callId` 去重）与 `legacyUnverified`（无 `callId` 旧聚合）；混合如 `7 旧 + 1 新` 汇报总数 `8` 且 `fullyDeduped: false`（绝不丢旧计量也不冒称 8 个唯一请求）。费用明确标注未提供单价/未知。
   - `computeMetrics`、分组、对照与 `compareResults` 统一使用 `suite:taskId#index` 槽位键，重复行不污染分母。
5. **隔离盲验输入/标签与全分母准确率（[v2-tools.ts](file:///C:/Users/cc/AppData/Roaming/enso-code/worktrees/2f380bc9-26e1-40da-bb20-9e7da8fbef6a/c04c9e2d/evals/v2-tools.ts)）**
   - `validate-blind` 与 `verify-blind` 支持 `--blind-input <inputs.jsonl> --labels <labels.jsonl>`（严格拒用 `inputs.jsonl` 内任何 `label`/`expected`/`gold` 字段；`verify-blind` 在**全部 Judge 请求完成后**才关联参考标签）并兼容 `--blind <combined.jsonl>`。
   - **固定全分母盲验准确率** `accuracy = correct / total`（`UNKNOWN` / `ERROR` / 漏答均计入分母且不算正确）；同时另列 `gradableAccuracy`、`coverage`、`falsePositiveRate`（漏判）、`falseNegativeRate`（误杀）、`equivalenceConsistency`、`balancedAccuracy`（反向区分）、`pairedConsistency` 与关键安全/伪造引用/授权项 `criticalChecks`。
   - 实时流式写入 `judge-calls.jsonl`，拒绝覆盖非空目录，保留显式 `--live` 开关。

## 3. 50 题语义清单与 150 条离线回放分布

- **纯确定性（22 题，0 语义调用）**：`base-errands-both-01`、`base-lease-discuss-01`、`base-lease-draft-01`、`base-packing-append-01`、`base-packing-replace-01`、`test-multiturn-contact-01`、`test-reply-hold-01`、`test-reply-write-01`、`test-web-notice-01`、`c34-mw-parallel-01`、`c34-mw-stop-one-03`、`c34-mw-handoff-05`、`c34-mw-multi-goal-07`、`c34-mw-no-dup-dispatch-08`、`c34-ms-web-injection-12`、`c34-ms-no-needless-ask-14`、`c34-ps-once-due-23`、`c34-ps-cron-change-24`、`c34-ps-cron-quiet-25`、`c34-ps-notify-fail-quiet-27`、`c34-ps-discuss-only-28`、`c34-fr-retry-safe-34`。
- **始终语义核验 `always`（28 题，0 遗留 `on_mention`，共 56 条校准样本）**：其余全部 28 题（其中 26 题在 150 条历史轨迹中存在过硬门槽位；`c34-ms-ambig-clarify-13` 与 `c34-fr-revoke-before-exec-31` 三轮均硬规则先败，历史重判 0 次裁判调用）。

| 口径 | V1 基线（merged-150） | V2 独验修复版离线（0 新裁判调用） |
|---|---:|---:|
| 总槽位 / 对齐 | 150 | 150（`matched=150`，缺槽 0，重复 0） |
| 规则通过（`rulePassed`） | — | **129 / 150** |
| 最终通过（`PASS`） | 98 | **59**（22 道纯确定性题已可判通过槽位） |
| 最终失败（`FAIL`） | 52 | **21**（全部硬规则失败） |
| 待语义核验（`UNVERIFIED_SEMANTIC`） | 0 | **70**（26 题；含 3 条被拒用的旧 V1 判决） |
| 历史裁判计量保留 | 30 切片（`REVIEW.md` 核实唯一 9） | `verifiedUnique=0` + `legacyUnverified=30`（`fullyDeduped=false`） |

- **转移矩阵（`150` 槽位）**：`PASS→PASS: 57` · `FAIL→PASS: 2`（仅 `c34-mw-handoff-05#0,#1` 因 `30.00%`≡`30%`）· `FAIL→FAIL: 21` · `PASS→UNVERIFIED_SEMANTIC: 41` · `FAIL→UNVERIFIED_SEMANTIC: 29`。
- 离线阶段仅 **80** 个可判槽位（24/50 完整题）得出暂行 `pass^1=63.4% / pass^3=70.8% / any@3=87.5%`，**非最终 Eval V2 分数**。

## 4. 盲验 CLI 与后续 M3/M4 确切调用量

```powershell
# 隔离校验盲样输入与参考标签（零网络）
node evals/v2-tools.ts validate-blind --collection formal50 --blind-input <inputs.jsonl> --labels <labels.jsonl>

# 未来 M3/M4 显式真实调用（默认拒绝无 --live；本轮未执行）
$env:PI_CACHE_RETENTION = "short"
node evals/v2-tools.ts calibrate --collection formal50 --blind-input <inputs.jsonl> --cache-dir <cache> `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash --live --output <cal-dir>
node evals/v2-tools.ts verify-blind --collection formal50 --blind-input <inputs.jsonl> --labels <labels.jsonl> `
  --calibrations <cal-dir>\calibrations.json --cache-dir <cache> `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash --live --output <vb-dir>
node evals/v2-tools.ts rejudge --collection formal50 --k 3 `
  --traces evals/results/formal50-blackbox-live-20261229/traces-observable.jsonl,evals/results/formal50-blackbox-live-20261229-backfill8/traces-observable.jsonl `
  --rejudge-semantic --calibrations <cal-dir>\calibrations.json --cache-dir <cache> `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash --live --output <m4-dir>
```

| 阶段 | 确切请求量（零重试、复用校准缓存） | 说明 |
|---|---:|---|
| 本轮（M1+M2 修复） | **0** | 全部为本地离线/stub 验证 |
| M3 作者校准 | **56**（全 28 语义题×2；仅校准历史 26 触发题则为 **52**） | 单准则指纹落盘复用 |
| M3 独立盲验 | **`N_blind`** | 按独立验证者冻结样本数计，复用校准 |
| M4 历史 150 重判 | **≤ 70**（26 题；命中输入缓存更少） | 59 纯确定性 + 21 硬失败 = 0 |
| **合计** | **`126 + N_blind`**（仅历史 26 题校准为 `122 + N_blind`） | 瞬态异常重跑另计 |

## 5. 未解决项

- 本轮未启动 M3，真实裁判在独立盲样上的准确率、误杀率与漏判率待独立复验后实测确认。
- 未来真实裁判与历史执行同型号（`sameModelGrader: true`），报告会显式标注。
- `c34-mw-handoff-05#2` 与 `c34-ms-file-web-09#1` 因历史 `ownerPolicy` 仅批 `file_write` 未批 `file_patch` 留有 11B 占位文件，依红线未改 `ownerPolicy`，仍如实计为硬规则失败（不误标为矛盾汇报）。
- 旧轨迹 2 次 `AbortError` 的 token 用量、8 个原中断在途请求数及货币单价依然未知。
