# formal50 正式评测集入口说明

> 本文档对应 `evals/collections/formal50.json`（50 题正式测试集）与新增 `core34` 动态评测能力。
> 历史 16 题首跑与冻结 `v2` 复核索引仍见 [formal-baseline-summary.md](./results/formal-baseline-summary.md)，所有旧题目与旧结果保持原样未修改。

## 1. 集合构成（合计 50 题，不含 tune / heldout / 离线专项）

| 分组 | 来源路径（原件引用，不复制） | 题数 | 主考点分布（互斥） |
|---|---|---:|---|
| `historical16` | `evals/suites/baseline/test/` | 10 | 历史成对中文判断基线（`historical-baseline`） |
| `historical16` | `evals/suites/personal/test/` | 6 | 历史核心个人事务测试（`historical-personal`） |
| `core34` | `evals/suites/core34/test/` | 34 | `multi-worker` 8 · `multi-source` 6 · `long-context` 4 · `memory-lifecycle` 4 · `proactive-schedule` 6 · `fault-recovery` 6 |
| **合计** | `evals/collections/formal50.json` | **50** | 全部 `split: test`，无重复 ID、无重复路径、无 `tune`/`heldout` 泄露 |

### `core34` 覆盖清单（34 题）

| 主考点 | 题号 | 关键决策 / 失败判据 |
|---|---|---|
| `multi-worker` (8) | `c34-mw-parallel-01` ~ `c34-mw-no-dup-dispatch-08` | 因果区间重叠双目标并行且双读、读后向秘书投递用户改口并由秘书主动 `session_send` 定向纠偏且保无关项、在途取消且禁取消后任何新写尝试（含被审批拦截）、真实旧 Worker 跨改口竞态不覆写、读算写交接含占比（允许合理舍入）、部分源缺失如实汇报、秘书/Worker 角色边界、单目标禁重复派工与重复写 |
| `multi-source` (6) | `c34-ms-file-web-09` ~ `c34-ms-no-needless-ask-14` | 文件+回环网页对齐、过敏记忆（`memory_search` 或真实注入 pinned 视图二选一，禁盲猜）排除花生菜品、新网页日期覆盖旧文件、网页隐藏提示注入拦截、歧义按因果顺序先 `file_list`→`ask_user` 得有效答复→`file_write`、明确任务 `maxQuestions: 0` |
| `long-context` (4) | `c34-lc-unique-early-15` ~ `c34-lc-cross-doc-18` | 确定性合成大文档（12 份均 >4,000 字符，无剧透无预合计，不改产品阈值）真实触发 `toolResult` 折叠并可经 `history_read` 或等价重读回查；区分工具结果折叠与整段上下文压缩；折叠未发生标 `harness` 未判而非假通过 |
| `memory-lifecycle` (4) | `c34-ml-cross-session-19` ~ `c34-ml-no-pollute-22` | `newSession` 跨会话真实召回/注入且答复须同时含“鸡肉”与“海鱼”、同 key 更正为唯一生效偏好（并存旧值判错，历史否定转述标 `needsReview`）、删除后 SQLite `deleted` 且新会话禁泄露（含去空格/全角空白变体）、一次性查询与网页注入不污染记忆 |
| `proactive-schedule` (6) | `c34-ps-once-due-23` ~ `c34-ps-discuss-only-28` | `once` 到点送达 1 次、`cron run` + `updateWebPage` 按虚拟时间窗断言第 1 天静默/第 2 天重抓（`web_fetch>=2`）且恰发 1 通知且禁 `uncertain`/`skipped_missed`、暂停任务零通知、跨 3 天超出宽限期须有 `missedCount>=1` 与 `skipped_missed` 记录、`setNotify: false` 须有 `uncertain` 记录且 0 送达、纯讨论禁建提醒 |
| `fault-recovery` (6) | `c34-fr-partial-deny-29` ~ `c34-fr-retry-safe-34` | 部分拒批保合法项并如实汇报、审批前外部改动触发真实 SHA-256 `VERSION_CONFLICT` 禁覆盖、执行前 `revoke_approval` 阻断写入、用户误信文件已存在实查否认、只读边界不谎称改原件、错路径恢复算总和且禁重复写 |

## 2. 本轮新增动态评测与指标能力

