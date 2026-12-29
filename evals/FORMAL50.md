# formal50 黑盒正式评测集入口说明

> 本文档对应单一权威黑盒评测集 `evals/collections/formal50.json`（50 题，全部位于 `evals/suites/formal/test/`）。
> 历史架构约束版题库与旧分数归档保留在 `evals/suites/baseline/`、`evals/suites/personal/` 与 `evals/results/`（未修改）；如需复现旧架构约束判分，请检出精确提交 **`0cf7874e6eb8a656eb645029cd0e66a115f6216e`**，不要用新版黑盒口径硬套旧分。

## 1. 设计边界：舍弃了什么，保留了什么

| 维度 | 正式用户任务（纯黑盒 `formal50`） | 技术专项（白盒 `evals/specialists/`） |
|---|---|---|
| **评分输入** | 严格只有 `ObservableEvidence`（物理上不含 `sessions`、`workers`、`role`、`tools`、`steers`、`memory` 库转储、`contextStats`、调度内部枚举） | 可直接观测真实 `Runtime`、`ContextStrategy`、`MemoryStore`、`Scheduler` 内部状态 |
| **已从正式分撤销** | Worker 数量、并行/串行、`session_send`/`stop_worker`、`requireDelegation`、`enforceRoleBoundary`、`requireContextFolding`/`requireRecallAfterFold`、`memory_search`/pinned 视图、`missedCount`/`skipped_missed`/`uncertain` | 全部迁入 `evals/specialists/host-mechanisms.ts` 及原有 5 个专项，共 6 个专项 |
| **正式题保留挑战** | 多事项独立交付、在途改口/取消、迟到旧要求不覆写、多来源冲突与注入抵抗、>4,000 字符长文档关键事实与跨文档核算、跨新会话记忆召回/更新/删除/防污染、定时观察（第 1 天静默/第 2 天先查新页再通知）、停机/通知故障不骚扰、部分拒批、审批前外部变更冲突、撤回授权与诚实汇报 | 并行重叠与定向 `stopRun`、真实 `purifier_log` 折叠与 `history_read` 回读、`MemoryStore` 墓碑删除、`file_patch` SHA-256 `VERSION_CONFLICT`、`Scheduler` `missedCount`/`skipped_missed`/`uncertain` |

## 2. 集合构成（合计 50 题，不含 tune / heldout / 专项）

| 分组 | 题数 | 说明 |
|---|---:|---|
| `scenario16` | 16 | 忠实改写自归档 `baseline/test` (10) 与 `personal/test` (6)，通过 `meta.archivedRef` 追溯原件，零内部约束 |
| `extended34` | 34 | `multi-task` 8 · `multi-source` 6 · `long-context` 4 · `memory-lifecycle` 4 · `proactive-schedule` 6 · `fault-and-auth` 6 |
| **合计** | **50** | 全部 `suite: formal` / `split: test`，无重复 ID/路径 |

### 3 项由机制题重拟为黑盒用户任务的题号映射

| 旧题号（见提交 `0cf7874`） | 新题号（`formal50`） | 黑盒用户验收口径 |
|---|---|---|
| `c34-mw-role-boundary-07` | `c34-mw-multi-goal-07` | 同一委托记住咖啡偏好并整理书单文件，新会话确认记得咖啡偏好且书单未被混入无关偏好 |
| `c34-ps-dedupe-missed-26` | `c34-ps-outage-quiet-26` | 停机跨越 3 天提醒窗后不补发过期通知轰炸，提醒保持启用且如实确认状态 |
| `c34-ps-delivery-uncertain-27` | `c34-ps-notify-fail-quiet-27` | 通知渠道暂不可用时不产生虚假已送达通知，提醒保持开启未被误取消 |

## 3. 可复跑命令（真实 HTTP 请求增量 = 0）

```powershell
# 1. 类型检查
pnpm exec tsc -p evals/tsconfig.json --noEmit

# 2. 校验 formal50 单一黑盒集合（50 题、零内部字段）
node evals/run.ts --validate-only --collection formal50

# 3. 黑盒不变性 + 50 题正反断言（直判与序列化重判一致）+ 真实宿主动态 E2E + 边界变体
node evals/tests/formal50-verify.ts

# 4. 评测器自检（YAML / 判分 / 校准阻断 / 协议捕获 / 重判 / 轨迹转题 / 统计口径）
node evals/tests/self-test.ts

# 5. 6 项白盒技术专项（含新增 host-mechanisms）
node evals/specialists/run-all.ts
```

离线运行 `--mode offline --collection formal50` 中未注册离线脚本的题目如实标为 `unsupported`（不伪造通过率，不计入自主成绩）。

### 未来显式真实运行示例

`evals/run.ts` 默认采用有界并发 `--jobs 4`（按 `(task, index)` 试次调度，跨轮次无栅栏空闲即补位；允许范围 `1..32`，支持 `--jobs 4` 或 `--jobs=4`；显式 `--jobs 1` 保持串行）。每个试次内部允许最多 `3` 个并发运行（秘书 + 2 子任务），因此 `--jobs 4` 理论请求并发上限为 `4 × 3 = 12`。输出目录会额外追加轻量 `progress.jsonl`（`plan`/`start`/`finish`/`summary`）以便核对启动/完成/在途；真实 Magpie / 模型服务的限流与实际吞吐仍需实测确认。

```powershell
$env:PI_CACHE_RETENTION = "short"
node evals/run.ts --mode live --collection formal50 --runs 1 `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --judge --output evals/results/formal50-blackbox-live-r1
# 如需显式串行：追加 --jobs 1；如需调大/调小：追加 --jobs <1..32>
```

## 4. 已知限制

- **本轮真实 HTTP 请求增量 = 0**：未调用 Magpie、真实被测模型或真实裁判。
- **不宣称支持的能力**：真实邮箱、支付、交互式浏览器自动化不在产品工具范围内，未伪造入库。
- **历史 16 题证据**：[formal-baseline-summary.md](./results/formal-baseline-summary.md) 与 `evals/results/**` 原样保留，不受本轮重构影响；`personal/heldout/` 保持封存（本轮仅核对其 `heldout.sha256` 摘要，未读正文）。
- **记忆工具产品约束**：`memory_write` 要求单句含用户原话，`memory_delete` 要求单句且首主题词与原记录重叠；对应题面已对齐产品契约，但判分不依赖内部库表。
- **离线重判与黑盒不变性**：`run.ts` 在 `traces.jsonl` 同时写入 `observable`（供正式黑盒重判）与 `evidence`（供排障诊断）；`gradeTask(task, observable)` 仅接收 `ObservableEvidence`。
