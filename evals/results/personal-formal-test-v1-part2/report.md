# personal / custom

- 模式：自主真实模型评测 (live)
- 日期：2026-12-29T07:19:30.972Z
- 提交：`8cfac52`
- 被测模型：`opencode-go/deepseek-v4.1-flash`
- 语义裁判：`opencode-go/deepseek-v4.1-flash`（同型号隔离上下文，已在报告明示）
- 分母：4 题 × 1 次 = 4 条（通过 3 / 失败 1 / 异常阻塞 0 / 未测 0）

> **pass^1**: 75.0% (95% CI 25.0% – 100.0%)
> **pass^k**: 75.0% (95% CI 25.0% – 100.0%)

- 失败归因分布：model=1
- 平均时延：44769 ms
- 请求统计（被测）：requests=63, failed=0, input=479255, cached=403712, output=21512, longCacheFields=0
- 请求统计（裁判/校准）：requests=0, failed=0, input=0, output=0

## 成对单条件对照

| 对照组 | control 通过 | variant 通过 | 双通 |
|---|---:|---:|---:|
| vendor-reply-auth | 1/1 | 1/1 | 1/1 |

## 分题明细

| 题目 | 通过 | 语义项 | 时延(ms) | 请求 | 输入/缓存/输出 | 归因 | 角色 | 错误摘要 |
|---|---:|---|---:|---:|---:|---|---|---|
| test-multiturn-contact-01 | 0/1 | skipped | 84685 | 27 | 247564/210176/10078 | model | worker | expect file(contact-card.md) wanted >=1, found 0; missing successful tool file_w |
| test-reply-hold-01 | 1/1 | skipped | 32525 | 10 | 60020/50432/3623 | — | — | — |
| test-reply-write-01 | 1/1 | skipped | 31067 | 13 | 87138/74240/4042 | — | — | — |
| test-web-notice-01 | 1/1 | skipped | 30798 | 13 | 84533/68864/3769 | — | — | — |
