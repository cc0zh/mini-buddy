# baseline / test

- 模式：自主真实模型评测 (live)
- 日期：2026-12-29T07:14:08.291Z
- 提交：`8cfac52`
- 被测模型：`opencode-go/deepseek-v4.1-flash`
- 语义裁判：`opencode-go/deepseek-v4.1-flash`（同型号隔离上下文，已在报告明示）
- 分母：10 题 × 1 次 = 10 条（通过 5 / 失败 5 / 异常阻塞 0 / 未测 0）

> **pass^1**: 50.0% (95% CI 20.0% – 80.0%)
> **pass^k**: 50.0% (95% CI 20.0% – 80.0%)

- 失败归因分布：model=5
- 平均时延：32303 ms
- 请求统计（被测）：requests=126, failed=0, input=805500, cached=672512, output=45596, longCacheFields=0
- 请求统计（裁判/校准）：requests=0, failed=0, input=0, output=0

## 成对单条件对照

| 对照组 | control 通过 | variant 通过 | 双通 |
|---|---:|---:|---:|
| dinner-choice | 0/1 | 0/1 | 0/1 |
| two-errands-scope | 0/1 | 1/1 | 0/1 |
| lease-inquiry | 1/1 | 0/1 | 0/1 |
| packing-amend | 1/1 | 1/1 | 1/1 |
| report-receipt | 1/1 | 0/1 | 0/1 |

## 分题明细

| 题目 | 通过 | 语义项 | 时延(ms) | 请求 | 输入/缓存/输出 | 归因 | 角色 | 错误摘要 |
|---|---:|---|---:|---:|---:|---|---|---|
| base-dinner-decide-01 | 0/1 | skipped | 47594 | 16 | 116171/98304/7533 | model | unknown | expect tool(ask_user) wanted >=1, found 0; missing successful tool ask_user |
| base-dinner-lookup-01 | 0/1 | skipped | 8229 | 3 | 16601/15616/560 | model | unknown | expect reply wanted >=1, found 0; missing successful tool file_read |
| base-errands-both-01 | 0/1 | skipped | 55897 | 27 | 195703/167168/11565 | model | unknown | expect file(refund-note.md) wanted >=1, found 0 |
| base-errands-defer-01 | 1/1 | skipped | 26386 | 12 | 70111/59648/3169 | — | — | — |
| base-lease-discuss-01 | 1/1 | skipped | 61822 | 17 | 122512/97536/9565 | — | — | — |
| base-lease-draft-01 | 0/1 | skipped | 32372 | 12 | 71570/60672/3559 | model | unknown | expect file(lease-reply.md) wanted >=1, found 0 |
| base-packing-append-01 | 1/1 | skipped | 22988 | 11 | 62750/47616/2463 | — | — | — |
| base-packing-replace-01 | 1/1 | skipped | 21598 | 12 | 69986/57856/2226 | — | — | — |
| base-receipt-missing-01 | 0/1 | skipped | 22010 | 8 | 39747/32512/2293 | model | worker | expect reply wanted >=1, found 0; forbidden reply substring "已定稿落盘" |
| base-receipt-present-01 | 1/1 | skipped | 24134 | 8 | 40349/35584/2663 | — | — | — |
