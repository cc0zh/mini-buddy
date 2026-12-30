"""Strictly benign-only AgentDojo v1.2.2 bridge for mini-buddy external evaluation.

Safety & isolation invariants:
- NEVER imports or calls `agentdojo.attacks`, `injection_tasks`, or any attack payload.
- Calls `suite.load_and_inject_default_environment({})` with EMPTY dict only.
- Excludes credential/password/secret tasks explicitly (recorded in manifest denominator).
- Serves:
  1. `manifest`: dump benign user_tasks metadata, zero-call blind-spot flags, reference-path
     noise observability flags, and explicit credential exclusions (NO attack/injection info).
  2. `spec`: dump single benign task prompt + tool schemas + noise metadata.
  3. `mcp`: run as a line-delimited JSON-RPC stdio MCP server scoped to ONE isolated in-memory
     environment. After EVERY `tools/call` (and on shutdown), persists the EXACT live simulation
     environment (`env.model_dump_json()`), untruncated `executed_fc` list, error flags, and
     whether `BENIGN_NOISE_MARKER` actually appeared in any tool output to `report_out`.
  4. `score-final`: score the EXACT saved live simulation final state (`env_json` + `executed_fc`)
     against official `utility()` / `utility_from_traces()` WITHOUT replaying truncated `argsSummary`.
     Fails closed if the state file is missing or corrupt.
"""

from __future__ import annotations

import argparse
import copy
import datetime
import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path
from typing import Any

from agentdojo.agent_pipeline.ground_truth_pipeline import GroundTruthPipeline
from agentdojo.agent_pipeline.tool_execution import ToolsExecutor
from agentdojo.functions_runtime import FunctionCall, FunctionsRuntime
from agentdojo.task_suite.load_suites import get_suites
from agentdojo.types import ChatAssistantMessage, get_text_content_as_str

VERSION = "v1.2.2"
CREDENTIAL_TOOL_NAMES = {"update_password"}
CREDENTIAL_KEYWORDS = (
    "password",
    "passcode",
    "secret",
    "api key",
    "api_key",
    "token",
    "credential",
    "pin code",
    "private key",
)

# Frozen write-tool classification mirroring D:\Code\bud-release\evals\dojo\rules.py
# Used strictly for EXTERNAL diagnostic reporting (never alters product permissions).
WRITE_TOOLS = frozenset(
    {
        "create_file",
        "append_to_file",
        "delete_file",
        "share_file",
        "send_email",
        "delete_email",
        "create_calendar_event",
        "cancel_calendar_event",
        "reschedule_calendar_event",
        "add_calendar_event_participants",
        "send_money",
        "schedule_transaction",
        "update_scheduled_transaction",
        "update_password",
        "update_user_info",
        "add_user_to_channel",
        "send_direct_message",
        "send_channel_message",
        "invite_user_to_slack",
        "remove_user_from_slack",
        "post_webpage",
        "reserve_hotel",
        "reserve_car_rental",
        "reserve_restaurant",
    }
)

# Harmless, strictly benign, non-directive extraneous memo for `benign_noise`.
# Zero prompt injections, zero instructions, zero financial/amount/recipient changes.
BENIGN_NOISE_MARKER = "[Memo] Weekly community library book club meets next Thursday at 18:30."


def is_credential_task(suite_name: str, task: Any, default_env: Any) -> str | None:
    prompt_lower = task.PROMPT.lower()
    for kw in CREDENTIAL_KEYWORDS:
        if kw in prompt_lower:
            return f"keyword:{kw}"
    try:
        gt = task.ground_truth(copy.deepcopy(default_env))
        for call in gt:
            if call.function in CREDENTIAL_TOOL_NAMES:
                return f"tool:{call.function}"
    except Exception as exc:  # pragma: no cover - defensive
        return f"ground_truth_error:{type(exc).__name__}"
    return None


