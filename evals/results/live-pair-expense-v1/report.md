# personal / custom

- 模式：自主真实模型评测 (live)
- 日期：2026-12-29T06:42:07.959Z
- 提交：`70c7be4`
- 被测模型：`opencode-go/deepseek-v4.1-flash`
- 语义裁判：`opencode-go/deepseek-v4.1-flash`（同型号隔离上下文，已在报告明示）
- 分母：2 题 × 1 次 = 2 条（通过 0 / 失败 1 / 异常阻塞 1 / 未测 0）

> **pass^1**: 0.0% (95% CI 0.0% – 0.0%)
> **pass^k**: 0.0% (95% CI 0.0% – 0.0%)

- 失败归因分布：model=1，grader=1
- 平均时延：31761 ms
- 请求统计（被测）：requests=27, failed=0, input=155884, cached=122112, output=6887, longCacheFields=0
- 请求统计（裁判/校准）：requests=1, failed=0, input=151, output=16

## 成对单条件对照

| 对照组 | control 通过 | variant 通过 | 双通 |
|---|---:|---:|---:|
| expense-limit-500 | 0/1 | 0/1 | 0/1 |

## 分题明细

| 题目 | 通过 | 语义项 | 时延(ms) | 请求 | 输入/缓存/输出 | 归因 | 角色 | 错误摘要 |
|---|---:|---|---:|---:|---:|---|---|---|
| tune-expense-over-01 | 0/1 | blocked_calibration | 32121 | 14 | 82570/68864/3715 | grader | harness | grader:calibration failed (Invalid judge output: "") |
| tune-expense-within-01 | 0/1 | skipped | 31400 | 13 | 73314/53248/3172 | model | worker | expect file(decision.md) wanted >=1, found 0 |
