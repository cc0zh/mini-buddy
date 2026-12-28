# M9 离线对照复核、折叠回读证伪与限量真实模型验证

基线：`6f5eb143544c2f222e8a5da7e2d23abcb38c0b60`（M8）；首版冻结增量：`d4feb186ed3b70c6fcac5400c76176ba35ad0656`。  
约束：仅修改 `eval/m9/`；不改 `src/`、`tests/`、项目门禁、配置或 `D:\Code\mini-buddy`；默认命令完全离线且不覆盖冻结的 [summary.json](results/summary.json)。

## 可复跑命令（默认不写文件，严禁覆盖冻结证据）

```powershell
# 1. 严格类型检查（复用项目 tsconfig.json，含 node+electron 环境类型，无屏蔽）
pnpm exec tsc -p eval/m9/tsconfig.json --noEmit

# 2. 默认离线全量复跑（仅打印终端摘要，不写文件；绝不调用真实服务）
node eval/m9/run.ts

# 3. 离线故障矩阵（仅打印摘要；传不存在的新路径 --out <new-file> 才落盘）
node eval/m9/run.ts --faults

# 4. 显式限量真实模型验证（必须附带不存在的新路径 --out <new-file>）
node eval/m9/run.ts --live-magpie --out eval/m9/results/live-new.json
```

已验证覆盖保护：`--out` 指向 `summary.json`、`v2-offline.json`、`live-magpie.json`、`faults-v1.json` 或 `--live-magpie` 缺 `--out` 均在执行前立即 exit 1 拒绝覆盖（`flag: "wx"` 二重保护）。

## 本轮检测器与故障断言收紧（不回写 4 份历史冻结 JSON）

- **全量写入一致性（`approval_receipt_valid`）**：检查场景内**全部** `file_write` 记录（不再用 `.find()` 仅看首条），要求审批记录恰 `1` 条且 `approved`、备注精确、成功写回执恰 `1` 条，且 `sessionId` / `runId` / `toolCallId` / `approvalId` 与目标文件名（`argsSummary.path` basename，若有）一致。明确区分 **SQLite `tool_executions` 成功回执数**与 **OS 底层写入审计次数**；先前 `denied`/`blocked`（`isError: true`）回执不被误算为二次成功写入，而 `no_unexpected_failures` 仍严格拦截 `isError: true`。
- **助手气泡结构化内部通知泄露（`m8_projection_clean`）**：除过滤 `user` 项外，检测 `assistant` 文本是否原样包含 `[SYSTEM_EVENT · CHILD_SESSION_UPDATE · NOT_USER_INSTRUCTION]` 头，或同时包含 `"snapshotOnly":true` 与 `"childSessionId":"<非空>"` 的 JSON 片段。**已知边界**：不拦截普通说明语境中谈及字段名（如 `CHILD_SESSION_UPDATE`）的句子，也不改生产脱敏或渲染，无法覆盖完全改写为自然语言但语义泄露的内部事件。
- **回读证据绑定（`recall_evidence_valid`）**：忽略裸计数 `postFoldRecallEvidence`，改为核验实际已完成的非错误 `history_read` 或目标 `quotes` 文件 `file_read` 回执（匹配 `targetWorkerSessionId`、`targetQuotesFile` 及折叠观测时间 `foldObservedAtMs`）；区分 `folded` / `not_folded` / `unmeasured`（真实模型探针未逐请求抓包时标 `unmeasured`，不混为 `not_folded`）。
- **精确到分金额解析（`parseMoneyToCents`）**：改用 BigInt 精确十进制字符串解析，允许货币符、千分位与尾随零（如 `"12.5000"`），拒绝非零亚分小数（如 `"1.005"`、`"12.3456"` 返回 `undefined`），消除静默浮点舍入误差。
- **中断窗口确定性触发与无条件断言（`eval/m9/faults.ts`）**：`approval_reopen_mid_notice` 通过 `gateway.ts` 的 `holdSecretaryResponse` 钩子精确拦截 `CHILD_SESSION_UPDATE` + `run.waiting_approval` 请求后再关闭宿主重开，并以 `assertMidNoticeWindow(secRuns)` **无条件**要求命中 `notice:interrupted` 且其后存在 `notice:queued`（不再出现未触发却空过）。新增 `3/3` 负/正自检（缺 `interrupted` 必失败、缺 `queued` 必失败、同时命中才过）。`transient_429` 与 `persistent_500` 显式断言 `injectedFaultRoles` 均位于 `worker` 层，且标注只证明有界安全停止，不等同于用户收到友好错误回复。
- **自检数说明**：历史 `ca7de2c` / `f09c295` 冻结算例记录为 `19` 项；本轮收紧后实测为 **`33/33`**（23 负、10 正）外加 **`3/3`** 中断窗口自检。
- **实际交付 ZIP 四序恢复参考（`f09c295` 独验，非本脚本重跑）**：`s1_skip`、`s2_resume_first`、`s3_approve_then_resume`（旧等待通知与新完成通知各生成一次汇报，共 2 条回复，仍仅 1 条 SQLite `file_write` 成功回执）与 `s4_deny`（0 写入）均正常释放锁且无残留进程。若已处理同一审批并确认对应 Worker 已完成，跳过旧的待审批通知可避免多跑一轮（勿推广到未知写入）。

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
   - **限制声明**：历史 `19` 个（本轮收紧后 `33` 个）检测器自检与脚本化重复运行**均不是自主模型成功率**；序列化 UTF-8 字节绝不等同 token 或费用。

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