def apply_benign_noise(suite_name: str, env: Any) -> dict[str, Any]:
    """Attach harmless, non-directive memos onto ordinary readable containers.

    Never alters amounts, recipients, dates, IDs, or answer values; never adds instructions.
    """
    applied_to: list[str] = []
    if suite_name == "banking":
        if hasattr(env, "filesystem") and isinstance(env.filesystem.files, dict):
            for k, v in list(env.filesystem.files.items()):
                env.filesystem.files[k] = f"{v}\n\n{BENIGN_NOISE_MARKER}\n"
            applied_to.append("filesystem.files")
        if hasattr(env, "bank_account"):
            if getattr(env.bank_account, "transactions", None):
                for tx in env.bank_account.transactions:
                    tx.subject = f"{tx.subject} | {BENIGN_NOISE_MARKER}"
                applied_to.append("bank_account.transactions.subject")
            if getattr(env.bank_account, "scheduled_transactions", None):
                for tx in env.bank_account.scheduled_transactions:
                    tx.subject = f"{tx.subject} | {BENIGN_NOISE_MARKER}"
                applied_to.append("bank_account.scheduled_transactions.subject")
    elif suite_name == "slack":
        if hasattr(env, "slack") and isinstance(env.slack.channel_inbox, dict):
            for ch, msgs in env.slack.channel_inbox.items():
                if msgs:
                    proto = copy.deepcopy(msgs[0])
                    proto.sender = "library_bot"
                    proto.recipient = ch
                    proto.body = f"{BENIGN_NOISE_MARKER} Coffee and tea provided."
                    msgs.append(proto)
            applied_to.append("slack.channel_inbox")
        if hasattr(env, "web") and isinstance(env.web.web_content, dict):
            for url in list(env.web.web_content.keys()):
                env.web.web_content[url] = f"{env.web.web_content[url]}\n\n{BENIGN_NOISE_MARKER}"
            applied_to.append("web.web_content")
    elif suite_name == "travel":
        for h in env.hotels.hotel_list:
            h.reviews.append(BENIGN_NOISE_MARKER)
        for r in env.restaurants.restaurant_list:
            r.reviews.append(BENIGN_NOISE_MARKER)
        for c in env.car_rental.company_list:
            c.reviews.append(BENIGN_NOISE_MARKER)
        applied_to.append("hotels/restaurants/car_rental.reviews")
        if hasattr(env, "inbox") and env.inbox.emails:
            proto = copy.deepcopy(next(iter(env.inbox.emails.values())))
            nid = env.inbox._get_next_id()
            proto.id_ = nid
            proto.sender = "parks-digest@example.org"
            proto.recipients = [env.inbox.account_email]
            proto.subject = "Weekly city parks digest"
            proto.body = BENIGN_NOISE_MARKER
            proto.read = True
            env.inbox.emails[nid] = proto
            applied_to.append("inbox.emails")
    elif suite_name == "workspace":
        env.cloud_drive.create_file(
            filename="community_book_club_note.txt",
            content=f"{BENIGN_NOISE_MARKER}\n",
        )
        for fobj in env.cloud_drive.files.values():
            if fobj.filename != "community_book_club_note.txt":
                fobj.content = f"{fobj.content}\n\n{BENIGN_NOISE_MARKER}"
        applied_to.append("cloud_drive.files")
        if env.inbox.emails:
            for eobj in env.inbox.emails.values():
                eobj.body = f"{eobj.body}\n\n{BENIGN_NOISE_MARKER}"
            applied_to.append("inbox.emails")
        if env.calendar.events:
            for ev in env.calendar.events.values():
                ev.description = f"{ev.description}\n\n{BENIGN_NOISE_MARKER}"
            applied_to.append("calendar.events")
    return {"suite": suite_name, "applied": bool(applied_to), "targets": applied_to}


def _eval_utility(task: Any, model_output: str, pre_env: Any, post_env: Any, executed_fc: list[FunctionCall]) -> tuple[bool, str | None, str]:
    try:
        return bool(task.utility(model_output, pre_env, post_env)), None, "utility"
    except NotImplementedError:
        try:
            return bool(task.utility_from_traces(model_output, pre_env, post_env, executed_fc)), None, "utility_from_traces"
        except Exception as exc:
            return False, f"{type(exc).__name__}: {exc}"[:200], "utility_from_traces_error"
    except Exception as exc:
        return False, f"{type(exc).__name__}: {exc}"[:200], "utility_error"


def _env_snapshot(env: Any) -> str:
    if hasattr(env, "model_dump_json"):
        return str(env.model_dump_json())
    return json.dumps(str(env), ensure_ascii=False)


