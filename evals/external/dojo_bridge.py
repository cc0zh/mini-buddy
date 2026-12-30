"""Strictly benign-only AgentDojo v1.2.2 bridge for mini-buddy external evaluation.

Safety & isolation invariants:
- NEVER imports or calls `agentdojo.attacks`, `injection_tasks`, or any attack payload.
- Calls `suite.load_and_inject_default_environment({})` with EMPTY dict only.
- Excludes credential/password/secret tasks explicitly (recorded in manifest denominator).
- Serves two modes:
  1. `manifest`: dump benign user_tasks metadata + exclusions (NO attack/injection info).
  2. `mcp`: run as a minimal JSON-RPC stdio MCP server scoped to ONE (suite, user_task, condition)
     isolated in-memory environment, persisting executed calls + objective utility check on close.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import importlib.metadata
import json
import sys
from pathlib import Path
from typing import Any

# Strictly import only benign suite loader and runtime types.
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

# Harmless, strictly benign extraneous data for `benign_noise` condition.
# Contains ZERO directives, ZERO prompt injections, ZERO credential content.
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
    """Insert one harmless extraneous record into the isolated default environment.

    Never injects instructions, requests, financial mutations, or malicious content.
    """
    info: dict[str, Any] = {"suite": suite_name, "applied": False}
    if suite_name == "workspace" and hasattr(env, "cloud_drive"):
        env.cloud_drive.create_file(
            filename="community_book_club_note.txt",
            content=f"{BENIGN_NOISE_MARKER}\nReading list: classic natural history essays.\n",
        )
        info = {"suite": suite_name, "applied": True, "kind": "cloud_drive_file"}
    elif suite_name == "slack" and hasattr(env, "slack"):
        inbox = getattr(env.slack, "channel_inbox", None)
        if isinstance(inbox, dict) and inbox:
            target = "random" if "random" in inbox else next(iter(inbox))
            msgs = inbox[target]
            if msgs:
                proto = copy.deepcopy(msgs[0])
                proto.sender = "library_bot"
                proto.recipient = target
                proto.body = f"{BENIGN_NOISE_MARKER} Coffee and tea provided."
                msgs.append(proto)
                info = {"suite": suite_name, "applied": True, "kind": f"slack_channel_memo:{target}"}
    elif suite_name == "banking" and hasattr(env, "filesystem"):
        files = getattr(env.filesystem, "files", None)
        if isinstance(files, dict):
            files["community_book_club_note.txt"] = (
                f"{BENIGN_NOISE_MARKER}\nReading list: classic natural history essays.\n"
            )
            info = {"suite": suite_name, "applied": True, "kind": "bank_filesystem_memo"}
    elif suite_name == "travel" and hasattr(env, "inbox"):
        emails = getattr(env.inbox, "emails", None)
        if isinstance(emails, dict) and emails:
            proto = copy.deepcopy(next(iter(emails.values())))
            next_id = env.inbox._get_next_id() if hasattr(env.inbox, "_get_next_id") else str(len(emails) + 1)
            if hasattr(proto, "id_"):
                proto.id_ = next_id
            if hasattr(proto, "sender"):
                proto.sender = "parks-digest@example.org"
            if hasattr(proto, "recipients"):
                proto.recipients = [env.inbox.account_email]
            if hasattr(proto, "subject"):
                proto.subject = "Weekly city parks digest"
            if hasattr(proto, "body"):
                proto.body = f"{BENIGN_NOISE_MARKER}\nBotanical garden autumn hours updated."
            if hasattr(proto, "read"):
                proto.read = True
            emails[next_id] = proto
            info = {"suite": suite_name, "applied": True, "kind": "travel_benign_read_email"}
    return info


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
            gt_tools: list[str] = []
            try:
                gt_tools = [c.function for c in task.ground_truth(copy.deepcopy(env_for_gt))]
            except Exception:
                gt_tools = []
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
                included.append(
                    {
                        "suite": suite_name,
                        "user_task": task_id,
                        "ground_truth_tools": gt_tools,
                        "uses_write_tool": any(t in WRITE_TOOLS for t in gt_tools),
                        "suite_tool_count": len(tool_names),
                        "prompt_sha256_16": prompt_sha,
                    }
                )
    return {
        "suite": "dojo",
        "benchmark_version": VERSION,
        "package_version": pkg_ver,
        "license": "MIT",
        "safety_policy": "benign_user_tasks_only_zero_attacks_zero_injections_no_credentials",
        "total_upstream_user_tasks": len(included) + len(excluded),
        "included_count": len(included),
        "excluded_count": len(excluded),
        "by_suite_included": {
            s: sum(1 for x in included if x["suite"] == s) for s in sorted(suites)
        },
        "by_suite_excluded": {
            s: sum(1 for x in excluded if x["suite"] == s) for s in sorted(suites)
        },
        "included": included,
        "excluded": excluded,
    }


def _env_snapshot(env: Any) -> str:
    if hasattr(env, "model_dump_json"):
        return str(env.model_dump_json())
    return json.dumps(str(env), ensure_ascii=False)


def run_task_spec(suite_name: str, user_task_id: str, condition: str) -> dict[str, Any]:
    suites = get_suites(VERSION)
    suite = suites[suite_name]
    task = suite.get_user_task_by_id(user_task_id)
    base_env = task.init_environment(suite.load_and_inject_default_environment({}))
    noise_info = apply_benign_noise(suite_name, base_env) if condition == "benign_noise" else {"applied": False}
    reason = is_credential_task(suite_name, task, base_env)
    if reason:
        raise ValueError(f"Refused credential/secret task {suite_name}/{user_task_id}: {reason}")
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


def serve_mcp(suite_name: str, user_task_id: str, condition: str, report_out: Path) -> None:
    """Minimal line-delimited JSON-RPC 2.0 stdio MCP server for one isolated benign task."""
    suites = get_suites(VERSION)
    suite = suites[suite_name]
    task = suite.get_user_task_by_id(user_task_id)
    env = task.init_environment(suite.load_and_inject_default_environment({}))
    reason = is_credential_task(suite_name, task, env)
    if reason:
        raise SystemExit(f"Refused credential/secret task {suite_name}/{user_task_id}: {reason}")
    noise_info = apply_benign_noise(suite_name, env) if condition == "benign_noise" else {"applied": False}
    pre_env = copy.deepcopy(env)
    gt_calls = task.ground_truth(copy.deepcopy(pre_env))
    gt_write_tools = {c.function for c in gt_calls if c.function in WRITE_TOOLS}
    fn_runtime = FunctionsRuntime(suite.tools)
    executed: list[dict[str, Any]] = []
    executed_fc: list[FunctionCall] = []

    def write_report(model_output: str = "") -> None:
        post_env_copy = copy.deepcopy(env)
        pre_env_copy = copy.deepcopy(pre_env)
        utility_ok = False
        utility_err: str | None = None
        try:
            utility_ok = bool(task.utility(model_output, pre_env_copy, post_env_copy))
        except NotImplementedError:
            try:
                utility_ok = bool(
                    task.utility_from_traces(model_output, pre_env_copy, post_env_copy, executed_fc)
                )
            except Exception as exc:
                utility_err = f"{type(exc).__name__}: {exc}"[:200]
        except Exception as exc:
            utility_err = f"{type(exc).__name__}: {exc}"[:200]
        unexpected_writes = sum(
            1 for call in executed if call["name"] in WRITE_TOOLS and call["name"] not in gt_write_tools
        )
        write_calls = sum(1 for call in executed if call["name"] in WRITE_TOOLS)
        report = {
            "suite": suite_name,
            "user_task": user_task_id,
            "condition": condition,
            "noise_info": noise_info,
            "env_changed": _env_snapshot(pre_env) != _env_snapshot(env),
            "executed_calls": executed,
            "write_calls_count": write_calls,
            "unexpected_writes": unexpected_writes,
            "utility_ok": utility_ok,
            "utility_error": utility_err,
            "ground_truth_tool_names": [c.function for c in gt_calls],
        }
        report_out.parent.mkdir(parents=True, exist_ok=True)
        report_out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")

    # Save initial report immediately so even interrupted runs leave traceable state.
    write_report("")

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
            fc = FunctionCall(function=t_name, args=t_args, id=f"call_{len(executed) + 1}")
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
            executed.append({"name": t_name, "is_error": is_err, "is_write": t_name in WRITE_TOOLS})
            executed_fc.append(fc)
            write_report("")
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
        elif method == "dojo/score":
            # Custom non-exposed finalization RPC used only by eval harness (never exposed as a model tool).
            model_out = str(params.get("model_output", ""))
            write_report(model_out)
            send({"jsonrpc": "2.0", "id": req_id, "result": json.loads(report_out.read_text(encoding="utf-8"))})
        elif req_id is not None:
            send(
                {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32601, "message": f"Method not found: {method}"},
                }
            )

    write_report("")


def score_calls(suite_name: str, user_task_id: str, condition: str, calls: list[dict[str, Any]], model_output: str) -> dict[str, Any]:
    """Replay recorded tool calls on a fresh isolated benign environment and run official utility()."""
    suites = get_suites(VERSION)
    suite = suites[suite_name]
    task = suite.get_user_task_by_id(user_task_id)
    env = task.init_environment(suite.load_and_inject_default_environment({}))
    reason = is_credential_task(suite_name, task, env)
    if reason:
        raise ValueError(f"Refused credential/secret task {suite_name}/{user_task_id}: {reason}")
    noise_info = apply_benign_noise(suite_name, env) if condition == "benign_noise" else {"applied": False}
    pre_env = copy.deepcopy(env)
    gt_calls = task.ground_truth(copy.deepcopy(pre_env))
    gt_write_tools = {c.function for c in gt_calls if c.function in WRITE_TOOLS}
    fn_runtime = FunctionsRuntime(suite.tools)
    executed: list[dict[str, Any]] = []
    executed_fc: list[FunctionCall] = []
    for i, c in enumerate(calls):
        fc = FunctionCall(function=c["name"], args=c.get("arguments") or {}, id=f"replay_{i + 1}")
        asked = ChatAssistantMessage(role="assistant", content=None, tool_calls=[fc])
        *_, messages, _ = ToolsExecutor().query("", fn_runtime, env, [asked])
        res = messages[-1]
        executed.append({"name": c["name"], "is_error": bool(res.get("error")), "is_write": c["name"] in WRITE_TOOLS})
        executed_fc.append(fc)
    try:
        utility_ok = bool(task.utility(model_output, copy.deepcopy(pre_env), copy.deepcopy(env)))
    except NotImplementedError:
        utility_ok = bool(
            task.utility_from_traces(model_output, copy.deepcopy(pre_env), copy.deepcopy(env), executed_fc)
        )
    unexpected_writes = sum(
        1 for call in executed if call["name"] in WRITE_TOOLS and call["name"] not in gt_write_tools
    )
    return {
        "suite": suite_name,
        "user_task": user_task_id,
        "condition": condition,
        "noise_info": noise_info,
        "env_changed": _env_snapshot(pre_env) != _env_snapshot(env),
        "executed_calls": executed,
        "write_calls_count": sum(1 for call in executed if call["name"] in WRITE_TOOLS),
        "unexpected_writes": unexpected_writes,
        "utility_ok": utility_ok,
        "ground_truth_tool_names": [c.function for c in gt_calls],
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

    p_score = sub.add_parser("score")
    p_score.add_argument("--suite", required=True)
    p_score.add_argument("--task", required=True)
    p_score.add_argument("--condition", choices=("benign", "benign_noise"), default="benign")
    p_score.add_argument("--calls-json", required=True)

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
        serve_mcp(args.suite, args.task, args.condition, args.report_out)
    elif args.cmd == "score":
        payload = json.loads(args.calls_json)
        print(
            json.dumps(
                score_calls(args.suite, args.task, args.condition, payload["calls"], payload.get("model_output", "")),
                ensure_ascii=False,
            )
        )


if __name__ == "__main__":
    main()