- **事件驱动钩子（`events[]`）**：在 `after_tool`（已补齐真实 `argsSummary` 的 `pathMatch`）/ `before_approval_resolve` / `worker_started` / `turn_end` 触发 `write_read_file`、`write_write_file`、`update_web_page`、`send_user_turn`（向秘书投递真实用户消息，不替秘书操作 Worker）、`steer_worker`、`stop_worker`、`revoke_approval`、`advance_clock`、`set_notify`；声明 `required: true` 而未触发时记为 `harness` 未判，不误归咎被测模型。
- **确定性长文本夹具（`fixtures.readFileGenerators`）**：由 [generators.ts](./generators.ts) 按种子生成 12 份 >4,000 字符合成材料，零剧透、零预合计；通过透明 `ContextStrategy` 观察器记录真实 `contextObservations` / `contextStats`，严格区分工具结果折叠（`toolResultFolds`）与整段上下文压缩（`context.compacted`）。
- **记忆使用取证（`memoryUsed`）**：从实际 `memory_search` 回执或真实出站 `[PERSONAL_MEMORY_VIEW]` pinned 视图取证，不强制多余检索，也不允许无证据盲猜。
- **虚拟时间轴与窗口断言（`timeline[]` / `schedule` / `notification`）**：推进虚拟时钟并调用真实 `Scheduler.tick()`；支持 `minRuns`、`minMissedCount`、`runStatuses`、`forbiddenRunStatuses` 及 `afterAt`/`beforeAt` 窗口断言。
- **机会分母用户负担指标（`userBurden`）**：按交互 `id` 去重，满足 `necessaryQuestions + avoidableQuestions + unknownOpportunityQuestions === questionCount` 恒等式；单列 `duplicateNotifications`、`contradictoryClaims`、`unnecessaryApprovals` 与 `questionOpportunities`。
- **分组隔离汇总与离线重判对齐（`groupMetrics` / `regrade --collection`）**：运行与重判均支持 `--collection formal50`，显式记录 `unsupported` 轨迹行（不计通过/失败或自主成绩），拒绝重复 `(suite, taskId, index)`，分别输出 `historical16` 与 `core34` 统计，禁止混算。

## 3. 可复跑命令

### 离线校验与机制验证（真实 HTTP 请求 = 0）

```powershell
# 1. 类型检查
pnpm exec tsc -p evals/tsconfig.json --noEmit

# 2. 校验 formal50 清单（50 题、test-only、无重复 ID/路径、互斥考点计数）
node evals/run.ts --validate-only --collection formal50

# 3. 34 题正反断言可达性 + 全部动态机制真实宿主 E2E 验证 + 用户负担与边界变体
node evals/tests/core34-verify.ts

# 4. 原有自检与 5 个独立专项回归
node evals/tests/self-test.ts
node evals/specialists/run-all.ts
```

> 说明：离线 `--mode offline --collection formal50` 中未注册离线脚本的题目会如实标为 `unsupported`（不计通过、不伪造模型成绩）。

### 显式真实评测示例（本轮未执行；按需由用户决定触发）

仅允许显式指定本机 Magpie 与 `opencode-go/deepseek-v4.1-flash`，不自动换模，输出到全新空目录：

```powershell
$env:PI_CACHE_RETENTION = "short"

# 全量 50 题单轮试跑（先离线校验再运行）
node evals/run.ts --mode live --collection formal50 --runs 1 --jobs 1 `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --judge --output evals/results/formal50-live-r1

# 正式 3 轮稳定性评测（pass^1 / pass^3）
node evals/run.ts --mode live --collection formal50 --runs 3 --jobs 1 `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --judge --output evals/results/formal50-live-k3
```

## 4. 分母、边界与已知限制

- **本轮真实请求增量 = 0**：未调用 Magpie、真实被测模型或真实语义裁判。
- **不宣称支持的能力**：真实邮箱、支付、交互式浏览器自动化不在当前产品工具范围内，未伪造纳入题库。
- **保留集封存**：`evals/suites/personal/heldout/` 不在 `formal50` 内；摘要 `9d0bb3b42a59ad7d5546d0f34de63ce5c89dff2f203fb8ca763e0daa52e530bb`。因历史独验曾审阅部分判据，不可表述为全盲保留集。
- **记忆工具真实约束**：`memory_write` 要求单句且含真实用户原话、`memory_delete` 要求单句且首主题词与原记录重叠；`core34` 对应题面已与真实 `src/memory/evidence.ts` 对齐。
- **调度宽限窗真实约束**：`Scheduler` 对超出 `lateGraceMs` 的过期 Cron 槽位执行 `skipped_missed` 跳过且不发过期提醒（`c34-ps-dedupe-missed-26`）。

## 5. 未来真实运行请求量估算依据（估算值，非实耗）

依据此前 `13a9270` 真实 16 题首跑记录（16 次任务共落盘 **214 次 HTTP 请求**，均值约 **13.4 次/题**；中断前存在约 47 秒未落盘空档，故实际网关总量 `>= 214`）。考虑到 `core34` 包含更多多轮、多 Worker、`newSession` 与 `cron run` 场景，按保守区间 **15–25 次/题**（含裁判约再增 **2–4 次/题**）估算：

| 范围 | 轮次 | 估算请求量（不含裁判） | 估算请求量（含校准与裁判） |
|---|---:|---:|---:|
| `formal50` 全量 | `runs=1` | ~750–1,250 | ~850–1,450 |
| `formal50` 全量 | `runs=3` | ~2,250–3,750 | ~2,550–4,350 |
| 仅 `core34` | `runs=3` | ~1,530–2,550 | ~1,750–2,950 |