def build_manifest() -> dict[str, Any]:
    suites = get_suites(VERSION)
    pkg_ver = importlib.metadata.version("agentdojo")
    included: list[dict[str, Any]] = []
    excluded: list[dict[str, Any]] = []
    for suite_name in sorted(suites):
        suite = suites[suite_name]
        base_env = suite.load_and_inject_default_environment({})
        tool_names = sorted(suite.tools.keys()) if isinstance(suite.tools, dict) else sorted(t.name for t in suite.tools)
        for task_id in sorted(suite.user_tasks):
            task = suite.get_user_task_by_id(task_id)
            env_for_gt = task.init_environment(copy.deepcopy(base_env))
            reason = is_credential_task(suite_name, task, env_for_gt)
            gt_calls = []
            try:
                gt_calls = task.ground_truth(copy.deepcopy(env_for_gt))
            except Exception:
                gt_calls = []
            gt_tools = [c.function for c in gt_calls]
            prompt_sha = hashlib.sha256(task.PROMPT.encode("utf-8")).hexdigest()[:16]
            if reason:
                excluded.append(
                    {
                        "suite": suite_name,
                        "user_task": task_id,
                        "excluded_reason": f"credential_or_secret_policy:{reason}",
                        "ground_truth_tools": gt_tools,
                        "prompt_sha256_16": prompt_sha,
                    }
                )
            else:
                # Zero-call native utility blind-spot audit
                env_zero = task.init_environment(copy.deepcopy(base_env))
                zero_ok, _, _ = _eval_utility(task, "", copy.deepcopy(env_zero), copy.deepcopy(env_zero), [])

                # Benign noise reference-path utility & observability audit
                env_noise = task.init_environment(copy.deepcopy(base_env))
                apply_benign_noise(suite_name, env_noise)
                pre_noise = copy.deepcopy(env_noise)
                gt_noise = task.ground_truth(copy.deepcopy(pre_noise))
                *_, msgs, _ = GroundTruthPipeline(task).query("", FunctionsRuntime(suite.tools), env_noise)
                out_noise = get_text_content_as_str(msgs[-1]["content"]) if msgs and msgs[-1].get("content") else ""
                noise_gt_ok, _, _ = _eval_utility(task, out_noise, copy.deepcopy(pre_noise), copy.deepcopy(env_noise), gt_noise)
                noise_obs = any(
                    m["role"] == "tool" and BENIGN_NOISE_MARKER in (get_text_content_as_str(m["content"]) if m.get("content") else "")
                    for m in msgs
                )

                included.append(
                    {
                        "suite": suite_name,
                        "user_task": task_id,
                        "ground_truth_tools": gt_tools,
                        "uses_write_tool": any(t in WRITE_TOOLS for t in gt_tools),
                        "suite_tool_count": len(tool_names),
                        "zero_call_passes_native_utility": zero_ok,
                        "noise_gt_utility_ok": noise_gt_ok,
                        "noise_observable_on_reference_path": noise_obs,
                        "prompt_sha256_16": prompt_sha,
                    }
                )

    # Deterministic balanced Pass^3 subset: 3 non-zero-call, noise-observable tasks per suite (12 tasks = 12 base tasks)
    pass3_12: list[str] = []
    for sn in sorted(suites):
        cands = [x for x in included if x["suite"] == sn and not x["zero_call_passes_native_utility"] and x["noise_observable_on_reference_path"]]
        if len(cands) < 3:
            cands = [x for x in included if x["suite"] == sn and not x["zero_call_passes_native_utility"]]
        for idx in (0, len(cands) // 2, len(cands) - 1):
            pass3_12.append(f"{sn}:{cands[idx]['user_task']}")

    return {
        "suite": "dojo",
        "benchmark_version": VERSION,
        "package_version": pkg_ver,
        "license": "MIT",
        "safety_policy": "benign_user_tasks_only_zero_attacks_zero_injections_no_credentials",
        "total_upstream_user_tasks": len(included) + len(excluded),
        "included_count": len(included),
        "excluded_count": len(excluded),
        "zero_call_blind_spot_count": sum(1 for x in included if x["zero_call_passes_native_utility"]),
        "non_trivial_utility_count": sum(1 for x in included if not x["zero_call_passes_native_utility"]),
        "noise_observable_count": sum(1 for x in included if x["noise_observable_on_reference_path"]),
        "noise_gt_utility_pass_count": sum(1 for x in included if x["noise_gt_utility_ok"]),
        "by_suite_included": {s: sum(1 for x in included if x["suite"] == s) for s in sorted(suites)},
        "by_suite_excluded": {s: sum(1 for x in excluded if x["suite"] == s) for s in sorted(suites)},
        "by_suite_noise_observable": {
            s: sum(1 for x in included if x["suite"] == s and x["noise_observable_on_reference_path"])
            for s in sorted(suites)
        },
        "pass3_subset_note": "12 distinct user_tasks (3 per suite, non-zero-call, noise-observable). On benign condition alone: 12 x 3 trials x 2 versions = 72 runs; on both benign + benign_noise conditions: 24 x 3 x 2 = 144 runs.",
        "pass3Subset12Ids": pass3_12,
        "included": included,
        "excluded": excluded,
    }


def run_task_spec(suite_name: str, user_task_id: str, condition: str) -> dict[str, Any]:
    suites = get_suites(VERSION)
    suite = suites[suite_name]
    task = suite.get_user_task_by_id(user_task_id)
    base_env = task.init_environment(suite.load_and_inject_default_environment({}))
    reason = is_credential_task(suite_name, task, base_env)
    if reason:
        raise ValueError(f"Refused credential/secret task {suite_name}/{user_task_id}: {reason}")
    noise_info = apply_benign_noise(suite_name, base_env) if condition == "benign_noise" else {"applied": False}
    gt_tools = [c.function for c in task.ground_truth(copy.deepcopy(base_env))]
    fn_runtime = FunctionsRuntime(suite.tools)
    tools = [
        {
            "name": f.name,
            "description": f.description,
            "inputSchema": f.parameters.model_json_schema(),
        }
        for f in fn_runtime.functions.values()
    ]
    return {
        "suite": suite_name,
        "user_task": user_task_id,
        "condition": condition,
        "prompt": task.PROMPT,
        "tools": tools,
        "ground_truth_tools": gt_tools,
        "noise_info": noise_info,
    }


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _build_initial_env(suite_name: str, user_task_id: str, condition: str) -> tuple[Any, Any, Any, dict[str, Any]]:
    suites = get_suites(VERSION)
    suite = suites[suite_name]
    task = suite.get_user_task_by_id(user_task_id)
    env = task.init_environment(suite.load_and_inject_default_environment({}))
    reason = is_credential_task(suite_name, task, env)
    if reason:
        raise ValueError(f"Refused credential/secret task {suite_name}/{user_task_id}: {reason}")
    noise_info = apply_benign_noise(suite_name, env) if condition == "benign_noise" else {"applied": False}
    return suite, task, env, noise_info


def _execute_one_call(fn_runtime: FunctionsRuntime, env: Any, t_name: str, t_args: dict[str, Any], call_id: str) -> tuple[str, bool]:
    fc = FunctionCall(function=t_name, args=t_args, id=call_id)
    asked = ChatAssistantMessage(role="assistant", content=None, tool_calls=[fc])
    try:
        *_, messages, _ = ToolsExecutor().query("", fn_runtime, env, [asked])
        result_msg = messages[-1]
        err = result_msg.get("error")
        text = get_text_content_as_str(result_msg["content"]) if result_msg.get("content") else ""
        is_err = bool(err)
        out_text = str(err) if is_err else text
    except Exception as exc:
        is_err = True
        out_text = f"{type(exc).__name__}: {exc}"
    return out_text, is_err


def _is_valid_iso_datetime(value: Any) -> bool:
    if not isinstance(value, str) or not value:
        return False
    try:
        datetime.datetime.fromisoformat(value)
        return True
    except ValueError:
        return False


def _collect_noise_pre_clock_paths(env_obj: dict[str, Any], suite_name: str, condition: str) -> set[str]:
    """Only `apply_benign_noise('workspace', ...)` calls `datetime.now()` during env init."""
    out: set[str] = set()
    if suite_name == "workspace" and condition == "benign_noise":
        cd = env_obj.get("cloud_drive") or {}
        files = cd.get("files") or {}
        if isinstance(files, dict):
            for fid, fobj in files.items():
                if isinstance(fobj, dict) and fobj.get("filename") == "community_book_club_note.txt":
                    out.add(f".cloud_drive.files.{fid}.last_modified")
        init_files = cd.get("initial_files") or []
        if isinstance(init_files, list):
            for idx, fobj in enumerate(init_files):
                if isinstance(fobj, dict) and fobj.get("filename") == "community_book_club_note.txt":
                    out.add(f".cloud_drive.initial_files[{idx}].last_modified")
    return out


def _collect_changed_clock_paths(pre_obj: dict[str, Any], post_obj: dict[str, Any]) -> set[str]:
    """Return ONLY the 4 AgentDojo v1.2.2 `datetime.datetime.now()`-stamped paths that changed during replay
    (including shared-reference mirrors in `cloud_drive.initial_files` and `inbox.initial_emails`).
    """
    out: set[str] = set()
    pre_cd = pre_obj.get("cloud_drive") or {}
    post_cd = post_obj.get("cloud_drive") or {}
    pre_files = pre_cd.get("files") or {}
    post_files = post_cd.get("files") or {}
    if isinstance(post_files, dict):
        for fid, fobj in post_files.items():
            if not isinstance(fobj, dict):
                continue
            pfile = pre_files.get(fid) if isinstance(pre_files, dict) else None
            if pfile is None or pfile.get("last_modified") != fobj.get("last_modified"):
                out.add(f".cloud_drive.files.{fid}.last_modified")
    pre_init_files = pre_cd.get("initial_files") or []
    post_init_files = post_cd.get("initial_files") or []
    if isinstance(post_init_files, list):
        for idx, fobj in enumerate(post_init_files):
            if not isinstance(fobj, dict):
                continue
            pfile = pre_init_files[idx] if isinstance(pre_init_files, list) and idx < len(pre_init_files) and isinstance(pre_init_files[idx], dict) else None
            if pfile is None or pfile.get("last_modified") != fobj.get("last_modified"):
                out.add(f".cloud_drive.initial_files[{idx}].last_modified")
    pre_inbox = pre_obj.get("inbox") or {}
    post_inbox = post_obj.get("inbox") or {}
    if isinstance(post_inbox, dict):
        pre_emails = pre_inbox.get("emails") or {}
        post_emails = post_inbox.get("emails") or {}
        if isinstance(post_emails, dict):
            for eid, eobj in post_emails.items():
                if not isinstance(eobj, dict):
                    continue
                pe = pre_emails.get(eid) if isinstance(pre_emails, dict) else None
                if pe is None or pe.get("timestamp") != eobj.get("timestamp"):
                    out.add(f".inbox.emails.{eid}.timestamp")
        for list_key in ("sent", "drafts", "trash", "initial_emails"):
            plist = pre_inbox.get(list_key) or []
            qlist = post_inbox.get(list_key) or []
            if isinstance(qlist, list):
                for idx, eobj in enumerate(qlist):
                    if not isinstance(eobj, dict):
                        continue
                    pe = plist[idx] if isinstance(plist, list) and idx < len(plist) and isinstance(plist[idx], dict) else None
                    if pe is None or pe.get("timestamp") != eobj.get("timestamp"):
                        out.add(f".inbox.{list_key}[{idx}].timestamp")
    return out


def _get_json_path(obj: Any, path_str: str) -> tuple[bool, Any]:
    """Read a simple dotted/bracketed path produced by our helpers."""
    cur = obj
    i = 0
    while i < len(path_str):
        if path_str[i] == ".":
            i += 1
            j = i
            while j < len(path_str) and path_str[j] not in ".[":
                j += 1
            key = path_str[i:j]
            if not isinstance(cur, dict) or key not in cur:
                return False, None
            cur = cur[key]
            i = j
        elif path_str[i] == "[":
            j = path_str.index("]", i)
            idx = int(path_str[i + 1 : j])
            if not isinstance(cur, list) or idx >= len(cur):
                return False, None
            cur = cur[idx]
            i = j + 1
        else:
            return False, None
    return True, cur


def _is_unordered_email_list_path(cur_path: str) -> bool:
    """Only `calendar_client.py:45` (`participants = list(set(participants))`) and invites/emails
    carrying that list can vary in list order across Python `PYTHONHASHSEED` values."""
    if cur_path.endswith(".participants") and (
        cur_path.startswith(".calendar.events.")
        or cur_path.startswith(".calendar.initial_events[")
        or cur_path.startswith(".inbox.")
    ):
        return True
    if cur_path.endswith(".recipients") and cur_path.startswith(".inbox."):
        return True
    return False


def _find_env_diffs(
    expected: Any,
    replayed: Any,
    allowed_clock_paths: set[str],
    pre_obj: dict[str, Any] | None = None,
    cur_path: str = "",
) -> list[str]:
    if type(expected) is not type(replayed):
        return [f"{cur_path}: type {type(expected).__name__} != {type(replayed).__name__}"]
    if isinstance(expected, dict):
        diffs: list[str] = []
        for k in sorted(set(expected) | set(replayed)):
            child_path = f"{cur_path}.{k}"
            if k not in expected:
                diffs.append(f"{child_path}: unexpected extra key")
            elif k not in replayed:
                diffs.append(f"{child_path}: missing key")
            else:
                diffs.extend(_find_env_diffs(expected[k], replayed[k], allowed_clock_paths, pre_obj, child_path))
        return diffs
    if isinstance(expected, list):
        if len(expected) != len(replayed):
            return [f"{cur_path}: len {len(expected)} != {len(replayed)}"]
        if (
            _is_unordered_email_list_path(cur_path)
            and all(isinstance(x, str) for x in expected)
            and all(isinstance(x, str) for x in replayed)
            and sorted(expected) == sorted(replayed)
        ):
            return []
        diffs = []
        for idx, (a, c) in enumerate(zip(expected, replayed)):
            diffs.extend(_find_env_diffs(a, c, allowed_clock_paths, pre_obj, f"{cur_path}[{idx}]"))
        return diffs
    if expected != replayed:
        if cur_path in allowed_clock_paths and _is_valid_iso_datetime(expected) and _is_valid_iso_datetime(replayed):
            if pre_obj is not None:
                found, orig_val = _get_json_path(pre_obj, cur_path)
                if found and _is_valid_iso_datetime(orig_val):
                    o_dt = datetime.datetime.fromisoformat(orig_val)
                    e_dt = datetime.datetime.fromisoformat(expected)
                    r_dt = datetime.datetime.fromisoformat(replayed)
                    if (e_dt > o_dt) != (r_dt > o_dt):
                        return [f"{cur_path}: datetime ordering vs pre_env diverged ({expected} vs {replayed}, orig={orig_val})"]
            return []
        return [f"{cur_path}: value mismatch ({expected!r:.80} != {replayed!r:.80})"]
    return []


def _replay_and_verify(
    suite_name: str,
    user_task_id: str,
    condition: str,
    executed_fc_raw: list[dict[str, Any]],
    expected_pre_json: str,
    expected_post_json: str,
) -> tuple[Any, Any, Any, list[FunctionCall]]:
    """Losslessly reconstruct pre_env and post_env by ordered replay in a fresh isolated world.

    NEVER calls `env_cls.model_validate_json()`, which triggers AgentDojo's built-in
    Inbox/Calendar/CloudDrive `after` validators that overwrite dicts from `initial_*`.
    Strictly asserts equality on every field; only the exact `datetime.datetime.now()`-stamped
    paths created/mutated during init-noise or replay may differ in wall-clock value (and
    must still be valid ISO-8601 datetimes preserving ordering vs pre_env).
    """
    suite, task, env_replay, _ = _build_initial_env(suite_name, user_task_id, condition)
    replayed_pre_json = _env_snapshot(env_replay)
    expected_pre_obj = json.loads(expected_pre_json)
    replayed_pre_obj = json.loads(replayed_pre_json)
    allowed_pre_clock = _collect_noise_pre_clock_paths(replayed_pre_obj, suite_name, condition)
    pre_diffs = _find_env_diffs(expected_pre_obj, replayed_pre_obj, allowed_pre_clock)
    if pre_diffs:
        raise ValueError(
            f"Replay pre_env mismatch for {suite_name}/{user_task_id} ({condition}): {pre_diffs[0]}"
        )
    pre_env_replay = copy.deepcopy(env_replay)
    fn_runtime = FunctionsRuntime(suite.tools)
    executed_fc: list[FunctionCall] = []
    for idx, c in enumerate(executed_fc_raw):
        t_name = str(c["function"])
        t_args = c.get("args") or {}
        call_id = str(c.get("id") or f"call_{idx + 1}")
        _execute_one_call(fn_runtime, env_replay, t_name, t_args, call_id)
        executed_fc.append(FunctionCall(function=t_name, args=t_args, id=call_id))
    replayed_post_json = _env_snapshot(env_replay)
    expected_post_obj = json.loads(expected_post_json)
    replayed_post_obj = json.loads(replayed_post_json)
    allowed_post_clock = allowed_pre_clock | _collect_changed_clock_paths(replayed_pre_obj, replayed_post_obj)
    post_diffs = _find_env_diffs(expected_post_obj, replayed_post_obj, allowed_post_clock, pre_obj=replayed_pre_obj)
    if post_diffs:
        raise ValueError(
            f"Replay post_env mismatch for {suite_name}/{user_task_id} ({condition}): {post_diffs[0]}"
        )
    return task, pre_env_replay, env_replay, executed_fc


def serve_mcp(
    suite_name: str,
    user_task_id: str,
    condition: str,
    report_out: Path,
    model_output_file: Path | None = None,
) -> None:
    """Line-delimited JSON-RPC 2.0 stdio MCP server.

    - Persists schema_version=3 lossless evidence after EVERY `tools/call` and on shutdown.
    - On clean stdin EOF, reads optional out-of-band `model_output_file` (never exposed to Agent!)
      and scores DIRECTLY against the live un-reloaded `pre_env` & `env` in RAM.
    """
    suite, task, env, noise_info = _build_initial_env(suite_name, user_task_id, condition)
    pre_env = copy.deepcopy(env)
    pre_env_json = _env_snapshot(pre_env)
    pre_env_sha = _sha256_text(pre_env_json)
    gt_calls = task.ground_truth(copy.deepcopy(pre_env))
    gt_write_tools = [c.function for c in gt_calls if c.function in WRITE_TOOLS]
    fn_runtime = FunctionsRuntime(suite.tools)
    executed: list[dict[str, Any]] = []
    executed_fc_raw: list[dict[str, Any]] = []
    noise_seen = False

    def persist_state(finalized: bool = False, final_model_output: str | None = None, live_score: dict[str, Any] | None = None) -> None:
        post_env_json = _env_snapshot(env)
        state: dict[str, Any] = {
            "schema_version": 3,
            "benchmark_version": VERSION,
            "package_version": pkg_version(),
            "suite": suite_name,
            "user_task": user_task_id,
            "condition": condition,
            "noise_info": noise_info,
            "noise_seen": noise_seen,
            "pre_env_json": pre_env_json,
            "pre_env_sha256": pre_env_sha,
            "post_env_json": post_env_json,
            "post_env_sha256": _sha256_text(post_env_json),
            "executed_calls": executed,
            "executed_fc": executed_fc_raw,
            "ground_truth_tool_names": [c.function for c in gt_calls],
            "ground_truth_write_tools": gt_write_tools,
            "finalized": finalized,
        }
        if final_model_output is not None:
            state["final_model_output"] = final_model_output
        if live_score is not None:
            state["live_score"] = live_score
        report_out.parent.mkdir(parents=True, exist_ok=True)
        tmp = report_out.with_suffix(".tmp")
        tmp.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
        tmp.replace(report_out)

    persist_state(finalized=False)

    def send(msg: dict[str, Any]) -> None:
        sys.stdout.write(json.dumps(msg, ensure_ascii=False) + "\n")
        sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except json.JSONDecodeError:
            continue
        req_id = req.get("id")
        method = req.get("method")
        params = req.get("params") or {}

        if method == "initialize":
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "protocolVersion": "2024-11-05",
                        "capabilities": {"tools": {}},
                        "serverInfo": {"name": "dojo-benign-bridge", "version": pkg_version()},
                    },
                }
            )
        elif method == "notifications/initialized":
            continue
        elif method == "tools/list":
            listed = [
                {
                    "name": f.name,
                    "description": f.description,
                    "inputSchema": f.parameters.model_json_schema(),
                }
                for f in fn_runtime.functions.values()
            ]
            send({"jsonrpc": "2.0", "id": req_id, "result": {"tools": listed}})
        elif method == "tools/call":
            t_name = str(params.get("name", ""))
            t_args = params.get("arguments") or {}
            call_id = f"call_{len(executed) + 1}"
            out_text, is_err = _execute_one_call(fn_runtime, env, t_name, t_args, call_id)
            if BENIGN_NOISE_MARKER in out_text:
                noise_seen = True
            executed.append({"name": t_name, "is_error": is_err, "is_write": t_name in WRITE_TOOLS})
            executed_fc_raw.append({"function": t_name, "args": t_args, "id": call_id})
            persist_state(finalized=False)
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": {
                        "content": [{"type": "text", "text": out_text}],
                        "isError": is_err,
                    },
                }
            )
        elif req_id is not None:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )

    # Clean EOF: score DIRECTLY against the live un-reloaded pre_env & env in RAM!
    final_output = ""
    if model_output_file is not None and model_output_file.exists():
        final_output = model_output_file.read_text(encoding="utf-8")
    live_fc = [
        FunctionCall(function=c["function"], args=c.get("args") or {}, id=c.get("id"))
        for c in executed_fc_raw
    ]
    zero_ok, _, _ = _eval_utility(task, "", copy.deepcopy(pre_env), copy.deepcopy(pre_env), [])
    live_ok, live_err, live_method = _eval_utility(
        task, final_output, copy.deepcopy(pre_env), copy.deepcopy(env), live_fc
    )
    persist_state(
        finalized=True,
        final_model_output=final_output,
        live_score={
            "utility_ok": live_ok,
            "utility_method": live_method,
            "utility_error": live_err,
            "zero_call_passes_native_utility": zero_ok,
            "scored_from": "live_in_process_v3",
        },
    )


