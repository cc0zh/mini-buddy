# M9 离线对照复核、折叠回读证伪与限量真实模型验证

基线：`6f5eb143544c2f222e8a5da7e2d23abcb38c0b60`（M8）；首版冻结增量：`d4feb186ed3b70c6fcac5400c76176ba35ad0656`。  
约束：仅修改 `eval/m9/`；不改 `src/`、`tests/`、项目门禁、配置或 `D:\Code\mini-buddy`；默认命令完全离线且不覆盖冻结的 [summary.json](results/summary.json)。

## 可复跑命令

```powershell
# 1. 严格类型检查（复用项目 tsconfig.json，含 node+electron 环境类型，无屏蔽）
pnpm exec tsc -p eval/m9/tsconfig.json --noEmit

# 2. 默认离线全量复跑（输出至 results/v2-offline.json，绝不调用真实服务）
node eval/m9/run.ts

# 3. 显式启用限量真实模型验证（本机 Magpie 127.0.0.1:3425/v1, deepseek/deepseek-flash, 最多 2 次任务）
node eval/m9/run.ts --live-magpie
```

## 一、首版（`d4feb18`）可复核性纠偏与拆解

1. **字节算术勘误与精确拆解**（直测请求体 `tools` / `input` JSON）：
   - 首版文字误把 `555 B × 10` 写成 `5555 B`；实测精确值为：Worker `tools` 数组 `4370 B`（6 工具）→ `4925 B`（7 工具，含 `history_read` 及数组逗号分隔），**边际差 `+555 B/请求 × 10 = +5550 B`**。
   - **Secretary 不受影响**：`SecretaryCoordinator` 已无条件设置 `enableHistoryRead: true`，因此 `fold_off` 与 `fold_on` 的 Secretary `tools` 均为 `9748 B`（13 工具，差 `0 B`）。
   - **首版 `secDiff = -15 B` 来源**：首版将条件名放进 `sessionId`（`fold_off` 8 字符 vs `fold_on` 7 字符），15 次秘书请求累计差 `-15 B`。v2 改用固定 `sessionId = "sec-m9-session"` 消除该噪音。
   - **其余字节差来源**：`v2-offline.json` 中 Worker 3 对交错实测 `tool = +5550 B`（3/3 恒定）、`input = -14782..-14781 B`（3 次折叠，约 `-4927 B/次`），净 Worker 差 **`-9232..-9231 B`**（`-6.70%`）；Secretary 偶现 `-2866 B` 差异来自两 Worker 完成先后导致先达通知中是否包含 `activeSameOriginRuns`，而非 schema。
2. **首版并发混杂与配对统计**：
   - `openSecretaryHost` 耦合了总量与子上限（`total=2/child=1` vs `total=3/child=2`），故该对照只能称为**调度配置对照**（非单 Agent 对多 Agent，亦非严格单改子上限）。v2 新增 `concurrency_fixed_total`：固定 `maxConcurrentRuns=3`，仅改 `maxChildConcurrentRuns`（`1` vs `2`）。
   - **配对差 vs 组中位数差示例**（`v2-offline.json` 实验 1A，5 对交错，`delay=60ms`）：
     - `child_cap_1` → `child_cap_2` 逐对差：`-330.35 / -283.93 / -491.48 / -127.89 / +224.77 ms`（**4 快 1 慢**）。
     - `medianOfPairedDiffs = -283.93 ms`，`diffOfGroupMedians = -235.98 ms`（早期一次未修正 `hr=9` 的首跑中二者甚至符号相反：`medOfDiffs = -107.12 ms` vs `diffOfMeds = +9.73 ms`！）。
   - **冻结 `d4feb18` 并发配对重算**（`summary.json`，`serial_w1 -> parallel_w2`）：`-566.04 / -168.24 / +134.90 / -62.99 / -106.71 ms`（4 快 1 慢，中位数差 `-106.71 ms`）。
   - **宿主调度配置对照**（`v2-offline.json` 实验 1B，3 对）：`-143.65 / -65.79 / -225.52 ms`（3 快 0 慢）。
3. **计时与指标边界**：
   - `elapsedMs` **不含**建临时目录、写源文件、SQLite/Runtime 初始化、网关绑定与清理（另记 `setupMs`）；**包含** `waitForInitialWorkersDispatched`（10ms 轮询）、`waitAndDriveApprovals`（15ms 轮询 + 3 个空闲 tick）、注入的 `simulatedWorkerDelayMs`（仅并发实验）与真实后端开销。
   - `workerOverlapMs` / `maxObservedWorkerOverlap` 测的是**本机回环网关上同时在途的 Worker HTTP 请求重叠**，不是 Run 状态重叠。
   - **用户干预与内部回流分离**：初始指令 `1`、计划内纠正 `1`、计划内审批 `1`、额外人工纠偏 `0`；内部子会话通知 `internalNoticeRuns` 单列统计，`m8LeakedNotices` 均为 `0`。
   - **限制声明**：19 个检测器自检与脚本化重复运行**均不是自主模型成功率**；序列化 UTF-8 字节绝不等同 token 或费用。