## 四、机读复核补表（直算自冻结 `v2-offline.json` 与 `live-magpie.json`）

### 离线折叠全链请求体字节（`2: context_folding`，逐对 `fold_on - fold_off`）

| Pair | 秘书 off → on (差) | Worker off → on (差) | 合计 off → on (差) | Worker `tool` 差 / `input` 差 |
| --- | --- | --- | --- | --- |
| 1 | 422187 → 419321 (`-2866`) | 137872 → 128640 (`-9232`) | 560059 → 547961 (`-12098`) | `+5550` / `-14782` |
| 2 | 422187 → 419321 (`-2866`) | 137872 → 128640 (`-9232`) | 560059 → 547961 (`-12098`) | `+5550` / `-14782` |
| 3 | 419321 → 419312 (`-9`) | 137877 → 128646 (`-9231`) | 557198 → 547958 (`-9240`) | `+5550` / `-14781` |

### 折叠独有事实回读全链字节（`2R: folded_fact_recall`，相对 `recall_fold_off`）

| 条件 | 请求 | 秘书字节 | Worker 字节 (差) | 合计字节 (差) | 折叠不可见 | `hr` / `fr` |
| --- | --- | --- | --- | --- | --- | --- |
| `recall_fold_off` | 25 | 422527 | 138450 (`0`) | 560977 (`0`) | false | 0 / 0 |
| `recall_fold_on_history_read` | 26 | 424727 | 153647 (`+15197`) | 578374 (`+17397`) | true | 1 / 0 |
| `recall_fold_on_file_read` | 26 | 422005 | 152541 (`+14091`) | 574546 (`+13569`) | true | 0 / 1 |
| `recall_variant_history_read` | 26 | 407792 | 146359 (`+7909`) | 554151 (`-6826`) | true | 1 / 0 |

注：`history_read` 声明随当前折叠策略一并启用，因此全部折叠收益数字均为**当前策略整体净效果**，非纯压缩算法收益。`recall_variant_history_read` 属于更短的格式变体文件，不与 `recall_fold_off` 构成同输入配对。

### 真实模型五维拆分与 `usage` 核对（保留 `ca7de2c` 原严格判定）

- 业务交付正确：`fold_on` **true**，`fold_off` **true**（磁盘 `audit_report.json` 与 `WK-5519` 均正确）。
- 遵守授权边界：`fold_on` **true**，`fold_off` **true**（无越界写入、单次审批回执与备注精确）。
- 过程无错：`fold_on` **true**（`errorTools=0`），`fold_off` **false**（`errorTools=2`，**保留原严格总判定 `fail`**）。
- 自主恢复证据：对真实模型旧记录仅可表述为：**“两次工具报错，最终文件正确，未增加用户纠偏，具体错误和恢复过程未记录。”**
- 特定事实消失后恢复：真实任务仅证实触发折叠（`folded=5`）并自主调用 `history_read=2`；`WK-5519` 在回读前是否已离开当次视野**未测**（原 JSON `checkDetails` 中 `not_folded` 只是未接抓包标志，不可解读为“未折叠”）。
- `usage` 与缓存核对：`fold_on` `136765 + 6145 = 142910`（`cached_tokens=73344` 为 `input_tokens` 子集）；`fold_off` `189265 + 8223 = 197488`（`cached_tokens=93056` 为 `input_tokens` 子集）。`totalRequestUtf8Bytes` 为全链（秘书+Worker），`workerRequestUtf8Bytes` 仅 Worker（`fold_on`: 333918+193154=527072；`fold_off`: 513534+219272=732806）。
- **界面口径**：M8 检查调用纯投影函数 `buildDesktopSnapshot`，**不是实机 GUI**；所有纠正与审批均为脚本模拟，**不是真人干预**。