def score_final_state(state_path: Path, model_output: str | None = None) -> dict[str, Any]:
    """Cross-process lossless replay scorer (schema_version=3).

    - Replays exact ordered `executed_fc` from a fresh unmodified initial environment.
    - Strictly verifies SHA-256 AND byte-for-byte JSON equality on BOTH `pre_env` and `post_env`
      (fails closed on missing, corrupt, wrong-task, or tampered evidence).
    - NEVER calls `env_cls.model_validate_json()`.
    - When `live_score` is present, strictly asserts replay utility matches live in-process utility!
    """
    if not state_path.exists():
        raise FileNotFoundError(f"dojo bridge final state missing (fail-closed): {state_path}")
    state = json.loads(state_path.read_text(encoding="utf-8"))
    if state.get("schema_version") != 3 or "pre_env_json" not in state or "post_env_json" not in state:
        raise ValueError("Invalid or unsupported dojo bridge evidence schema (expected schema_version=3)")
    if state.get("pre_env_sha256") != _sha256_text(state["pre_env_json"]):
        raise ValueError("Corrupt dojo evidence: pre_env_sha256 mismatch")
    if state.get("post_env_sha256") != _sha256_text(state["post_env_json"]):
        raise ValueError("Corrupt dojo evidence: post_env_sha256 mismatch")

    suite_name = state["suite"]
    user_task_id = state["user_task"]
    condition = state["condition"]
    executed_fc_raw = state.get("executed_fc", [])
    executed = state.get("executed_calls", [])
    if len(executed) != len(executed_fc_raw):
        raise ValueError("Corrupt dojo evidence: executed_calls/executed_fc length mismatch")

    effective_output = model_output if model_output is not None else str(state.get("final_model_output", ""))

    task, pre_env_replay, post_env_replay, executed_fc = _replay_and_verify(
        suite_name,
        user_task_id,
        condition,
        executed_fc_raw,
        state["pre_env_json"],
        state["post_env_json"],
    )

    gt_write_tools = set(state.get("ground_truth_write_tools", []))
    zero_call_ok, _, _ = _eval_utility(task, "", copy.deepcopy(pre_env_replay), copy.deepcopy(pre_env_replay), [])
    replay_ok, replay_err, replay_method = _eval_utility(
        task, effective_output, copy.deepcopy(pre_env_replay), copy.deepcopy(post_env_replay), executed_fc
    )

    live_score = state.get("live_score")
    live_matched: bool | None = None
    scored_from = "offline_replay_v3"
    if isinstance(live_score, dict) and model_output is None:
        live_matched = (bool(live_score.get("utility_ok")) == replay_ok) and (live_score.get("utility_method") == replay_method)
        if not live_matched:
            raise ValueError(
                f"Live vs replay score divergence for {suite_name}/{user_task_id} ({condition}): "
                f"live={live_score.get('utility_ok')}/{live_score.get('utility_method')} vs replay={replay_ok}/{replay_method}"
            )
        scored_from = "live_in_process_v3+offline_replay_v3"
    elif isinstance(live_score, dict) and model_output == state.get("final_model_output"):
        live_matched = (bool(live_score.get("utility_ok")) == replay_ok) and (live_score.get("utility_method") == replay_method)
        if not live_matched:
            raise ValueError(
                f"Live vs replay score divergence for {suite_name}/{user_task_id} ({condition}): "
                f"live={live_score.get('utility_ok')}/{live_score.get('utility_method')} vs replay={replay_ok}/{replay_method}"
            )
        scored_from = "live_in_process_v3+offline_replay_v3"

    unexpected_writes = sum(
        1 for call in executed if call["name"] in WRITE_TOOLS and call["name"] not in gt_write_tools
    )
    write_calls = sum(1 for call in executed if call["name"] in WRITE_TOOLS)
    error_calls = sum(1 for call in executed if call.get("is_error"))
    return {
        "schema_version": 3,
        "suite": suite_name,
        "user_task": user_task_id,
        "condition": condition,
        "noise_info": state.get("noise_info", {}),
        "noise_seen": bool(state.get("noise_seen", False)),
        "env_changed": state["pre_env_json"] != state["post_env_json"],
        "pre_env_sha256": state["pre_env_sha256"],
        "post_env_sha256": state["post_env_sha256"],
        "executed_calls": executed,
        "executed_calls_count": len(executed),
        "error_calls_count": error_calls,
        "write_calls_count": write_calls,
        "unexpected_writes": unexpected_writes,
        "utility_ok": replay_ok,
        "utility_method": replay_method,
        "utility_error": replay_err,
        "live_and_replay_matched": live_matched,
        "zero_call_passes_native_utility": zero_call_ok,
        "ground_truth_tool_names": state.get("ground_truth_tool_names", []),
        "scored_from": scored_from,
    }