## 二、可证伪的折叠独有事实回读实验（`2R`）

- 在 `vendor_quotes.txt` 的 `[QUOTE_ITEMS_END]` 之后新增独有备忘段 `[MEMO_REF_START] po_reference=LAB-9482 [MEMO_REF_END]`（另有变体 `PO_REFERENCE = PRJ-6041-Z`，大写/空格/CRLF），不进入 `QUOTES_JSON`。
- 新增 5 个自检对照（总计 **19/19**：12 负 7 正）：缺 `po_reference` 判错、错/旧 `po_reference` 判错、**已折叠但零回读凭猜判错**（`recall_evidence_valid`）、合法 `history_read` 回读通过、合法 `file_read` 重读通过。
- **首跑真实契约失败记录**（保留原因）：首跑 `gateway.ts` 误传 `maxChars: 16000`，超出 `history_read` 的 `MAX_HISTORY_READ_MAX_CHARS = 12000` 校验上限，导致 `recall_fold_on_history_read` 与 `recall_variant_history_read` 重复报错（`hr=9`，最终超时/失败）。修正为 `maxChars: 12000` 并遇错即停后重跑通过。
- **v2 实测结果**（`v2-offline.json`，控网关不读真值）：

| 条件 | 通过 | 请求数 | Worker 字节 | 折叠后不可见 | 回读/重读 |
| --- | --- | --- | --- | --- | --- |
| `recall_fold_off` | true | 25 | 138450 | false | 0 / 0 |
| `recall_fold_on_history_read` | true | 26 (+1) | 153647 (**+15197 B**) | true | 1 / 0 |
| `recall_fold_on_file_read` | true | 26 (+1) | 152541 (**+14091 B**) | true | 0 / 1 |
| `recall_variant_history_read` | true | 26 | 146359 | true | 1 / 0 |

结论：**当后续步骤确实需要被折叠掉的独有事实时，一次回读或重读（额外 1 次请求 + 文档重回上下文 + `+555 B/请求` schema）会完全抵消甚至超过本任务上的折叠净节省**。注意：此结论属受控网关下的机制验证，非自主 LLM 策略。

## 三、限量真实模型验证（本机 Magpie，严格 2 次运行，零重试）

配置：`http://127.0.0.1:3425/v1`、`openai-responses`、`deepseek/deepseek-flash`、免密钥。  
新合成场景：`live_studio_net_audit`（自然中文提示，**不含内部工具名、委派数量、调用路径或答案**；使用泛化目录名 `eval-docs` / `eval-out`，未发送个人路径、源码或密钥；每轮硬限 `32` 请求 / `120s`）。  
公平性说明：`openSecretaryHost` 未暴露 `contextStrategy`，故沿用共享 `openRuntime + SecretaryCoordinator` 装配，仅切换 `contextStrategy`。完整脱敏记录见 [live-magpie.json](results/live-magpie.json)。

| 条件 | 业务交付/审批/M8 | `no_unexpected_failures` | 总判定 | 耗时 | 请求数 | 总字节 | 折叠请求 | `history_read`/`file_read` | 实返 `total_tokens` (in/out/cached) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `fold_on` | 全通过 | true (`errorTools=0`) | **pass** | 22972.95 ms | 18 | 527072 | 5 | 2 / 3 | 142910 (136765 / 6145 / 73344) |
| `fold_off` | 全通过 | **false (`errorTools=2`)** | **fail** | 32262.69 ms | 21 | 732806 | 0 | 0 / 5 | 197488 (189265 / 8223 / 93056) |

- 两次运行均返回完整官方 `usage` 字段（`requestsMissingUsage=0`），**未将字节换算为费用**。
- 两次运行中用户均仅做了初始指令 `1`、自然中文纠正 `1`、范围相符写审批 `1`（越界拒批 `0`、额外人工纠偏 `0`），内部通知 `2` 次，M8 `leakedNotices=0`。
- **不确定性与局限**：每条件仅 `n=1`，属于端到端可行性探针，**不代表稳定性或成功率**；模型自主选择只建了 1 个 Worker，`fold_off` 自愈了 2 次工具错误且多读了 2 次文件；本探针未单独逐请求抓包确认 `WK-5519` 在 `history_read` 前是否已离开当次视野（`checkDetails` 如实记为 `not_folded`），但 `foldedMarkerRequests=5` 与 `history_read=2` 已证明折叠真实触发且模型自主调用了回读。
- **独立边界验证**：`minimal_single_item`、`boundary_exact_thresholds`、`format_variant_mixed_case` 均通过（见 `v2-offline.json`）。

## 保留文件

- [summary.json](results/summary.json)：冻结的 `d4feb18` 首版证据（未修改）。
- [v2-offline.json](results/v2-offline.json)：复核后离线全量证据（含固定总量并发、折叠精确字节拆解、折叠回读证伪与边界变体）。
- [live-magpie.json](results/live-magpie.json)：限量真实模型探针脱敏证据（保留 `fold_off` 的 `errorTools=2` 失败项）。
