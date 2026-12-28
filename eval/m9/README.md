# M9 首个可运行增量：离线单因素任务对照

基线提交：`6f5eb143544c2f222e8a5da7e2d23abcb38c0b60`（M8 Windows 本地版已验收基线）。  
范围：仅在 `eval/m9/` 新增与产品代码解耦的最小评测脚本、全新合成资料、独立真值评判器和脱敏汇总结果。未修改 `src/`、`tests/`、`biome.json`、`tsconfig.json` 或 `package.json`。

## 一条命令复跑

```powershell
node eval/m9/run.ts
```

可选参数：

- `--no-write`：仅运行并打印结果，不覆盖 `eval/m9/results/summary.json`
- `--reps-concurrency <n>`：因素 1（并发）成对重复次数（默认 `5`）
- `--reps-folding <n>`：因素 2（上下文折叠）成对重复次数（默认 `3`）
- `--delay-ms <n>`：因素 1 的固定对称 Worker 请求延迟（默认 `60` ms；因素 2 恒为 `0` ms）

## 任务与独立真值设计

主线任务为**季度外设与云服务采购合规核对**（全新合成材料，不复用旧演示）：

1. 两份独立只读本地文档（每份约 `5.1–5.2 KB`，含大量无关行政/归档文字）：
   - `policy_memo.txt`：税率、固定运费、免运费阈值、升级审批阈值与排除品类。
   - `vendor_quotes.txt`：待审报价条目（含两项违禁品类）。
2. 途中仅一次真实用户纠正：把 `KBD-02` 数量从 `2` 改为 `3`。该纠正同时改变小计（`1420 -> 1680`）、税费（`113.60 -> 134.40`）、免运费判断（`45.00 -> 0.00`）、总价（`1578.60 -> 1814.40`）和升级审批标志（`false -> true`）。
3. 单次用户审批 `file_write` 落盘 `audit_report.json`，并附人工备注 `已核对单据与免运费条件，批准落盘（Q4-CHECK-01）`。
4. **反作弊与真值独立性**：
   - `eval/m9/gateway.ts` 仅读取本轮 HTTP `body.input` 中的工具返回和用户消息，不导入 `fixtures.ts` 或 `checker.ts`，不注入任何真值或预期答案。
   - `eval/m9/checker.ts` 直接从磁盘重读原始文件并用整数分独立计算真值，不依赖助手自报成功，也不绑定固定工具顺序。
   - 判定维度：`artifact_exists`、`no_unauthorized_writes`（含只读目录 SHA-256 未篡改）、`artifact_values_match`、`latest_correction_applied`、`approval_receipt_valid`（SQLite 审批回执 + 备注 + `tool_executions` 成功）、`m8_projection_clean`（`buildDesktopSnapshot` 区分真实用户干预、助手回复、已结算审批且零内部通知泄露）、`no_unexpected_failures`。

## 指标取舍与披露边界

- **选用（可直接观测）**：独立核验通过率、HTTP 请求数（秘书/Worker 拆分）、HTTP 请求/响应 UTF-8 序列化字节、`[folded_tool_result` 标记请求数、Worker 请求最大重叠度与重叠时长、端到端耗时（全样本 `min / median / max`）、工具成功/失败数、用户介入拆分（初始指令 1 + 纠正 1 + 审批 1 + 额外纠偏 0）、内部通知回流运行数（`inputKind="notice"`）、M8 投影分类计数。
- **拒绝 / 延后**：
  - **真实 Token 与费用**：离线合成 SSE 返回占位 `usage`（10/5），**序列化 UTF-8 字节绝不等同 token 或 API 账单**。
  - **自主规划与长程召回质量**：本机回环模型是确定性请求解析策略，无法代表真实 LLM 的决策和召回能力，留待后续真实模型评测。
  - **固定工具调用顺序匹配**：避免古德哈特效应，仅查外部事实与不变量。
  - **增量摘要压缩（LLM Compaction）质量**：本轮因素 2 仅验证确定性只读折叠 `read-only-fold-v1`。
  - **因素 1 延迟声明**：固定对称注入 `simulatedWorkerDelayMs=60` 仅用于稳定暴露调度重叠；耗时差反映槽位调度而非自主模型加速。

## 检测器正负对照与首跑记录

- 检测器自检：**14/14 通过**（9 个负对照 + 5 个等价格式正对照）：
  - 负对照覆盖：假完成（有文案无文件）、错值、旧纠正数量、未授权额外写入、缺少审批回执、错误审批备注、M8 泄露 `[SYSTEM_EVENT`、只读源文件被篡改、违禁条目混入。
  - 正对照覆盖：键重排+CRLF、货币/千分位字符串格式、条目数组倒序、紧凑 JSON+无关字段、助手回复极简（仅 `"ok"`）但磁盘与回执完全正确。
- **首跑失败与修正记录**（如实保留，未删样本）：
  1. 首次运行 `node eval/m9/run.ts` 因隔离工作树未安装依赖报错 `ERR_MODULE_NOT_FOUND: @earendil-works/pi-ai`；执行 `pnpm install --frozen-lockfile --prefer-offline`（497 包全部复用离线缓存，11.1s）后通过。
  2. 独立执行 `tsc --noEmit --ignoreConfig ... eval/m9/*.ts` 发现 `checker.ts` 与 `run.ts` 中模拟 `DesktopConfigView` 多写了不存在的 `noApiKey` 字段（且缺 `baseUrl`/`modelId`/`authMode`/`theme`）；修正后再次重跑以保持 `summary.json` 与代码一致。
  3. 编码阶段自查发现 `gateway.ts` 中初版误用 `body._res` 占位传参，在首次执行前已改为显式参数 `res`。

