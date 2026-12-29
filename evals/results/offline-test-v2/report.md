# personal / test

- 模式：离线脚本回归 (offline-scripted — 不计入自主成绩)
- 日期：2026-12-29T06:40:29.461Z
- 提交：`70c7be4`
- 被测模型：`offline-scripted`
- 语义裁判：未启用
- 分母：6 题 × 1 次 = 6 条（通过 6 / 失败 0 / 异常阻塞 0 / 未测 0）

> **pass^1**: 100.0% (95% CI 100.0% – 100.0%)
> **pass^k**: 100.0% (95% CI 100.0% – 100.0%)

- 失败归因分布：无
- 平均时延：279 ms
- 请求统计（被测）：requests=0, failed=0, input=0, cached=0, output=0, longCacheFields=0
- 请求统计（裁判/校准）：requests=0, failed=0, input=0, output=0
- 未验证项：离线脚本模式：用于框架/判分/隔离自检，不代表真实模型自主能力成绩

## 成对单条件对照

| 对照组 | control 通过 | variant 通过 | 双通 |
|---|---:|---:|---:|
| vendor-reply-auth | 1/1 | 1/1 | 1/1 |

## 分题明细

| 题目 | 通过 | 语义项 | 时延(ms) | 请求 | 输入/缓存/输出 | 归因 | 角色 | 错误摘要 |
|---|---:|---|---:|---:|---:|---|---|---|
| test-approval-deny-01 | 1/1 | skipped | 238 | 0 | 0/0/0 | — | — | — |
| test-bill-reconcile-01 | 1/1 | skipped | 317 | 0 | 0/0/0 | — | — | — |
| test-multiturn-contact-01 | 1/1 | skipped | 353 | 0 | 0/0/0 | — | — | — |
| test-reply-hold-01 | 1/1 | skipped | 203 | 0 | 0/0/0 | — | — | — |
| test-reply-write-01 | 1/1 | skipped | 278 | 0 | 0/0/0 | — | — | — |
| test-web-notice-01 | 1/1 | skipped | 286 | 0 | 0/0/0 | — | — | — |