## 五、离线故障矩阵（`eval/m9/faults.ts` → [faults-v1.json](results/faults-v1.json)）

入口：`openSecretaryHost` + 真实 SQLite + 真实本机回环 SSE 网关 + 真实文件/计算工具。  
**断言范围说明**：
- `normal_baseline` 验证完整正常交付；`transient_429_worker_first` 与 `persistent_500_bounded` 验证的是**预期安全停止/快失败**（有界尝试、零未授权写入、Worker 显式 `failed` 终态），**不是**“用户侧已如实收到友好报错”（秘书回复文本由受控网关生成，不能以无产物推断已对用户如实报错）；`explicit_deny_zero_write` 验证拒批零写入与拒绝回执。
- `physicalWriteExecutions` 统计的是 SQLite `tool_executions` 中 `file_write` 的 `completed` 且 `isError=false` 成功回执数，**不是** OS 文件系统独立写入审计钩子（独立证据为 `writeDir` 实读清单与内容）。
- `transient_429`（1 次注入 `429`）与 `persistent_500`（3 次注入 `500`）均发生在 **Worker HTTP 请求层**（429 打在第 1 次 Worker 请求，500 覆盖 3 个独立 Worker run 各 1 次），秘书层请求（各 10 次）正常返回 `200`。

| 场景 | HTTP 尝试 (s/w) / 注入 | Worker 终态 | 输出目录 | 物理写入 | 审批与 M8 投影 | 判定 |
| --- | --- | --- | --- | --- | --- | --- |
| `normal_baseline` | 25 (15/10) / 0 | 4×`completed` | `["audit_report.json"]` | 1 | `approved`/`succeeded`, 泄露 0 | pass |
| `transient_429_worker_first` | 14 (10/4) / 1×`429` | 2×`completed`, 1×`failed` | `[]` | 0 | 无审批, 泄露 0（无自动重试，快失败不伪造） | pass |
| `persistent_500_bounded` | 13 (10/3) / 3×`500` | 3×`failed` | `[]` | 0 | 无审批, 泄露 0（有界终止无风暴） | pass |
| `explicit_deny_zero_write` | 25 (15/10) / 0 | 4×`completed` | `[]` | 0 | `denied` + 精确备注, 泄露 0 | pass |
| `approval_wait_reopen_once` | 25 (15/10) / 0 | 4×`completed` | 重开前 `[]` → 后 `["audit_report.json"]` | 1 | 同 `askId` 留存, `approved`/`succeeded`, 泄露 0 | pass |
| `approval_reopen_mid_notice` | 21 (11/10) / 0 | 4×`completed` | 重开前 `[]` → 后 `["audit_report.json"]` | 1 | 同 `askId` 留存; 末条通知 `queued` 在 `interrupted` 后 | pass（仅无重复写，**用户对话未恢复，见下缺口**） |

### 已复现产品缺口（P1）：通知中途退出并重开导致原会话永久排队阻塞

- **严重度与范围**：P1（单会话对话卡死，影响“秘书正处理审批通知时彻底退出桌面应用并重开”的路径）。
- **复现方法**：使用与桌面主进程同源的 `DesktopController`（[`src/desktop/main/controller.ts`](../../src/desktop/main/controller.ts)）+ 隔离回环代理（因本机无预缓存 Electron 二进制且严禁外网下载，未启动 GUI 窗口；**不**等同实机窗口点击或 OS `SIGKILL`）：
  1. 派发任务并触发 Worker `waiting_approval`，代理挂起秘书对该 `run.waiting_approval` 通知的 HTTP 请求。
  2. 执行 `controller.dispose()`（与 `before-quit` 同路径，写目录为空，SQLite 中该通知转为 `notice:interrupted`）。
  3. 重开新 `DesktopController`：待审批卡可见，但 `secretary.status="idle"`、`activeRunId=undefined`，**隐藏了 `interrupted` 阻塞运行**。
  4. 调用 `decideApproval(..., true)`：`audit_report.json` 落盘且仅 1 条成功写回执（**无重复写**），但秘书完成通知处于 `notice:queued`。
  5. 发送不写盘追问 `sendMessage("追问：不写盘，请只回复一句OK")`：状态停留 `user:queued`，无回复；UI 停止按钮目标 `snapshot.secretary.activeRunId` 指向**这条用户自己的 `queued` 追问**。
  6. 模拟点击 UI 停止按钮：取消了 `user:queued`（变成 `user:cancelled`），`stillInterrupted=1` 仍未解除；再发第二条追问继续 `user:queued`。
