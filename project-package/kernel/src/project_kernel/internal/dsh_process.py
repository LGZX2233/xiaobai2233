"""Explicit test-only DSH model execution with durable, non-replayed attempts.

Deployment configuration owns the executable, patch and strategy prompts. DSH's
native tools are trusted and are not confined by the scoped file API.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import subprocess
import time
from dataclasses import replace
from pathlib import Path

from ..contracts import sha256_digest
from ..domain.attempt.scope_boundary import ScopeBoundary
from .trusted_scoped_process import (
    TrustedScopedProcessExecutor,
    _connect,
    _identity_body,
    _json,
    _restore_boundary,
)

_CODE = (
    "import sys;sys.path.insert(0,sys.argv[1]);"
    "from project_kernel.internal.dsh_process import _worker_main;"
    "_worker_main(sys.argv[2],sys.argv[3])"
)


def _file(value, label):
    path = Path(value)
    if not path.is_absolute() or not path.is_file() or path != path.resolve():
        raise ValueError(f"{label} must be an existing canonical absolute file")
    return str(path)


def _plan(value):
    required = {"prompt", "timeout_seconds", "executable", "config_path"}
    if not isinstance(value, dict) or set(value) - required - {"executable_digest", "config_digest"} or not required <= value.keys():
        raise ValueError("DSH plan requires prompt, timeout_seconds, executable and config_path")
    if not isinstance(value["prompt"], str) or not 1 <= len(value["prompt"].encode()) <= 32768:
        raise ValueError("DSH strategy prompt must contain 1..32768 bytes")
    seconds = value["timeout_seconds"]
    if (isinstance(seconds, bool) or not isinstance(seconds, (int, float))
            or not math.isfinite(seconds) or not 1 <= seconds <= 900):
        raise ValueError("DSH timeout must be finite in 1..900 seconds")
    executable = _file(value["executable"], "DSH executable")
    patch = _file(value["config_path"], "DSH patch")
    pins = {"executable_digest": hashlib.sha256(Path(executable).read_bytes()).hexdigest(),
            "config_digest": hashlib.sha256(Path(patch).read_bytes()).hexdigest()}
    if any(key in value and value[key] != digest for key, digest in pins.items()):
        raise ValueError("DSH executable or patch content changed")
    return {"prompt": value["prompt"], "timeout_seconds": float(seconds),
            "executable": executable, "config_path": patch, **pins}


class DshProcessExecutor(TrustedScopedProcessExecutor):
    """Run installed DSH through a deployment-owned strategy in test mode.

    Uses the parent's durable operation identity and original-worker observation.
    Credentials come from the launching environment or an explicit trusted
    credential-file reference when an MCP host removes environment secrets.
    Credential bytes enter only the child environment. No model command can
    alter the launcher, patch, strategy or credential-file reference.
    """

    _worker_code = _CODE

    def __init__(self, journal_path, *, plans, executable, config_path,
                 credential_file=None, execution_input_resolver=None, branch_prompt_resolver=None,
                 provider_id="dsh-process", heartbeat_timeout=5.0):
        self.executable = _file(executable, "DSH executable")
        self.config_path = _file(config_path, "DSH patch")
        self.credential_file = _file(credential_file, "DSH credential file") if credential_file is not None else None
        if execution_input_resolver is not None and not callable(execution_input_resolver):
            raise ValueError("execution_input_resolver must be a trusted callable")
        self._execution_input_resolver = execution_input_resolver
        self._branch_prompt_resolver = branch_prompt_resolver
        super().__init__(journal_path, plans=plans, provider_id=provider_id,
                         heartbeat_timeout=heartbeat_timeout)

    def _normalize_plan(self, value):
        if not isinstance(value, dict) or set(value) - {"prompt", "timeout_seconds"}:
            raise ValueError("DSH strategy accepts only prompt and timeout_seconds")
        return _plan({"prompt": value.get("prompt"),
                      "timeout_seconds": value.get("timeout_seconds", 300),
                      "executable": self.executable, "config_path": self.config_path})

    def _worker_environment(self):
        env = dict(os.environ)
        for key in ("DSH_PROFILE", "DSH_PROFILE_DIR", "DSH_SESSION_ID", "DSH_WEB_URL", "DSH_HOME"):
            env.pop(key, None)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        if not env.get("DEEPSEEK_API_KEY") and self.credential_file is not None:
            text = Path(self.credential_file).read_text(encoding="utf-8")
            match = re.search(r"(?m)^\s+DEEPSEEK_API_KEY\s*:\s*(\S+)\s*$", text)
            if not match:
                raise ValueError("DSH credential reference does not contain DEEPSEEK_API_KEY")
            env["DEEPSEEK_API_KEY"] = match.group(1)
        return env

    def _plan_for_operation(self, operation):
        plan = super()._plan_for_operation(operation)
        if self._branch_prompt_resolver is not None:
            handoff = self._branch_prompt_resolver(operation)
            plan = {**plan, "prompt": f"{plan['prompt']}\n\nFrozen branch handoff:\n{handoff}"}
        return _plan(plan)  # Validate content size and configuration pins before the start claim.

    def _matches_plan(self, identity):
        if self._branch_prompt_resolver is None:
            return super()._matches_plan(identity)
        plan = self.plans.get(identity["strategy_id"])
        stored = identity["plan"]
        return (plan is not None and stored["prompt"].startswith(plan["prompt"] + "\n\nFrozen branch handoff:\n")
                and {**stored, "prompt": plan["prompt"]} == plan)

    def capabilities(self):
        capabilities = super().capabilities()
        if self._execution_input_resolver is not None:
            return replace(capabilities, supported_actions=("start", *capabilities.supported_actions))
        return capabilities

    def start(self, packet_ref, operation, root_ref, scope, epoch):
        """Execute an ordinary attempt from its exact launcher-resolved inputs.

        The resolver belongs to trusted composition and reads the owning Store.
        It cannot be provided by a command payload. Normal attempts use the
        packet scope directly; dispatch attempts retain their narrower branch
        intersection through start_scoped.
        """
        self._scope(scope)
        if self._execution_input_resolver is None:
            raise ValueError("normal DSH execution requires a trusted packet/root resolver")
        resolved = self._execution_input_resolver(packet_ref, root_ref)
        if not isinstance(resolved, dict) or set(resolved) != {"packet", "root"}:
            raise ValueError("trusted resolver must return the exact packet and root payloads")
        packet, root = resolved["packet"], resolved["root"]
        if (not isinstance(packet, dict) or not isinstance(root, dict)
                or packet.get("task_ref") != operation.get("task_ref")
                or root.get("task_ref") != packet.get("task_ref")
                or root.get("strategy_id") != operation.get("strategy_id")
                or packet.get("mode") != scope.mode
                or not isinstance(packet.get("scope"), dict)):
            raise ValueError("resolved packet/root differs from the normal attempt identity")
        packet_scope = packet["scope"]
        reads, writes = packet_scope.get("read_paths"), packet_scope.get("write_paths")
        if not isinstance(reads, list) or not isinstance(writes, list):
            raise ValueError("packet file permissions must be explicit path arrays")
        boundary = ScopeBoundary(
            root.get("path"),
            branch_scope={"paths": [*reads, *writes], "capabilities": ["file.read", "file.write"]},
            packet_scope=packet_scope,
        )
        bound_operation = {
            **operation, "dispatch_effective_scope": boundary.description,
            "dispatch_effective_scope_digest": boundary.digest,
        }
        return self.start_scoped(packet_ref, bound_operation, root_ref, scope, epoch, boundary=boundary)

    def _outcome(self, scope, handle, row, identity):
        outcome = super()._outcome(scope, handle, row, identity)
        if row is not None and row["result_json"]:
            result = json.loads(row["result_json"])
            return replace(outcome, duration_ms=result.get("duration_ms"),
                           usage_unknown_reason=(
                               ("DSH process timed out; " if result["status"] == "timeout" else "")
                               + "DSH token observations are in provider diagnostics; monetary usage unknown"))
        return outcome


def _stop(child):
    if child.poll() is not None:
        return True
    if os.name == "nt":
        stopped = subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"],
                                 capture_output=True, timeout=15,
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if stopped.returncode != 0 and child.poll() is None:
            return False
    else:
        import signal

        os.killpg(child.pid, signal.SIGTERM)
    try:
        child.wait(timeout=15)
    except subprocess.TimeoutExpired:
        return False
    return child.poll() is not None


def _observations(path):
    final, tools, usage, parse_errors = "", {}, {}, 0
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            parse_errors += 1
            continue
        if event.get("type") == "tool_call":
            tool = event.get("tool", "unknown")
            tools[tool] = tools.get(tool, 0) + 1
        if event.get("type") == "final":
            final = event.get("text", "")
        if event.get("type") == "status" and event.get("phase") == "step_end":
            for key in ("inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"):
                usage[key] = usage.get(key, 0) + int((event.get("usage") or {}).get(key) or 0)
    return {"tools": tools, "usage": usage, "final": final[:8192], "parse_errors": parse_errors}


def _sanitize_diagnostics(paths):
    """Redact before parsing observations so derived/durable copies stay clean."""
    leaked = False
    for path in paths:
        if not path.exists():
            continue
        value = path.read_text(encoding="utf-8", errors="replace")
        secret = os.environ.get("DEEPSEEK_API_KEY")
        if secret and secret in value:
            value = value.replace(secret, "[REDACTED]")
            leaked = True
        path.write_text(value, encoding="utf-8")
    return leaked


def _worker_main(journal_path, handle_id):
    path, pid = Path(journal_path), os.getpid()
    with _connect(path) as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT * FROM runs WHERE handle_id=?", (handle_id,)).fetchone()
        if row is None or row["claimed"]:
            db.rollback()
            return
        identity = _identity_body(row)
        if (_plan(identity["plan"]) != identity["plan"]
                or sha256_digest(identity["plan"]) != identity["plan_digest"]):
            db.rollback()
            return
        db.execute("UPDATE runs SET claimed=1,worker_pid=?,heartbeat=?,status='running' WHERE handle_id=?",
                   (pid, time.time(), handle_id))
        db.commit()

    def pulse():
        with _connect(path) as db:
            latest = db.execute("SELECT * FROM runs WHERE handle_id=?", (handle_id,)).fetchone()
            if (_identity_body(latest) != identity or latest["worker_pid"] != pid
                    or latest["result_json"] is not None):
                raise ValueError("DSH worker identity changed")
            db.execute("UPDATE runs SET heartbeat=? WHERE handle_id=?", (time.time(), handle_id))
            return bool(latest["cancel_requested"])

    started, child, status, error, code = time.monotonic(), None, "failed", None, 1
    observations = {}
    evidence = path.parent / (handle_id + "-evidence")
    evidence.mkdir(exist_ok=False)
    out_path, err_path = evidence / "events.ndjson", evidence / "stderr.log"
    try:
        boundary = _restore_boundary(identity)
        plan = identity["plan"]
        env = dict(os.environ)
        env["DSH_HOME"] = str(evidence / "dsh-home")
        command = [plan["executable"], "--profile", "headless", "--patch", plan["config_path"], "--json", "-"]
        if os.name == "nt":
            command = ["cmd.exe", "/d", "/c", *command]
        prompt = (plan["prompt"] + "\n\nThe authorized project root is " + boundary.description["root"]
                  + ". Work only in this root. Do not inspect credentials or parent projects. "
                  "Use native file/code tools to perform the task and run its tests. Report actual results.")
        # A regular input file cannot block before the watchdog starts, unlike
        # writing a pipe when a stalled launcher never consumes its stdin.
        prompt_path = evidence / "prompt.txt"
        prompt_path.write_text(prompt, encoding="utf-8")
        with prompt_path.open("rb") as stdin, out_path.open("wb") as stdout, err_path.open("wb") as stderr:
            child = subprocess.Popen(command, cwd=boundary.description["root"], env=env,
                                     stdin=stdin, stdout=stdout, stderr=stderr,
                                     start_new_session=os.name != "nt",
                                     creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            while child.poll() is None:
                cancelled = pulse()
                expired = time.monotonic() - started > plan["timeout_seconds"]
                if cancelled or expired:
                    if not _stop(child):
                        return  # No stop acknowledgement; original operation remains unknown.
                    status = "cancelled" if cancelled else "timeout"
                    break
                time.sleep(0.15)
            code = child.wait()
        if status not in {"cancelled", "timeout"}:
            status = "completed" if code == 0 else "failed"
        _restore_boundary(identity)
    except Exception as exc:
        status, error = "failed", type(exc).__name__
        if child is not None and child.poll() is None and not _stop(child):
            return
    # Parse only sanitized bytes; otherwise a clean raw file could still leave
    # a credential in observations.final and the durable journal result.
    if _sanitize_diagnostics((out_path, err_path)):
        status, error = "failed", "CredentialInDiagnostics"
    try:
        observations = _observations(out_path) if out_path.exists() else {}
    except (OSError, ValueError, TypeError, AttributeError):
        status, error = "failed", "MissingOrInvalidDshResult"
    if status == "completed" and (not observations.get("final") or observations.get("parse_errors")):
        status, error = "failed", "MissingOrInvalidDshResult"
    result = {"identity_digest": row["identity_digest"], "worker_pid": pid, "status": status,
              "exit_code": code, "steps": [], "error_type": error,
              "duration_ms": int((time.monotonic() - started) * 1000),
              "evidence_dir": str(evidence), "observations": observations}
    with _connect(path) as db:
        db.execute("BEGIN IMMEDIATE")
        latest = db.execute("SELECT * FROM runs WHERE handle_id=?", (handle_id,)).fetchone()
        if (_identity_body(latest) == identity and latest["worker_pid"] == pid
                and latest["result_json"] is None):
            db.execute("UPDATE runs SET result_json=?,result_digest=?,status=?,heartbeat=? WHERE handle_id=?",
                       (_json(result), sha256_digest(result), status, time.time(), handle_id))
        db.commit()
