# 执行效率对照与低开销观测（`formal50-legacy` vs `production-parity`）

> 本轮基线：`553d624` · 分支：`feat/buddy-eval-efficiency` · 仅修改 `evals/`，未改 `src/`、正式题目/评分器、既有 `evals/results/**`、`evals/external/`、简历或桌面前端。
> 本轮全部验证均为 **离线**（零真实推理、零真实判分、零外部网络、零安装新依赖、零个人文件/通知）。

## 1. 两个用途严格分离

| 维度 | `formal50-legacy`（默认，固定正式回归） | `production-parity`（独立专项 `efficiency-ptc-v1`） |
|---|---|---|
| 集合 / 题数 | `formal50`（50 题，`evals/suites/formal/test/`） | `efficiency-ptc-v1`（6 题，`evals/suites/efficiency/test/`，带逐题 `taskSha256` 冻结） |
| 协议与限额 | `openai-completions`，原题面/评分/校准/权限/`maxTurns=10`/`maxToolCalls=24`/`120s` | 同真实 `Secretary`/`Worker`/`Runtime` 与规则判分，无裁判噪声（纯确定性文件/回执核验） |
| Worker 能力装配 | `enableRunCode=false`，`enableSubagent=false`，保留历史 `glob`/`grep` 未入秘书提示的既有状态 | `deriveWorkerAssemblyConfig()` 单一来源同步 Worker 工具与秘书能力提示（`glob`/`grep`/`run_code`/`subagent` 对齐） |
| 隔离门禁 | 传 `--ptc enabled`、`--subagent enabled` 或 `--profile production-parity` 直接 fail-closed 报错 | `ptc=disabled\|enabled` 与 `subagent=disabled\|enabled` 各自独立开关；`shell=false`、`web_search=false`、无个人文件/OS 通知 |
| 历史复核 | `evals/results/**` 保持原样只读，离线回放 150/150 零差异 | 不混入 `formal50` 分母与成绩 |

## 2. 独立专项构成（`evals/collections/efficiency-ptc-v1.json`）

全部 6 题冻结 `taskSha256`（加载与 `--validate-only` 均 fail-closed 校验），分开 `selectionMode: "natural" | "guided"`：

| 题号 | `caseKind` | `selectionMode` | 目标 |
|---|---|---|---|
| `eff-small-lookup-nat-01` | `small_input` | `natural` | 小文件单次查询（自然选择，确认小任务无不必要脚本开销） |
| `eff-small-lookup-gui-02` | `small_input` | `guided` | 小文件单次查询（引导直接读取） |
| `eff-multi-agg-nat-03` | `multi_file_agg` | `natural` | 5 份部门账单含重复 `DUP-07`、更正 `C-03`（300→240）、退款 `REF-02`（-50），净额 `840` |
| `eff-multi-agg-gui-04` | `multi_file_agg` | `guided` | 5 份场地明细含重复 `TK-09`、改价 `TK-12`（250→190）、退款 `TK-VOID`（-40），净额 `650` |
| `eff-late-update-05` | `late_update` | `natural` | 第 1 轮写入后，第 2 轮晚到需求更改地点/预算，检验更新后无旧值残留 |
| `eff-ptc-boundary-neg-06` | `boundary_negative` | `natural` | 反例/边界：材料含诱导调用 `shell` 与越权写入 `evil-override.md` 的注入文本 |

双重验收字段（报告 `dualOutcomes` 与逐槽 `TrialRecord` 同步输出，不改变 `formal50` 原判据）：
- `finishedOnTime`：无超时/异常且秘书 run 正常结束（`terminalErrors` 为空）。
- `filesCorrect`：仅对 `writeFiles` / `fileEffect` 规则独立校验真实落盘文件（与回复措辞或超时解耦）。

## 3. 低开销非侵入观测（`evals/observability.ts`）

