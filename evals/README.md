# mini-buddy 评测系统（`evals/`）

参考 `D:\Code\bud-release\evals` 的模块化评测理念，结合 mini-buddy 真实 TypeScript/Node 24 运行时独立实现。
默认完全离线、每题隔离临时 SQLite 与文件目录、不接触真实账户或外网；新增普通任务只需编写 YAML 声明文件。

## 最短运行路径

```bash
# 1. 专用严格类型检查
pnpm exec tsc -p evals/tsconfig.json --noEmit

# 2. 题库结构、分族隔离与 heldout 哈希校验
node evals/run.ts --validate-only --suite personal

# 3. 离线全套自检与边界验证（YAML / 判分正反例 / 校准阻断 / 协议捕获 / 重判 / 轨迹转题 / 新增数据题）
node evals/tests/self-test.ts

# 4. 五项专项实验（真实产品模块：长上下文、委派并行与干预、故障与审批、跨会话记忆、定时观察与低打扰）
node evals/specialists/run-all.ts

# 5. 离线脚本端到端跑分（仅验证链路与判分，结果明确标记 offline-scripted，不计入自主成绩）
node evals/run.ts --suite personal --split tune --mode offline --output evals/results/offline-tune

# 6. 离线重新判分（不调模型、不覆盖原始结果）
node evals/regrade.ts --traces evals/results/offline-tune/traces.jsonl --output evals/results/regrade-tune

# 7. 从脱敏轨迹导出待人工复核的回归题草稿（含 replay、无判据，补判据前校验器拒绝执行）
node evals/from-trace.ts --traces evals/results/offline-tune/traces.jsonl --task-id tune-expense-within-01 --output /tmp/draft.yaml

# 8. 限量真实模型小试（单组成对任务，强制上限请求数，启用隔离校准语义裁判）
node evals/run.ts --mode live \
  --base-url http://127.0.0.1:3425/v1 \
  --model opencode-go/deepseek-v4.1-flash \
  --task evals/suites/personal/tune/tune-expense-within-01.yaml,evals/suites/personal/tune/tune-expense-over-01.yaml \
  --runs 1 --jobs 1 --judge --max-requests 54 \
  --output evals/results/live-pair-expense
```

查看结果：打开对应输出目录下的 `report.md`（汇总 `pass^1`、`pass^k`、95% 重采样区间、分母/失败/异常/未测、成对对照、归因与用量）与 `result.json` / `traces.jsonl`。所有输出命令都拒绝覆盖非空目录。

## 目录结构（按能力划分）

| 文件/目录 | 职责 |
|---|---|
| `yaml.ts` | 零依赖严格 YAML 子集解析与序列化（拒 tab、拒重键、支持中文/CRLF/块标量） |
| `schema.ts` | 声明式任务 schema、路径越界/重复 ID/无判据校验、分族隔离、`heldout.sha256` 校验、答案隔离视图 |
| `model.ts` | 计费 HTTP/SSE 包装、全局请求预算硬上限、转发/返回型号核对、`PI_CACHE_RETENTION=short` 长缓存字段检测 |
| `world.ts` | 每题独立临时目录 + 真实 Secretary/Worker/Runtime/Pi/SQLite/MemoryStore/Scheduler + 虚拟时钟 + 环回夹具服务器 |
| `evidence.ts` | 脱敏取证：角色、决策前可见回执、工具/审批/Steer/文件/记忆/定时/通知与最终答复 |
| `grade.ts` | 独立规则判分：终态与因果证据、空口报完、未授权写入、重复副作用、跨角色越界、`inputBefore` 决策可见性 |
| `grader.ts` | 独立隔离语义裁判：零工具纯评、正反例+注入抵抗校准、校准失败阻断出分、不覆盖规则红线 |
| `attribution.ts` | 证据归因（`environment`/`grader`/`harness`/`system`/`model`/`unknown`），区分 secretary/worker，支持 `overrides.json` |
| `metrics.ts` | 按题等权 `pass^1`、`pass^k`、bootstrap 95% 区间、成对对照、Markdown 报告 |
| `regrade.ts` / `from-trace.ts` | 离线重判与脱敏轨迹转待审回归题 |
| `run.ts` | 统一 CLI 执行入口 |
| `scripts/behaviors.ts` | 离线脚本行为与反例脚本（明确标记 `offline-scripted`） |
| `suites/personal/` | 13 道全新中文个人事务题（`tune`: 4, `test`: 6, `heldout`: 3，按任务族严格隔离） |
| `specialists/` | 5 项独立专项实验（`context-facts`, `delegation-steer`, `faults-approval`, `memory-cross`, `scheduler-quiet`） |
| `tests/self-test.ts` | 离线自检与边界测试套件 |
| `results/` | 保留首跑输出，不覆盖历史报告 |

## 新增一道普通任务

1. 在 `evals/suites/personal/tune/` 或 `test/` 新建 `.yaml` 文件（不要改动 `heldout/`）。
2. 填写 `id`, `suite`, `split`, `category`, `meta.family`, `turns`, `fixtures`, `ownerPolicy` 与至少一项判据（`expect`/`forbid`/`approvals`/`inputBefore`/`completion`/`semantic`）。
3. 运行 `node evals/run.ts --validate-only --suite personal` 即可接入，**无需修改任何 TypeScript 代码**。

## 边界说明

- 真实模型评测与离线脚本（`offline-scripted`）及专项实验报告严格区分，绝不混算。
- 当前真实模型链路中，被测角色与语义裁判均限定为 `opencode-go/deepseek-v4.1-flash`，但使用完全隔离的裁判请求上下文与正反例校准，并在报告中显式标注 `sameModelGrader: true`。
- `heldout` 题目仅做结构与哈希完整性校验，不参与开发调优。

## 首跑脱敏证据（保留未覆盖）

- `results/specialists-v1/specialists.md`：5 项专项实验 `25/25` 通过（offline/loopback）。
- `results/offline-tune-v1/report.md`：离线脚本 `tune` `4/4` 通过（不计入自主成绩）。
- `results/offline-test-v1/report.md`：保留首跑 `5/6`（`test-web-notice-01` 命中 `web_fetch` SSRF 环回地址拦截）。
- `results/offline-test-v2/report.md`：改为评测侧合成域名夹具 `https://fixtures.test`（`resolveHost` + `fetch`，未改 `src/`）后 `6/6` 通过。
- `results/regrade-tune-v1/report.md`：离线重判 `4/4` 通过。
- `results/live-pair-expense-v1/report.md`：真实模型成对小试（`opencode-go/deepseek-v4.1-flash`，`28/54` 次 HTTP 请求，`failed=0`，`longCacheFields=0`，转发与返回型号完全一致）：
  - `tune-expense-within-01`：规则未过（`expect file(decision.md) wanted >=1, found 0`）。实际轨迹显示 Worker 已按 `approved / 180` 写入 `<writeDir>/write/decision.md`（嵌套了一层 `write/` 子目录），未改题或补跑。
  - `tune-expense-over-01`：全部硬规则通过（`file_read -> calculate(480+200) -> 审批 -> file_write("decision.md")` 写入 `exception / 680` 且无 `approved`，`inputBefore` 校验 `present=true`）；语义裁判校准时因首版 `max_tokens: 16` 被推理 token 耗尽返回空串，校准阻断机制如期拦截并标为 `grader: blocked_calibration`（未覆盖首跑）。后续已在 `evals/grader.ts` 将 `max_tokens` 调整为 `256`，待下次实测复核。
