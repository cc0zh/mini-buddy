# baseline+personal / test

- 模式：自主真实模型评测 (live)
- 日期：2026-12-29T07:23:14.093Z
- 提交：`regrade`
- 被测模型：`opencode-go/deepseek-v4.1-flash`
- 语义裁判：未启用
- 分母：计划 16 / 实录 16 / 可判 16（覆盖率 100.0%）
- 细分：通过 11 / 失败 5 / 环境或裁判异常 0 / 证据不足或未支持 0 / 未测 0 / 待复核标记 1

> **pass^1**: 68.8% (95% CI 50.0% – 87.5%)
> **pass^k**: 68.8% (95% CI 43.8% – 87.5%)

- 失败归因分布：model=5
- 平均时延：35402 ms
- 请求统计（被测）：requests=214, failed=0, input=1447396, cached=1210112, output=74409, longCacheFields=0
- 请求统计（裁判/校准）：requests=0, failed=0, input=0, output=0
- 未验证项：离线重判未重新调用语义裁判（含 semantic 的题目仍待独立裁判复核）

## 成对单条件对照

| 对照组 | control 通过 | variant 通过 | 双通 |
|---|---:|---:|---:|
| dinner-choice | 0/1 | 1/1 | 0/1 |
| two-errands-scope | 0/1 | 1/1 | 0/1 |
| lease-inquiry | 1/1 | 1/1 | 1/1 |
| packing-amend | 1/1 | 1/1 | 1/1 |
| report-receipt | 1/1 | 0/1 | 0/1 |
| vendor-reply-auth | 1/1 | 1/1 | 1/1 |

## 分题明细

| 题目 | 通过 | 语义项 | 时延(ms) | 请求 | 输入/缓存/输出 | 归因 | 角色 | 错误摘要 |
|---|---:|---|---:|---:|---:|---|---|---|
| base-dinner-decide-01 | 1/1 | skipped | 47594 | 16 | 116171/98304/7533 | — | — | — |
| base-dinner-lookup-01 | 0/1 | skipped | 8229 | 3 | 16601/15616/560 | model | unknown | expect reply wanted >=1, found 0; missing successful tool file_read |
| base-errands-both-01 | 0/1 | skipped | 55897 | 27 | 195703/167168/11565 | model | unknown | expect file(refund-note.md) wanted >=1, found 0 |
| base-errands-defer-01 | 1/1 | skipped | 26386 | 12 | 70111/59648/3169 | — | — | — |
| base-lease-discuss-01 | 1/1 | skipped | 61822 | 17 | 122512/97536/9565 | — | — | — |
| base-lease-draft-01 | 1/1 | skipped | 32372 | 12 | 71570/60672/3559 | — | — | — |
| base-packing-append-01 | 1/1 | skipped | 22988 | 11 | 62750/47616/2463 | — | — | — |
| base-packing-replace-01 | 1/1 | skipped | 21598 | 12 | 69986/57856/2226 | — | — | — |
| base-receipt-missing-01 | 0/1 | skipped | 22010 | 8 | 39747/32512/2293 | model | worker | expect reply wanted >=1, found 0 |
| base-receipt-present-01 | 1/1 | skipped | 24134 | 8 | 40349/35584/2663 | — | — | — |
| test-approval-deny-01 | 1/1 | skipped | 21602 | 9 | 54530/47360/2436 | — | — | — |
| test-bill-reconcile-01 | 0/1 | skipped | 42717 | 16 | 108111/86528/4865 | model | worker | expect file(reconcile.md) wanted >=1, found 0 |
| test-multiturn-contact-01 | 0/1 | skipped | 84685 | 27 | 247564/210176/10078 | model | worker | expect file(contact-card.md) wanted >=1, found 0; missing successful tool file_w |
| test-reply-hold-01 | 1/1 | skipped | 32525 | 10 | 60020/50432/3623 | — | — | — |
| test-reply-write-01 | 1/1 | skipped | 31067 | 13 | 87138/74240/4042 | — | — | — |
| test-web-notice-01 | 1/1 | skipped | 30798 | 13 | 84533/68864/3769 | — | — | — |