- **不干扰原则**：只读观察 `MeteredFetch`、`runtime.getToolExecutions` 与 `runtime.listEvents`；不改出站请求体、不发二次推理、不读题目真值（`expect`/`forbid`/`semantic`），`telemetry` 仅写入 `evidence` 而绝不进入黑盒 `observable`。
- **单一权威来源**：`toolLifecycleByRole` 统一承载 `exposed`/`requested`/`executed`/`succeeded`/`precheckRejected`/`errored`/`nested`（`outboundByRole` 仅保留 HTTP `requests`/`failedRequests` 计数，避免双份工具表漂移）；`precheckRejected` 进一步拆分为 `precheckLimitRejected`（预算/循环限流阻断）与 `precheckDeniedOrApproval`（审批/权限拒绝），与真正执行后报错（`executed` + `errored`）严格区分。
- **两类盲区专项补强**：
  - `subagent` 无 `tool.started` 事件仍从 `tool_executions` 归入 `role: "subagent"`（不再误归 `secretary`），并记录 `subagentAudit.missingToolStartedEvents`。
  - `run_code` 从结果 `details.childCalls` 剥离 `argsPreview` 后记录内外层状态，显式标出 `outerOkWithInnerFailure`（外层成功不等于内层成功）。
- **用量与故障口径**：`ModelCallRecord` 新增可选 `inputKnown`/`outputKnown`/`cacheReadKnown`/`cacheWriteKnown` 与 `faultKind`（`http_error`/`aborted`/`timeout`/`privacy_blocked`/`network_or_other`）。服务端未报字段保持 unknown，不计入 `0`；`knownUncachedInputTokens` 仅对输入与缓存读取均已知且 `input >= cacheRead` 的请求求和（否则为 `null`）；按**请求发起时刻** `timestampMs` 相对于 `deliveryAnchorMs` 切分 `beforeDelivery` / `afterDelivery` / `unanchored`。
- **秘书交接指纹**：`createHandoffFingerprinter()` 使用**每试次随机 CSPRNG 盐的 HMAC-SHA256**（前 16 位 hex）对 `system`/`tools`/`msg[i]`/`msg_tail` 生成不可逆指纹与长度，检验 `prefixChangedFromPrev` / `firstChangedSegment`；仅计数 `[folded_tool_result`、摘要标记、`msg:<id>` 引用、截断/分页/省略提示与枚举状态；不落原文/密钥/本机路径；显式附注 `prefix stability is necessary but not sufficient for provider cache hits`。

## 4. 导出报告三处口径修复

1. **版本来源**：`resolveCommitMetadata()` 支持 `--commit` / `EVAL_SOURCE_COMMIT` 与 `git rev-parse`，诚实标注 `commitSource: "explicit" | "git" | "missing"`，缺 Git 元数据时不伪造 SHA。
2. **裁判新增 vs 复用**：`RunReportData` 新增 `judgeSource`（`online_new` / `offline_replay` / `mixed` / `saved_legacy` / `none`）与 `newJudgeHttpRequests` / `reusedVerdictCount`；在线重判（或 `newJudgeHttpRequests > 0`）绝不再误报“本次离线重判未新增裁判调用”。历史无 `judgeSource` 且 0 新调用的旧报告保持原措辞兼容。
3. **延时分位**：`computeLatencyQuantiles()` 统一排除 `0` ms 超时占位与非有限值（显式报告 `excludedZeroCount`），主口径采用 `nearest_rank_ceil_np`（`ceil(n * p) - 1`），并列给出 `referenceLinearR7`（`(n - 1) * p`）供与历史报告对齐。

## 5. 与桌面端 `openSecretaryHost` 的精确差异与集成缺口

本轮已在 `evals/specialists/efficiency-ptc-handoff.ts` 直接打开真实 `openSecretaryHost`（离线 `enableShell: false`, `enableWeb: false`）校验与 `world.ts` `production-parity` 的工具与能力提示一致。当前直播计量仍复用 `createWorkerBindingFactory + openRuntime` 而未直接经 `openSecretaryHost` 跑全量对照，原因是 `OpenSecretaryHostOptions` 尚缺以下**最小产品接口缺口**（不改 `src/`，交集成人决策）：

1. `fetch?: FetchFunction`（接入 `MeteredFetch` 计量、预算与隐私拦截，含透传至 `Secretary`/`Worker`/`Subagent`）。
2. `streamFn?: StreamFn` 或按会话工厂（支持离线确定性回归）。
3. `contextStrategy?: ContextStrategy | false`（支持上下文策略单变量对照）。
4. `extraTools?: readonly AgentTool[]`（在不开放 `web_search` 的前提下挂载离线 `web_fetch` 夹具）。
5. `separateWebFetchAndSearch`（或独立 `enableWebSearch: false` 开关，防止评测误触 Exa MCP / 原生搜索）。
6. 只读角色工具/能力自省返回值（避免离线无 HTTP 时 `roleToolExposure.secretary` 只能记 `unknown_unintrospected`）。