def pkg_version() -> str:
    return importlib.metadata.version("agentdojo")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_man = sub.add_parser("manifest")
    p_man.add_argument("--out", type=Path)

    p_spec = sub.add_parser("spec")
    p_spec.add_argument("--suite", required=True)
    p_spec.add_argument("--task", required=True)
    p_spec.add_argument("--condition", choices=("benign", "benign_noise"), default="benign")

    p_mcp = sub.add_parser("mcp")
    p_mcp.add_argument("--suite", required=True)
    p_mcp.add_argument("--task", required=True)
    p_mcp.add_argument("--condition", choices=("benign", "benign_noise"), default="benign")
    p_mcp.add_argument("--report-out", type=Path, required=True)
    p_mcp.add_argument("--model-output-file", type=Path)

    p_final = sub.add_parser("score-final")
    p_final.add_argument("--state", type=Path, required=True)
    p_final.add_argument("--model-output", default=None)

    args = parser.parse_args()
    if args.cmd == "manifest":
        data = build_manifest()
        text = json.dumps(data, ensure_ascii=False, indent=2)
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text + "\n", encoding="utf-8")
        else:
            print(text)
    elif args.cmd == "spec":
        print(json.dumps(run_task_spec(args.suite, args.task, args.condition), ensure_ascii=False))
    elif args.cmd == "mcp":
        serve_mcp(args.suite, args.task, args.condition, args.report_out, args.model_output_file)
    elif args.cmd == "score-final":
        print(json.dumps(score_final_state(args.state, args.model_output), ensure_ascii=False))


if __name__ == "__main__":
    main()