## 当前结果摘要与不确定性

完整脱敏原始数据见 `eval/m9/results/summary.json`（含全部逐次原始读数，未剔除慢样本）。

### 因素 1：Worker 并发上限（`openSecretaryHost`，`delay=60ms/Worker请求`，5 对交错）

| 条件 | 通过 | 耗时中位数 [min..max] | 请求数 | Worker 字节 | 最大重叠 / 重叠时长 | 内部通知 / M8 泄露 |
| --- | --- | --- | --- | --- | --- | --- |
| `serial_w1` (`maxConcurrent=2`, `maxWorkers=1`) | 5/5 | 1734.31 ms [1480.75..1963.23] | 25 | 128646 | 1 / 0 ms | 5 / 0 |
| `parallel_w2` (`maxConcurrent=3`, `maxWorkers=2`) | 5/5 | 1615.65 ms [1397.19..1671.32] | 25 | 128640 | 2 / 147.89 ms | 5 / 0 |

观察与不确定性：

- 调度机制稳定可复现：`serial_w1` 全部为 `overlap=1 (0ms)`，`parallel_w2` 全部达到 `overlap=2 (132.63..158.21ms)`，且两者均保留 1 个秘书主会话槽位。
- **端到端收益有限且受关键路径与本机抖动主导**：本批配对（`serial_w1 -> parallel_w2`）差值依次为 `-566.04 / -168.24 / +134.90 / -62.99 / -106.71 ms`（配对 3 并发反而慢于串行；前一批首跑中位数分别为 `1399.47` vs `1355.80 ms`）。原因在于纠正、汇总、审批与秘书核验属于串行关键路径，占总耗时主体。
- `parallel_w2` 的秘书请求字节略高（`activeSameOriginRuns` 在两 Worker 并行时进入先完成的通知载荷）。

### 因素 2：上下文只读折叠（`openRuntime + SecretaryCoordinator`，`delay=0ms`，3 对交错）

| 条件 | 通过 | 耗时中位数 [min..max] | 请求数 | Worker 字节 | 折叠请求数 | 内部通知 / M8 泄露 |
| --- | --- | --- | --- | --- | --- | --- |
| `fold_off` (`contextStrategy: false`) | 3/3 | 1109.33 ms [1067.43..1122.59] | 25 | 137877 | 0 | 5 / 0 |
| `fold_on` (`read-only-fold-v1`) | 3/3 | 1113.49 ms [1057.44..1150.83] | 25 | 128640 | 3 | 5 / 0 |

实测单次请求拆解与不确定性：

- 毛折叠收益：`vendor_quotes.txt`（`file_read` 返回 5391 字节）在 Worker-Q 后期 3 个请求被折叠，每轮减少约 `4929 B`，合计约 **`-14787 B`**。
- 伴随代价：`openRuntime` 启用 `contextStrategy` 时自动给 Worker 挂载 `history_read` 工具定义（`src/runtime/runtime.ts:shouldIncludeHistoryRead`），全部 10 次 Worker 请求各增加约 `555 B` schema，合计约 **`+5555 B`**。
- **确定性净收益**：`-14787 + 5555 = -9232 B`（本批中位数 `137877 -> 128640`，`-9237 B` / `-6.70%`）。
- **本地耗时不确定性（不夸大）**：两批实跑对比中，第一批 `fold_on` 比 `fold_off` 慢 `+130 ms`（`1036.56` vs `1166.56`），第二批仅差 `+4.16 ms`（`1109.33` vs `1113.49`，区间完全重叠，配对 1 甚至 `fold_on` 更快）。因此**本机零延迟耗时差处于系统抖动范围内**，不可据此宣称折叠带来显著 CPU 提速或回退。对于短任务（如 `minimal_single_item` 中 `folded=0`），`history_read` schema 是纯额外线缆字节开销；对于长文档多轮任务，折叠净收益才会扩大。

### 独立边界与格式变体验证（`openSecretaryHost`，`delay=0ms`）

- `minimal_single_item`（1 条目、无噪声、未触发免运费）：通过，`folded=0`。
- `boundary_exact_thresholds`（小计刚好等于 `shipping_waiver_min=1000.00`、总价刚好等于 `approval_required_over=1100.00`、CRLF、>11KB 文档）：通过，`folded=3`。
- `format_variant_mixed_case`（大写键、多余空格、倒序规则与条目、全角冒号纠正）：通过，`folded=3`。

## 剩余缺口（后续 M9 步骤）

- 尚未接入真实 LLM 评估自主拆分、指令遵循、折叠后调用 `history_read` 的真实召回率、以及真实 token/费用。
- 尚未覆盖故障注入（超时、网关 429/5xx、审批被拒、进程重启恢复）对照。
- 本轮未在 `src/host/secretary-host.ts` 暴露 `contextStrategy` 开关，故因素 2 直接通过 `openRuntime + SecretaryCoordinator` 装配对照；这是当前不改生产代码前提下的最小可行边界。
- 临时目录均按创建时记录的精确路径在 `finally` 中逐个清理；未提交临时 SQLite、个人数据或大日志。