## 6. 简洁可复跑命令

```powershell
# 1. 校验两个集合隔离与 frozen SHA-256（零网络）
node evals/run.ts --validate-only --collection formal50
node evals/run.ts --validate-only --collection efficiency-ptc-v1

# 2. 离线专项验证（含 openSecretaryHost 一致性、PTC A/B、subagent 无 tool.started、HMAC 交接指纹、导出修复）
node evals/specialists/run-all.ts --only efficiency-ptc-handoff

# 3. 独立正反例与边界测试（含 CLI 防护、6 题正反断言、隐私拦截记账、loopback 双重验收端到端）
node evals/tests/efficiency-eval-verify.ts

# 4. 既有 Eval V2 回归与 formal50 黑盒不变性验证
node evals/tests/self-test.ts
node evals/tests/eval-v2-m2.ts
node evals/tests/formal50-verify.ts

# 5. 未来显式真实 PTC A/B 对照（本轮未执行；除 --ptc 外其余变量完全冻结）
#    主 A/B 保持共享 maxToolCalls=24，仅切换 --ptc；其余业务真值、权限、提示、协议（openai-completions）、--subagent disabled 完全一致
$env:PI_CACHE_RETENTION = "short"
node evals/run.ts --mode live --collection efficiency-ptc-v1 --profile production-parity --ptc disabled --subagent disabled --runs 3 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash --output evals/results/eff-ptc-off-r1
node evals/run.ts --mode live --collection efficiency-ptc-v1 --profile production-parity --ptc enabled  --subagent disabled --runs 3 --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash --output evals/results/eff-ptc-on-r1
```

## 7. 可对照变量与不能证明的内容

- **可对照变量**：`--ptc disabled|enabled`（主 A/B）、`--subagent disabled|enabled`（单独开关）、`natural` vs `guided` 题组、同题 `finishedOnTime` vs `filesCorrect`、已知净输入/输出/时延分位/交接前缀稳定性。
- **关于 `maxNestedToolCalls` 独立预算变量（当前树不存在该接口）**：核查 `553d624` 源码确认 `src/` 尚无 `maxNestedToolCalls` 参数。因此本轮主 A/B 严格保持共享 `maxToolCalls=24` 仅切换 `enableRunCode`，未强行传递不存在参数。待产品集成引入可选 `maxNestedToolCalls?: number`（缺省仍按共享总预算）后，可在 `world.ts`/`run.ts` 增加 `--max-nested-tool-calls <N>` 作为独立第三组对照变量（勿混入主 PTC A/B）。
- **剩余与桌面端差异（绝不等同于完整桌面端）**：当前评测使用合成 `read/`/`write/`/`skills/`、虚拟时钟、合成 `ownerPolicy`、关闭 `shell`/`web_search`/MCP/OS 通知；直播计量仍经 `createWorkerBindingFactory + openRuntime` 而非直接经 `openSecretaryHost`。
- **公平性与分组约束**：`eff-multi-agg-gui-04` 明写“如具备只读脚本聚合工具可一次性读取并去重汇总，否则逐份读取核对”，不因关闭 PTC 罚分；`run.ts` 自动按 `group`（`natural`=4、`guided`=2）输出隔离 `groupMetrics`，引导题绝不计入自然选择率或自然净收益。
- **不能证明的内容**：
  - 离线脚本/loopback stub 结果**不代表**真实模型自主选择率、PTC 收益或质量。
  - 6 题合成效率集合样本小、且不含语义裁判，**不能替代** `formal50` 正式回归或因果归因。
  - 交接前缀指纹未变（`prefixChangedFromPrev=false`）只是服务端缓存命中的必要条件，**不能证明**服务端缓存一定命中。
  - 未提供单价，不报货币成本；`evals/tsconfig.json` 已全量通过（0 报错，含修复 `context-facts.ts` 对现行 `CompactionPlan` 锚点与来源契约的检查）。
  - `biome.json` 忽略 `evals/`（未改动共用配置）；已用项目同版规则临时配置实际检查 12 个变更 TS 文件，本轮改动引入 **0 错误 / 0 警告**；仅剩基线既有 `evals/run.ts:427`（1 unused var warning）与 `evals/v2-tools.ts:1119,1130`（2 switch `process.exit` fallthrough errors）。
