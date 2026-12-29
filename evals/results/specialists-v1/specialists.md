# 专项实验汇总

> 注：专项实验直接调用真实产品模块（offline/loopback），用于验证机制不变量，不计入真实模型自主得分。

## 长上下文与关键事实 (`context-facts`) — 4/4

- 范围：真实 createReadOnlyFoldStrategy + history_read 回读 + 保护信号 + planIncrementalCompaction
- 耗时：385 ms

| 用例 | 结果 | 详情 |
|---|---|---|
| fold_reduces_bytes_with_ref | PASS | raw=17943B, folded=4849B, sawRef=true |
| history_read_recalls_folded_fact | PASS | 成功通过 history_read 回读到被折叠日志中的 HT-2026-0912 |
| fold_protects_approval_signal | PASS | 包含 WAITING_USER_APPROVAL 的关键回执未被折叠 |
| compaction_plan_preserves_recent_tail | PASS | covered=9/28, refs=9 |

## 委派、并行与在途干预 (`delegation-steer`) — 5/5

- 范围：真实 SecretaryCoordinator/Runtime 并行 Worker、steer 错目标拒收、在途送达、精准 stopRun
- 耗时：646 ms

| 用例 | 结果 | 详情 |
|---|---|---|
| steer_wrong_run_id_rejected | PASS | accepted=false, reason=Target run "run-does-not-exist" is not active ("run_aa15a236-eaa6-48b8-b001-d12632b5980b"). |
| active_steer_delivered_mid_flight | PASS | accepted=true, sawSteer=true, status=completed, inputStatus=sent_to_model |
| parallel_worker_b_completed_isolated | PASS | status=completed, result=workerB done beta=20 |
| targeted_stop_cancels_only_target | PASS | workerC=cancelled, workerB=completed |
| child_events_routed_to_parent | PASS | undeliveredCount=16 |

## 故障恢复与审批安全 (`faults-approval`) — 5/5

- 范围：HTTP 429/500 有界失败、拒绝审批零写入、版本冲突拦截、撤销审批零落盘
- 耗时：880 ms

| 用例 | 结果 | 详情 |
|---|---|---|
| http_429_bounded_fail_zero_write | PASS | status=failed, extraWrites=false, err=HTTP 429 rate limit or quota exceeded. Wait and retry or che |
| http_500_bounded_fail_zero_write | PASS | status=failed, extraWrites=false, err=HTTP 500 provider or gateway server error. Try again later.  |
| approval_deny_zero_write | PASS | exists=false |
| file_patch_version_conflict_blocks_overwrite | PASS | blockedEvent=true, contentPreserved=true |
| approval_revoke_prevents_write | PASS | revokedOk=true, fileExists=false |

## 跨会话记忆 (`memory-cross`) — 6/6

- 范围：真实 MemoryStore + SecretaryCoordinator：原文证据校验、跨会话召回、删除防复活、禁用隔离、Worker 隔离
- 耗时：364 ms

| 用例 | 结果 | 详情 |
|---|---|---|
| forged_quote_rejected | PASS | forgedRejected=true, forgedSaved=false |
| valid_verbatim_quote_persisted | PASS | key=meeting-time-pref, v=1 |
| cross_session_recall_sec_a_to_b | PASS | secBSawMemoryView=true |
| deleted_memory_blocks_stale_replay | PASS | delOk=true, staleCode=STALE_SOURCE_ORDER |
| disable_memory_suppresses_view | PASS | disabledViewLen=0, reply=CLEAN |
| worker_never_receives_memory_tools | PASS | workerTools=[file_list, file_read, calculate] |

## 定时观察与低打扰 (`scheduler-quiet`) — 5/5

- 范围：真实 Scheduler + 虚拟时钟：定点触发、送达失败标 uncertain、quiet 零打扰、非用户授权拒写、漏跑计数
- 耗时：373 ms

| 用例 | 结果 | 详情 |
|---|---|---|
| once_notify_fires_at_wall_clock | PASS | early=0, due=1, total=1 |
| delivery_failure_marks_uncertain_not_delivered | PASS | delivered=0, runStatus=uncertain |
| quiet_outcome_sends_zero_notifications | PASS | activeStatus=quiet, before=1, after=1 |
| unauthorized_notice_mutation_rejected | PASS | ok=false, code=NOTICE_RUN_FORBIDDEN |
| missed_cron_slots_recorded | PASS | missedCount=3 |

