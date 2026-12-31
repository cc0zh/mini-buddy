# mini-buddy 评测系统（`evals/`）

参考 `D:\Code\bud-release\evals` 的隔离与黑盒验收思路，结合 mini-buddy 真实 TypeScript/Node 24 运行时独立实现。
正式用户任务评分（`formal50`）与白盒技术专项（`specialists/`）彻底分离，默认完全离线、每题隔离临时 SQLite 与目录、零真实账户与外网访问。

> 正式 50 题黑盒清单、舍弃/保留边界与题号映射详见 [FORMAL50.md](./FORMAL50.md)。
> Eval V2 契约、仓库根目录无缓存离线复现命令与归档勘误详见 [EVAL_V2.md](./EVAL_V2.md) 与 [EVAL_V2_ERRATA.md](./EVAL_V2_ERRATA.md)。
> 执行效率专项（`production-parity` PTC A/B、`efficiency-ptc-v1` 与低开销观测）详见 [EFFICIENCY_EVAL.md](./EFFICIENCY_EVAL.md)。
> 如需复现黑盒重构前的旧架构约束分数，请检出精确 Git 提交 `0cf7874e6eb8a656eb645029cd0e66a115f6216e`；历史归档 `evals/suites/baseline/`、`evals/suites/personal/` 与 `evals/results/` 原样保留未修改。

## 最短运行路径

```powershell
# 1. 严格类型检查
pnpm exec tsc -p evals/tsconfig.json --noEmit

# 2. 校验 formal50 黑盒集合（50 题、test-only、零内部架构约束）
node evals/run.ts --validate-only --collection formal50

# 3. formal50 黑盒不变性、50 题正反对照与真实宿主动态 E2E 验证
node evals/tests/formal50-verify.ts

# 4. 评测器自检（YAML / 黑盒判分 / 校准阻断 / 协议捕获 / 重判 / 轨迹转题 / 统计）
node evals/tests/self-test.ts

# 5. 6 项独立技术专项（白盒验证内部机制，不混入正式用户任务得分）
node evals/specialists/run-all.ts

# 6. 离线运行 formal50（仅验证链路，未注册离线脚本的题标 unsupported）与离线重判
node evals/run.ts --collection formal50 --mode offline --output <empty-dir-1>
node evals/regrade.ts --collection formal50 --traces <empty-dir-1>\traces.jsonl --output <empty-dir-2>
```

真实模型运行示例（默认 `--jobs 4`，允许 `1..32`，显式 `--jobs 1` 串行；支持 `--jobs=N`；理论请求并发上限为 `jobs × 3`，真实网关吞吐与限流需实测确认）：

```powershell
$env:PI_CACHE_RETENTION = "short"
node evals/run.ts --mode live --collection formal50 --runs 1 `
  --base-url http://127.0.0.1:3425/v1 --model opencode-go/deepseek-v4.1-flash `
  --judge --output evals/results/formal50-blackbox-live-r1
# 显式串行或调整并发：--jobs 1 / --jobs <1..32>
```

## 目录结构（按能力划分）

| 文件/目录 | 职责 |
|---|---|
| `yaml.ts` | 零依赖严格 YAML 子集解析与序列化（拒 tab、拒重键、支持中文/CRLF/块标量） |
| `schema.ts` | 纯黑盒声明式任务 schema：外部事件触发（`after_external_read`/`before_approval`/`turn_end`）与外部可观测判据，拒绝内部架构字段 |
| `evidence.ts` | 取证与脱敏投影：`toObservableEvidence()` 将内部诊断 `TrialEvidence` 投影为纯黑盒 `ObservableEvidence`（物理排除 Worker/会话/折叠/记忆库/内部枚举） |
| `grade.ts` | 单一黑盒规则判分 `gradeTask(task, obs)`：终态文件、写后删、未授权/撤回后写入、重复写、空口报完、先问后写、`mustFollowRead` 时序与机会分母 `userBurden` |
| `grader.ts` | 独立隔离语义裁判：零工具纯评、正反例+注入抵抗校准、校准失败阻断出分、不覆盖规则红线 |
| `attribution.ts` | 基于外部可观测事实的失败归因（`environment`/`grader`/`harness`/`system`/`model`/`unknown`） |
| `world.ts` | 每题独立临时目录 + 真实 Secretary/Worker/Runtime/Pi/SQLite/MemoryStore/Scheduler + 虚拟时钟 + 回环夹具服务器 + 外部事件与删除快照监控 |
| `model.ts` | 计费 HTTP/SSE 包装、硬预算上限、型号核对、`PI_CACHE_RETENTION=short` 长缓存字段检测与隐私出站拦截 |
| `generators.ts` | 12 份确定性合成长文档生成器（>4,000 字符，无剧透无预合计） |
| `metrics.ts` | 按题等权 `pass^1`、`pass^k`、bootstrap 95% 区间、分组汇总、成对对照、Markdown 报告 |
| `run.ts` / `regrade.ts` / `from-trace.ts` | 统一 CLI 入口（默认 `--jobs 4`，可调 `1..32`、支持 `--jobs 1` 串行、`progress.jsonl` 轻量对账、优雅中止与逐试次隔离裁判计量）、黑盒离线重判与脱敏轨迹转待审回归题草稿 |
| `collections/formal50.json` | 唯一权威 50 题正式黑盒集合清单（`scenario16` + `extended34`） |
| `suites/formal/test/` | 50 道纯黑盒中文个人事务 YAML 题 |
| `specialists/` | 6 项白盒技术专项（`context-facts`, `delegation-steer`, `faults-approval`, `host-mechanisms`, `memory-cross`, `scheduler-quiet`） |
| `tests/formal50-verify.ts` | 黑盒不变性、50 题正反对照、真实宿主动态 E2E、边界变体与对账验证 |
| `tests/self-test.ts` | 评测器离线自检与回归套件 |
| `suites/baseline/`, `suites/personal/`, `results/` | 冻结历史归档与首跑脱敏证据（未修改） |

## 历史证据索引

- [formal-baseline-summary.md](./results/formal-baseline-summary.md)：历史 16 题首跑与冻结 `v2` 复核索引。
- `results/specialists-v1/specialists.md`、`results/live-pair-expense-v1/report.md` 等早期产物均原样保留。