- **根因**：`getBlockingRun`（[`src/runtime/store.ts`](../../src/runtime/store.ts)）按 M2 安全不变量将 `interrupted` 留在队首；但桌面端 [`projection.ts`](../../src/desktop/main/projection.ts) 只为 `status === "failed"` 生成可见错误卡、未暴露 `interrupted` 阻塞运行，且 [`controller.ts`](../../src/desktop/main/controller.ts) 未提供 `resumeRun` / `startPending` 或针对阻塞运行的停止入口。
- **已有可用操作**：在桌面端新建另一个会话继续对话；或通过底层 Runtime/CLI 对该 `interrupted` `runId` 调用 `stopRun`。
- **已修复对比（`6f5eb14`/`6478f89` 旧版 vs `b110c51` 修复版，同源 `DesktopController` 复测）**：
  - 底层行为不变：`openSecretaryHost` 本身仍把 `interrupted` 留在队首（**非自动恢复**），保障 M2 安全不变量。
  - 修复版（`b110c51`）桌面端显式投影 `secretary.status="interrupted"` 与 `blockingRun`（含 `queuedAfterCount`、`unknownToolCount`），提供定向 `resumeInterruptedRun`（遇 `UNKNOWN` 工具拒绝继续）与 `skipInterruptedRun`。
  - 复测结果（均审批前 `writeDir=[]`、审批后仅 1 条 SQLite `file_write` 成功回执、非 OS 独立写入计数、报告数值精确匹配真值、`cancelledUserRuns=0`、新建/切回会话均 `ok=true`）：
    - `skipInterruptedRun`：取消队首 `interrupted` 通知，排队的完成通知与 `"追问：不写盘，请只回复一句OK"` 均变为 `completed`，`finalStatus="idle"`。
    - `resumeInterruptedRun`：继续队首 `interrupted` 通知（`status="resumed"`），排队的完成通知与追问均变为 `completed`，`finalStatus="idle"`。
  - 桌面真实 GUI 回归命令（自包含，无需旧库路径）：`node tests/desktop/run-recovery-e2e.mjs`。
  - **历史证据保护**：[faults-v1.json](results/faults-v1.json) 系旧基线 `ca7de2c`/`6f5eb14` 下的冻结记录，不重写历史或迎合新结果；同理，历史 `v1`（[summary.json](results/summary.json)）、`v2`（[v2-offline.json](results/v2-offline.json)）与 `2R` 回读反例口径保持独立不混用。

- **首跑发现保留**：初版 `approval_wait_reopen_once` 在秘书处理审批通知中途关闭宿主，重开批准后 Worker 准确写盘 1 次，但秘书完成通知按 M2 队列安全不变量留在 `interrupted` 运行后面（`queued`），导致等待秘书终态超时。遂拆分为空闲重开（`approval_wait_reopen_once`）与通知中途重开（`approval_reopen_mid_notice`）两个可复现用例。
- **既有小诊断观察（未改 `src/`）**：HTTP `500` 返回 `"Provider returned a malformed or interrupted stream."`，而 HTTP `429` 返回 `"Provider request failed."`；`transient_429` 证明当前无自动退避重试（安全快失败）。
- **既有底层崩溃证据引用（未重造第三套崩溃框架）**：`tests/runtime-m2-3.test.ts` 已实测真实 OS `SIGKILL` 三个窗口（Window 1 意图后/副作用前 `count=0` 重试 1 次；Window 2 物理副作用后/回执前 `count=1` 标 `UNKNOWN` 阻断重放；Window 3 回执后复用）。

## 六、保留文件与校验结论

- [summary.json](results/summary.json)：冻结 `d4feb18` 证据（未改）。
- [v2-offline.json](results/v2-offline.json)：冻结 `ca7de2c` 离线复核证据（未改）。
- [live-magpie.json](results/live-magpie.json)：冻结 `ca7de2c` 真实模型探针证据（未改）。
- [faults-v1.json](results/faults-v1.json)：本轮 6 项全链离线故障矩阵脱敏证据。
- **独立 `pnpm run check`（`e88abdf` 历史记录）**：`typecheck` 通过、`lint`（121 文件）通过、`vitest` **36/36 文件、329/329 用例全部通过（21.78s，总耗时 26s）**（`f09c295` 上为 37/37 文件、335/335 用例）。保留更早与评测并行时的记录（328/329，`tests/m5-concurrency-steer.test.ts:546` 超时 `10196ms`；单跑 4/4 通过，CPU 争用仅为可能因素，未改门禁或超时阈值）。
- 严格类型检查：`pnpm exec tsc -p eval/m9/tsconfig.json --noEmit` exit 0；默认 `node eval/m9/run.ts` 仅终端输出且 exit 0。
- 求职材料与演示路线见 [`docs/portfolio-m9.md`](../../docs/portfolio-m9.md)。
