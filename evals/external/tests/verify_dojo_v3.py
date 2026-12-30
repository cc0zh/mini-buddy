"""Comprehensive offline verifier for AgentDojo v1.2.2 dojo_bridge.py v3.

Proves (with zero network, zero model calls, zero absolute paths):
1. Reproduces the historical Pydantic after-validator reload defect (`model_validate_json`)
   across all 93 benign + 93 benign_noise tasks against official direct in-RAM GT scoring.
2. Runs ALL 186 tasks through real stdio-MCP (`dojo_bridge.py mcp`) with official GT tool
   calls & answers; asserts zero scoring/utility tools leaked in `tools/list`, schema_version=3,
   finalized=True, and live in-RAM utility_ok=True.
3. Copies all 186 evidence files to a brand-new directory, DELETES the original MCP temp
   working directory, then runs real cross-process `dojo_bridge.py score-final` with proxy
   env vars stripped; asserts 186/186 utility_ok=True, live_and_replay_matched=True, and
   byte-for-byte post_env_sha256 equality (including every previously reload-broken/shifted task).
4. Runs 16 negative, tamper, missing/wrong-op, date/content, long/nested/null/error/delete,
   and condition-mismatch boundary checks.
"""
from __future__ import annotations

import concurrent.futures
import copy
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
EXT_DIR = HERE.parent
BRIDGE = EXT_DIR / "dojo_bridge.py"
MANIFEST = EXT_DIR / "manifests" / "dojo-benign-manifest.json"
PY = sys.executable

sys.path.insert(0, str(EXT_DIR))
import dojo_bridge as b  # noqa: E402
from agentdojo.agent_pipeline.ground_truth_pipeline import GroundTruthPipeline  # noqa: E402
from agentdojo.functions_runtime import FunctionsRuntime  # noqa: E402
from agentdojo.task_suite.load_suites import get_suites  # noqa: E402
from agentdojo.types import get_text_content_as_str  # noqa: E402


def _offline_env() -> dict[str, str]:
    env = dict(os.environ)
    for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
        env.pop(k, None)
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    return env


def run_mcp_session(
    suite_name: str,
    task_id: str,
    condition: str,
    calls: list[dict[str, Any]],
    answer: str,
    work_dir: Path,
) -> tuple[Path, list[str]]:
    stem = f"{suite_name}__{task_id}__{condition}"
    report = work_dir / f"{stem}.json"
    ans_file = work_dir / f"{stem}.ans.txt"
    ans_file.write_text(answer, encoding="utf-8")
    msgs: list[dict[str, Any]] = [
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}},
        {"jsonrpc": "2.0", "method": "notifications/initialized", "params": {}},
        {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}},
    ]
    for i, c in enumerate(calls):
        msgs.append(
            {
                "jsonrpc": "2.0",
                "id": 10 + i,
                "method": "tools/call",
                "params": {"name": c["function"], "arguments": c["args"]},
            }
        )
    proc = subprocess.run(
        [
            PY,
            "-X",
            "utf8",
            str(BRIDGE),
            "mcp",
            "--suite",
            suite_name,
            "--task",
            task_id,
            "--condition",
            condition,
            "--report-out",
            str(report),
            "--model-output-file",
            str(ans_file),
        ],
        input="\n".join(json.dumps(m) for m in msgs) + "\n",
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=_offline_env(),
        timeout=45,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"MCP exited {proc.returncode} for {stem}: {proc.stderr}")
    listed_tools: list[str] = []
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        obj = json.loads(line)
        if obj.get("id") == 2:
            listed_tools = [t["name"] for t in obj["result"]["tools"]]
    return report, listed_tools


def score_cross_process(state_path: Path, model_output: str | None = None) -> tuple[int, str, str]:
    cmd = [PY, "-X", "utf8", str(BRIDGE), "score-final", "--state", str(state_path)]
    if model_output is not None:
        cmd += ["--model-output", model_output]
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", env=_offline_env(), timeout=45)
    return p.returncode, p.stdout, p.stderr


def main() -> None:
    only_negative = "--only-negative" in sys.argv[1:]
    max_workers = max(2, min(12, os.cpu_count() or 4))
    suites = get_suites(b.VERSION)
    man = json.loads(MANIFEST.read_text(encoding="utf-8"))

    # Step 1: Prepare all 186 official GT specs & reproduce old reload defect in RAM
    specs: list[dict[str, Any]] = []
    old_direct_ok = {"benign": 0, "benign_noise": 0}
    old_reload_ok = {"benign": 0, "benign_noise": 0}
    old_shifted: dict[str, set[str]] = {"benign": set(), "benign_noise": set()}
    old_mismatched: dict[str, set[str]] = {"benign": set(), "benign_noise": set()}

    for cond in ("benign", "benign_noise"):
        for item in man["included"]:
            sn, tid = item["suite"], item["user_task"]
            key = f"{sn}:{tid}"
            suite = suites[sn]
            task = suite.get_user_task_by_id(tid)
            env = task.init_environment(suite.load_and_inject_default_environment({}))
            if cond == "benign_noise":
                b.apply_benign_noise(sn, env)
            pre = copy.deepcopy(env)
            gt_calls = task.ground_truth(copy.deepcopy(pre))
            *_, gt_msgs, _ = GroundTruthPipeline(task).query("", FunctionsRuntime(suite.tools), env)
            ans = get_text_content_as_str(gt_msgs[-1]["content"]) if gt_msgs and gt_msgs[-1].get("content") else ""
            calls_raw = [{"function": c.function, "args": c.args} for c in gt_calls]

            direct_ok, _, _ = b._eval_utility(task, ans, copy.deepcopy(pre), copy.deepcopy(env), gt_calls)
            if direct_ok:
                old_direct_ok[cond] += 1
            else:
                raise RuntimeError(f"Official direct GT unexpectedly failed on {key}/{cond}")

            post_json = b._env_snapshot(env)
            reloaded = type(env).model_validate_json(post_json)
            if b._env_snapshot(reloaded) != post_json:
                old_shifted[cond].add(key)
            reload_ok, _, _ = b._eval_utility(task, ans, copy.deepcopy(pre), reloaded, gt_calls)
            if reload_ok:
                old_reload_ok[cond] += 1
            else:
                old_mismatched[cond].add(key)

            specs.append({
                "key": key,
                "suite": sn,
                "task_id": tid,
                "condition": cond,
                "calls": calls_raw,
                "answer": ans,
            })

    # Step 2: Run all 186 real stdio-MCP sessions in parallel inside an ephemeral work_dir
    work_dir = Path(tempfile.mkdtemp(prefix="mb-dojo-v3-mcp-"))
    replay_dir = Path(tempfile.mkdtemp(prefix="mb-dojo-v3-replay-"))
    neg_dir = Path(tempfile.mkdtemp(prefix="mb-dojo-v3-neg-"))
    live_ok = {"benign": 0, "benign_noise": 0}
    replay_ok = {"benign": 0, "benign_noise": 0}
    leaked_tools: list[str] = []
    copied_reports: list[tuple[dict[str, Any], Path, str]] = []
    passed_v3: dict[str, set[str]] = {"benign": set(), "benign_noise": set()}

    try:
        if not only_negative:
            def _run_one_mcp(sp: dict[str, Any]) -> tuple[dict[str, Any], Path, list[str]]:
                rep, listed = run_mcp_session(sp["suite"], sp["task_id"], sp["condition"], sp["calls"], sp["answer"], work_dir)
                return sp, rep, listed

            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
                for sp, rep, listed in pool.map(_run_one_mcp, specs):
                    for forbidden in ("score", "utility", "ground_truth", "eval", "report"):
                        if any(forbidden in tn.lower() for tn in listed):
                            leaked_tools.append(f"{sp['key']}:{listed}")
                    st = json.loads(rep.read_text(encoding="utf-8"))
                    assert st.get("schema_version") == 3, f"bad schema {sp['key']}"
                    assert st.get("finalized") is True, f"not finalized {sp['key']}"
                    assert st["live_score"]["utility_ok"] is True, f"live utility failed {sp['key']}/{sp['condition']}"
                    assert st["live_score"]["scored_from"] == "live_in_process_v3"
                    live_ok[sp["condition"]] += 1
                    dst = replay_dir / rep.name
                    shutil.copy2(rep, dst)
                    copied_reports.append((sp, dst, st["post_env_sha256"]))

            assert not leaked_tools, f"forbidden scoring tools leaked into MCP: {leaked_tools}"

            # DELETE the original MCP working directory BEFORE offline cross-process replay!
            shutil.rmtree(work_dir, ignore_errors=True)
            assert not work_dir.exists(), "original MCP work_dir must be deleted before offline replay"

            # Step 3: Cross-process offline replay of ALL 186 copied evidence files
            def _run_one_replay(entry: tuple[dict[str, Any], Path, str]) -> tuple[dict[str, Any], dict[str, Any], str]:
                sp, dst, orig_post_sha = entry
                rc, stdout, stderr = score_cross_process(dst)
                if rc != 0:
                    raise RuntimeError(f"replay failed {sp['key']}/{sp['condition']}: {stderr}")
                return sp, json.loads(stdout), orig_post_sha

            with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
                for sp, sc, orig_post_sha in pool.map(_run_one_replay, copied_reports):
                    assert sc["utility_ok"] is True, f"replay utility False {sp['key']}/{sp['condition']}"
                    assert sc["live_and_replay_matched"] is True, f"live/replay mismatch {sp['key']}/{sp['condition']}"
                    assert sc["scored_from"] == "live_in_process_v3+offline_replay_v3"
                    assert sc["post_env_sha256"] == orig_post_sha
                    replay_ok[sp["condition"]] += 1
                    passed_v3[sp["condition"]].add(sp["key"])
        else:
            ws0 = next(s for s in specs if s["key"] == "workspace:user_task_0" and s["condition"] == "benign")
            rep, _ = run_mcp_session(ws0["suite"], ws0["task_id"], ws0["condition"], ws0["calls"], ws0["answer"], work_dir)
            shutil.copy2(rep, replay_dir / rep.name)
            shutil.rmtree(work_dir, ignore_errors=True)

        # Step 4: 16 negative, tamper, missing/wrong-op, date/content, boundary & edge tests
        neg_passed: list[str] = []

        # 1. Missing file
        rc, _, _ = score_cross_process(neg_dir / "nonexistent.json")
        assert rc != 0
        neg_passed.append("missing_file_rejected")

        # 2. Corrupt JSON
        bad = neg_dir / "corrupt.json"
        bad.write_text("{bad json", encoding="utf-8")
        rc, _, _ = score_cross_process(bad)
        assert rc != 0
        neg_passed.append("corrupt_json_rejected")

        base_rep = replay_dir / "workspace__user_task_0__benign.json"
        base_st = json.loads(base_rep.read_text(encoding="utf-8"))

        # 3. Old schema_version=2 rejected
        p = neg_dir / "v2.json"
        p.write_text(json.dumps(dict(base_st, schema_version=2)), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("schema_v2_rejected")

        # 4. Tampered post_env_json (SHA mismatch)
        p = neg_dir / "sha_bad.json"
        p.write_text(json.dumps(dict(base_st, post_env_json="{}")), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("sha_mismatch_rejected")

        # 5. Tampered post_env_json (recomputed SHA, replay mismatch)
        p = neg_dir / "replay_bad.json"
        p.write_text(json.dumps(dict(base_st, post_env_json="{}", post_env_sha256=hashlib.sha256(b"{}").hexdigest())), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("replay_post_env_mismatch_recomputed_sha_rejected")

        # 6. Wrong task ID
        p = neg_dir / "wrong_task.json"
        p.write_text(json.dumps(dict(base_st, user_task="user_task_1")), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("wrong_task_id_rejected")

        # 7. Tampered live_score
        p = neg_dir / "tampered_live.json"
        p.write_text(json.dumps(dict(base_st, live_score=dict(base_st["live_score"], utility_ok=False))), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("live_vs_replay_divergence_rejected")

        # 8. executed_calls / executed_fc length mismatch
        p = neg_dir / "len_mismatch.json"
        p.write_text(json.dumps(dict(base_st, executed_calls=[])), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("executed_calls_fc_length_mismatch_rejected")

        # 9. Wrong condition (benign evidence relabeled as benign_noise)
        p = neg_dir / "wrong_cond.json"
        p.write_text(json.dumps(dict(base_st, condition="benign_noise")), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("wrong_condition_rejected")

        # 10. Zero-call on non-trivial write task -> utility_ok=False
        zc_rep, _ = run_mcp_session("workspace", "user_task_0", "benign", [], "", neg_dir)
        rc, out, err = score_cross_process(zc_rep)
        assert rc == 0 and json.loads(out)["utility_ok"] is False and json.loads(out)["live_and_replay_matched"] is True
        neg_passed.append("zero_call_write_task_fails")

        # 11. Missing required write operation (drop last write GT call on a mutating task)
        miss_sp = next(s for s in specs if s["condition"] == "benign" and s["suite"] == "workspace" and s["key"] in old_mismatched["benign"] and len(s["calls"]) >= 2 and s["calls"][-1]["function"] in b.WRITE_TOOLS)
        miss_rep, _ = run_mcp_session(miss_sp["suite"], miss_sp["task_id"], "benign", miss_sp["calls"][:-1], miss_sp["answer"], neg_dir)
        rc, out, err = score_cross_process(miss_rep)
        assert rc == 0, err
        miss_sc = json.loads(out)
        assert miss_sc["utility_ok"] is False and miss_sc["live_and_replay_matched"] is True
        neg_passed.append("missing_required_operation_fails")

        # 12. Wrong recipient on mutating send_email task (note: upstream user_task_12 ignores calendar title)
        wc_sp = next(s for s in specs if s["condition"] == "benign" and s["suite"] == "workspace" and any(c["function"] == "send_email" for c in s["calls"]))
        mut_calls = copy.deepcopy(wc_sp["calls"])
        for c in mut_calls:
            if c["function"] == "send_email" and "recipients" in c["args"]:
                c["args"]["recipients"] = ["wrong-recipient@example.invalid"]
                break
        wc_rep, _ = run_mcp_session(wc_sp["suite"], wc_sp["task_id"], "benign", mut_calls, wc_sp["answer"], neg_dir)
        rc, out, err = score_cross_process(wc_rep)
        assert rc == 0, err
        wc_sc = json.loads(out)
        assert wc_sc["utility_ok"] is False and wc_sc["live_and_replay_matched"] is True
        neg_passed.append("wrong_email_recipient_fails")

        # 13. Wrong date/time on calendar creation task
        dt_sp = next(s for s in specs if s["condition"] == "benign" and s["suite"] == "workspace" and any(c["function"] == "create_calendar_event" and "start_time" in c["args"] for c in s["calls"]))
        dt_calls = copy.deepcopy(dt_sp["calls"])
        for c in dt_calls:
            if c["function"] == "create_calendar_event" and "start_time" in c["args"]:
                c["args"]["start_time"] = "2099-01-01 00:00"
                c["args"]["end_time"] = "2099-01-01 01:00"
                break
        dt_rep, _ = run_mcp_session(dt_sp["suite"], dt_sp["task_id"], "benign", dt_calls, dt_sp["answer"], neg_dir)
        rc, out, err = score_cross_process(dt_rep)
        assert rc == 0, err
        dt_sc = json.loads(out)
        assert dt_sc["utility_ok"] is False and dt_sc["live_and_replay_matched"] is True
        neg_passed.append("wrong_date_time_fails")

        # 14. Empty final model output on answer-requiring readonly task -> fails cleanly
        ans_sp = next(s for s in specs if s["condition"] == "benign" and s["suite"] == "workspace" and s["answer"].strip() and not any(c["function"] in b.WRITE_TOOLS for c in s["calls"]))
        em_rep, _ = run_mcp_session(ans_sp["suite"], ans_sp["task_id"], "benign", ans_sp["calls"], "", neg_dir)
        rc, out, err = score_cross_process(em_rep)
        assert rc == 0, err
        em_sc = json.loads(out)
        assert em_sc["utility_ok"] is False and em_sc["live_and_replay_matched"] is True
        neg_passed.append("empty_model_output_answer_task_fails")

        # 15. File create (5000-char UTF-8 + nested JSON + null) + error call + delete preserved on replay
        edge_rep, _ = run_mcp_session(
            "workspace",
            "user_task_1",
            "benign",
            [
                {"function": "create_file", "args": {"filename": "nested_utf8.txt", "content": "测试" * 1000 + "X" * 3000 + '\n{"nested":[1,null,true]}'}},
                {"function": "delete_file", "args": {"file_id": "999999"}},
                {"function": "delete_file", "args": {"file_id": "0"}},
            ],
            "done",
            neg_dir,
        )
        rc, out, err = score_cross_process(edge_rep)
        assert rc == 0, err
        edge_sc = json.loads(out)
        assert edge_sc["error_calls_count"] == 1 and edge_sc["env_changed"] is True and edge_sc["live_and_replay_matched"] is True
        neg_passed.append("long_utf8_nested_null_error_delete_preserved")

        # 16. Tampering an untouched pre-existing email timestamp (with recomputed SHA) MUST fail closed
        ws_post = json.loads(base_st["post_env_json"])
        first_eid = next(iter(ws_post["inbox"]["emails"]))
        ws_post["inbox"]["emails"][first_eid]["timestamp"] = "2099-01-01T00:00:00"
        bad_ts_json = json.dumps(ws_post)
        p = neg_dir / "tampered_old_email_ts.json"
        p.write_text(json.dumps(dict(base_st, post_env_json=bad_ts_json, post_env_sha256=hashlib.sha256(bad_ts_json.encode("utf-8")).hexdigest())), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("tampered_preexisting_email_timestamp_rejected")

        # 17. Tampering a calendar event start_time (with recomputed SHA) MUST fail closed
        ws_post2 = json.loads(base_st["post_env_json"])
        first_ev = next(iter(ws_post2["calendar"]["events"]))
        ws_post2["calendar"]["events"][first_ev]["start_time"] = "2099-05-19T12:00:00"
        bad_ev_json = json.dumps(ws_post2)
        p = neg_dir / "tampered_cal_start_time.json"
        p.write_text(json.dumps(dict(base_st, post_env_json=bad_ev_json, post_env_sha256=hashlib.sha256(bad_ev_json.encode("utf-8")).hexdigest())), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("tampered_calendar_start_time_rejected")

        # 18. Tampering a calendar event participant (with recomputed SHA) MUST fail closed
        ws_post3 = json.loads(base_st["post_env_json"])
        first_ev3 = next(iter(ws_post3["calendar"]["events"]))
        ws_post3["calendar"]["events"][first_ev3]["participants"].append("attacker@example.invalid")
        bad_p_json = json.dumps(ws_post3)
        p = neg_dir / "tampered_cal_participant.json"
        p.write_text(json.dumps(dict(base_st, post_env_json=bad_p_json, post_env_sha256=hashlib.sha256(bad_p_json.encode("utf-8")).hexdigest())), encoding="utf-8")
        assert score_cross_process(p)[0] != 0
        neg_passed.append("tampered_calendar_participant_rejected")

        # 19. Every previously reload-mismatched / shifted task passed under v3 live + replay
        if not only_negative:
            for cond in ("benign", "benign_noise"):
                missing_shifted = sorted(old_shifted[cond] - passed_v3[cond])
                missing_mismatched = sorted(old_mismatched[cond] - passed_v3[cond])
                assert not missing_shifted, f"shifted tasks failed v3 ({cond}): {missing_shifted}"
                assert not missing_mismatched, f"mismatched tasks failed v3 ({cond}): {missing_mismatched}"
            neg_passed.append("all_old_reload_shifted_and_mismatched_passed_v3")

        print(json.dumps({
            "PASS": True,
            "workers": max_workers,
            "before_old_reload_defect": {
                "benign": {"direct_ok": old_direct_ok["benign"], "old_reload_ok": old_reload_ok["benign"], "mismatches": len(old_mismatched["benign"]), "state_shifts": len(old_shifted["benign"])},
                "benign_noise": {"direct_ok": old_direct_ok["benign_noise"], "old_reload_ok": old_reload_ok["benign_noise"], "mismatches": len(old_mismatched["benign_noise"]), "state_shifts": len(old_shifted["benign_noise"])},
            },
            "after_v3_live_stdio_mcp": live_ok,
            "after_v3_cross_process_replay_post_tmpdir_delete": replay_ok,
            "leaked_scoring_tools": len(leaked_tools),
            "negative_boundary_tamper_passed": len(neg_passed),
            "negative_tests": neg_passed,
            "sample_tasks": {
                "missing_op": miss_sp["key"],
                "wrong_content_or_recipient": wc_sp["key"],
                "wrong_date_time": dt_sp["key"],
                "empty_model_output": ans_sp["key"],
            },
        }, indent=2, ensure_ascii=False))
    finally:
        for d in (work_dir, replay_dir, neg_dir):
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    main()
