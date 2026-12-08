"""Opt-in test provider for fixed operations in a trusted worker process.

The worker is trusted code, not an OS sandbox. Its persistent journal is a
control resource outside the execution root. Restarting a provider only observes
the original worker; neither an absent heartbeat nor a lost launch is replayed.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import sqlite3
import subprocess
import sys
import time
import uuid
from contextlib import contextmanager
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

from ..contracts import sha256_digest
from ..contracts.dto import ExecutionHandle, ExecutionOutcome, ProviderCapabilities
from ..domain.attempt.scope_boundary import ScopeBoundary, _identity, _plain, _relative
from ..domain.attempt.scope_snapshot import _scope_snapshot
from ..mode_policy import ModePolicy

_MAX_BYTES = 1024 * 1024
_TERMINAL = frozenset({"completed", "failed", "cancelled", "timeout"})
_WORKER_CODE = (
    "import sys;sys.path.insert(0,sys.argv[1]);"
    "from project_kernel.internal.trusted_scoped_process import _worker_main;"
    "_worker_main(sys.argv[2],sys.argv[3])"
)


def _json(body):
    return json.dumps(body, ensure_ascii=False, sort_keys=True, allow_nan=False)


def _plan(value):
    if not isinstance(value, (tuple, list)) or not 1 <= len(value) <= 100:
        raise ValueError("a fixed plan requires 1..100 operations")
    normalized, wait_seconds, write_bytes = [], 0.0, 0
    for item in value:
        if not isinstance(item, dict):
            raise ValueError("plan operations must be objects")
        op = item.get("op")
        if op == "read" and set(item) == {"op", "path"}:
            normalized.append({"op": op, "path": _relative(item["path"])})
        elif op == "write" and set(item) == {"op", "path", "text"}:
            if not isinstance(item["text"], str):
                raise ValueError("fixed writes require text")
            write_bytes += len(item["text"].encode("utf-8"))
            normalized.append({"op": op, "path": _relative(item["path"]), "text": item["text"]})
        elif op == "wait" and set(item) == {"op", "seconds"}:
            seconds = item["seconds"]
            if (isinstance(seconds, bool) or not isinstance(seconds, (int, float))
                    or not math.isfinite(seconds) or not 0 <= seconds <= 30):
                raise ValueError("fixed waits require finite seconds in 0..30")
            wait_seconds += seconds
            normalized.append({"op": op, "seconds": float(seconds)})
        else:
            raise ValueError("only fixed read/write/wait operations are supported")
    if wait_seconds > 30 or write_bytes > _MAX_BYTES:
        raise ValueError("fixed plan exceeds the wait or write budget")
    return normalized


def _directory(path):
    path = Path(path).absolute()
    ScopeBoundary._check_components(path)
    if path != path.resolve(strict=True) or not path.is_dir():
        raise ValueError("control and execution directories must be canonical plain directories")
    return path


def _check_journal(path):
    _directory(path.parent)
    if path.exists():
        info = path.lstat()
        if not _plain(info) or not path.is_file() or info.st_nlink != 1:
            raise ValueError("journal must be a plain single-link file")


@contextmanager
def _connect(path):
    _check_journal(path)
    db = sqlite3.connect(path, timeout=5, isolation_level=None)
    try:
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout=5000")
        db.execute("PRAGMA synchronous=FULL")
        yield db
    finally:
        db.close()


def _restore_boundary(identity):
    description = identity["boundary"]
    root = _directory(description["root"])
    if [str(value) for value in _identity(root.stat())] != [str(value) for value in identity["root_identity"]]:
        raise ValueError("execution root identity changed")
    boundary = ScopeBoundary(
        root,
        branch_scope={"paths": description["branch_paths"], "capabilities": description["capabilities"]},
        packet_scope={"read_paths": description["read_paths"], "write_paths": description["write_paths"],
                      "network_policy_ref": description["network_policy_ref"]},
    )
    if boundary.description != description or boundary.digest != identity["boundary_digest"]:
        raise ValueError("persisted effective scope changed")
    return boundary


def _identity_body(row):
    identity = json.loads(row["identity_json"])
    if sha256_digest(identity) != row["identity_digest"]:
        raise ValueError("persistent execution identity digest changed")
    return identity


class TrustedScopedProcessExecutor:
    """Fixed trusted worker, enabled only by explicit test-mode configuration.

    Plans are trusted configuration keyed by strategy ID. The journal path must
    be absolute, dedicated, and outside every execution root. No caller-supplied
    script, command line, environment or dynamic import is executed.
    """

    _normalize_plan = staticmethod(_plan)
    _worker_code = _WORKER_CODE

    _handle_id_prefix = "process-"

    def _worker_environment(self):
        env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR") if key in os.environ}
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        return env

    def __init__(self, journal_path, *, plans, provider_id="trusted-scoped-process",
                 heartbeat_timeout=2.0):
        path = Path(journal_path)
        if not path.is_absolute():
            raise ValueError("journal path must be absolute")
        path.parent.mkdir(parents=True, exist_ok=True)
        self.path = _directory(path.parent) / path.name
        self.provider_id = provider_id
        self.plans = {key: self._normalize_plan(value) for key, value in plans.items()}
        if not self.plans or not all(isinstance(key, str) and key for key in self.plans):
            raise ValueError("fixed plans require named strategies")
        if (isinstance(heartbeat_timeout, bool) or not isinstance(heartbeat_timeout, (int, float))
                or not math.isfinite(heartbeat_timeout) or not 0.2 <= heartbeat_timeout <= 30):
            raise ValueError("heartbeat timeout must be finite in 0.2..30 seconds")
        self.heartbeat_timeout = float(heartbeat_timeout)
        self._children = []
        self._closed = False
        with _connect(self.path) as db:
            db.execute("CREATE TABLE IF NOT EXISTS runs ("
                       "handle_id TEXT PRIMARY KEY, attempt_id TEXT UNIQUE NOT NULL, "
                       "identity_json TEXT NOT NULL, identity_digest TEXT NOT NULL, "
                       "claimed INTEGER NOT NULL DEFAULT 0, worker_pid INTEGER, "
                       "heartbeat REAL, cancel_requested INTEGER NOT NULL DEFAULT 0, "
                       "status TEXT NOT NULL DEFAULT 'starting', result_json TEXT, result_digest TEXT)")
        self.capabilities()  # Validate the configured provider ID before any launch.

    def capabilities(self):
        return ProviderCapabilities(
            self.provider_id, ("start_scoped", "poll", "cancel", "reconcile"), "directory_only",
            can_cancel=True, can_query_effect=True, durable_result=True,
        )

    @staticmethod
    def _scope(scope):
        if (
            not ModePolicy.allows_unstarted_executor(scope.mode)
            or not scope.session_id
            or not scope.has("attempt.execute")
        ):
            raise ValueError("trusted scoped process requires explicit test scope and session")
        return _scope_snapshot(scope)

    def _plan_for_operation(self, operation):
        return self.plans[operation["strategy_id"]]

    def start_scoped(self, packet_ref, operation, root_ref, scope, epoch, *, boundary):
        if self._closed:
            raise RuntimeError("provider is closed")
        scope_body = self._scope(scope)
        if (not isinstance(boundary, ScopeBoundary) or packet_ref.project_id != scope.project_id
                or root_ref.project_id != scope.project_id or epoch != "1"):
            raise ValueError("foreign packet, root, epoch or scope boundary")
        if (operation.get("packet_ref") != packet_ref.to_dict()
                or operation.get("execution_root_ref") != root_ref.to_dict()
                or operation.get("execution_scope") != scope_body
                or operation.get("provider_id") != self.provider_id):
            raise ValueError("operation differs from trusted execution identity")
        strategy = operation["strategy_id"]
        if strategy not in self.plans:
            raise ValueError("strategy has no fixed trusted plan")
        boundary._check_root()
        root = _directory(boundary.description["root"])
        if self.path.parent == root or self.path.parent.is_relative_to(root) or root.is_relative_to(self.path.parent):
            raise ValueError("control directory must be disjoint from the execution root")
        if (operation.get("dispatch_effective_scope") != boundary.description
                or operation.get("dispatch_effective_scope_digest") != boundary.digest):
            raise ValueError("operation effective scope differs from the supplied boundary")
        plan = self._plan_for_operation(operation)
        aid = operation["attempt_id"]
        handle = ExecutionHandle(
            self._handle_id_prefix + uuid.uuid4().hex, self.provider_id, "worker-" + uuid.uuid4().hex,
            aid, aid, epoch, datetime.now(timezone.utc).isoformat(),
        )
        identity = {
            "schema": "trusted-scoped-process.v1", "handle": asdict(handle), "scope": scope_body,
            "packet_ref": packet_ref.to_dict(), "root_ref": root_ref.to_dict(),
            "root_identity": [str(value) for value in _identity(root.stat())], "boundary": boundary.description,
            "boundary_digest": boundary.digest, "strategy_id": strategy,
            "plan": plan, "plan_digest": sha256_digest(plan),
        }
        with _connect(self.path) as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                db.execute("INSERT INTO runs(handle_id,attempt_id,identity_json,identity_digest) VALUES(?,?,?,?)",
                           (handle.execution_handle_id, aid, _json(identity), sha256_digest(identity)))
            except sqlite3.IntegrityError as exc:
                db.rollback()
                raise ValueError("attempt already has a persistent start; it is never replayed") from exc
            db.commit()
        self._launch(operation, handle, identity)
        return handle

    def _launch(self, operation, handle, identity):
        # Only this call crosses the process boundary. A failed/uncertain launch
        # retains the unique start claim and is never retried by reconstruction.
        env = self._worker_environment()
        source = str(Path(__file__).resolve().parents[2])
        try:
            child = subprocess.Popen(
                [sys.executable, "-B", "-I", "-c", self._worker_code, source,
                 str(self.path), handle.execution_handle_id],
                cwd=self.path.parent, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            self._children.append(child)
        except OSError:
            with _connect(self.path) as db:
                db.execute("UPDATE runs SET status='launch_unknown' WHERE handle_id=? AND claimed=0",
                           (handle.execution_handle_id,))

    def _matches_plan(self, identity):
        return self.plans.get(identity["strategy_id"]) == identity["plan"]

    def _load(self, scope, handle):
        scope_body = self._scope(scope)
        if handle.provider_id != self.provider_id:
            raise ValueError("foreign provider handle")
        with _connect(self.path) as db:
            row = db.execute("SELECT * FROM runs WHERE handle_id=?", (handle.execution_handle_id,)).fetchone()
        if row is None:
            return None, None
        identity = _identity_body(row)
        if identity["handle"] != asdict(handle) or identity["scope"] != scope_body:
            raise ValueError("foreign handle or trusted scope")
        if (not self._matches_plan(identity)
                or sha256_digest(identity["plan"]) != identity["plan_digest"]):
            raise ValueError("trusted plan configuration changed")
        _restore_boundary(identity)
        return row, identity

    def _outcome(self, scope, handle, row, identity):
        if row is None:
            reason, status, result = "no original persistent operation; execution is not replayed", "unknown", None
        elif row["result_json"]:
            result = json.loads(row["result_json"])
            if (sha256_digest(result) != row["result_digest"]
                    or result["identity_digest"] != row["identity_digest"]
                    or result["status"] not in _TERMINAL
                    or result["worker_pid"] != row["worker_pid"]):
                raise ValueError("worker result identity or digest changed")
            # The journal retains the worker's exact stop reason. The executor
            # port uses the existing attempt states: a durable timeout means
            # this worker ended unsuccessfully, never that its prior effects
            # were absent. Missing stop acknowledgement still has no result.
            status = "failed" if result["status"] == "timeout" else result["status"]
            reason = (("worker timed out; " if result["status"] == "timeout" else "")
                      + "fixed worker does not invoke a model")
        else:
            result = None
            age = time.time() - row["heartbeat"] if row["heartbeat"] is not None else None
            fresh = age is not None and 0 <= age <= self.heartbeat_timeout
            status = "running" if row["claimed"] and row["status"] == "running" and fresh else "unknown"
            reason = "worker result is pending" if status == "running" else "worker acknowledgement or fresh observation unavailable; no replay"
        return ExecutionOutcome(
            handle, status, scope.mode, exit_code=result["exit_code"] if result else None,
            usage_unknown_reason=reason, completeness="unknown" if status == "unknown" else "complete",
        )

    def poll(self, scope, handle):
        row, identity = self._load(scope, handle)
        return self._outcome(scope, handle, row, identity)

    def reconcile(self, scope, handle):
        return self.poll(scope, handle)

    def cancel(self, scope, handle, reason):
        row, identity = self._load(scope, handle)
        if row is None or row["result_json"]:
            return self._outcome(scope, handle, row, identity)
        with _connect(self.path) as db:
            db.execute("UPDATE runs SET cancel_requested=1 WHERE handle_id=? AND result_json IS NULL",
                       (handle.execution_handle_id,))
        # A cancellation request is not a stop acknowledgement. Observe the
        # original worker for a bounded interval; never terminate an inferred PID.
        until = time.monotonic() + 1
        while time.monotonic() < until:
            observed = self.poll(scope, handle)
            if observed.status in _TERMINAL:
                return observed
            time.sleep(0.02)
        return ExecutionOutcome(handle, "unknown", scope.mode,
                                usage_unknown_reason="worker cancellation has not been confirmed",
                                completeness="unknown")

    def diagnostics(self, scope, handle):
        """Read only evidence for the same operation; not authority to execute."""
        row, identity = self._load(scope, handle)
        if row is None:
            return None
        result = json.loads(row["result_json"]) if row["result_json"] else None
        if result is not None:
            self._outcome(scope, handle, row, identity)
        return {"worker_pid": row["worker_pid"], "claimed": bool(row["claimed"]),
                "cancel_requested": bool(row["cancel_requested"]), "status": row["status"],
                "identity_digest": row["identity_digest"], "result": result}

    def close(self):
        """Release local observations without cancelling autonomous workers."""
        self._closed = True
        for child in self._children:
            child.poll()


def _worker_main(journal_path, handle_id):
    path = Path(journal_path)
    pid = os.getpid()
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
    started = time.monotonic()
    steps, status, error = [], "completed", None

    def pulse():
        with _connect(path) as db:
            latest = db.execute("SELECT * FROM runs WHERE handle_id=?", (handle_id,)).fetchone()
            if (_identity_body(latest) != identity or latest["worker_pid"] != pid
                    or latest["result_json"] is not None):
                raise ValueError("worker lost its original execution identity")
            db.execute("UPDATE runs SET heartbeat=? WHERE handle_id=?", (time.time(), handle_id))
            return bool(latest["cancel_requested"])

    try:
        boundary = _restore_boundary(identity)
        for operation in identity["plan"]:
            if pulse():
                status = "cancelled"
                break
            _restore_boundary(identity)
            if time.monotonic() - started > 35:
                status = "timeout"
                break
            if operation["op"] == "wait":
                until = time.monotonic() + operation["seconds"]
                while time.monotonic() < until:
                    if pulse():
                        status = "cancelled"
                        break
                    time.sleep(min(0.05, max(0, until - time.monotonic())))
                if status == "cancelled":
                    break
                steps.append({"op": "wait", "seconds": operation["seconds"]})
            elif operation["op"] == "read":
                descriptor = boundary._open(operation["path"], boundary._reads)
                with os.fdopen(descriptor, "rb") as stream:
                    value = stream.read(_MAX_BYTES + 1)
                if len(value) > _MAX_BYTES:
                    raise ValueError("fixed worker read exceeds one MiB")
                steps.append({"op": "read", "path": operation["path"], "bytes": len(value),
                              "sha256": hashlib.sha256(value).hexdigest()})
            else:
                value = operation["text"].encode("utf-8")
                boundary.write_bytes(operation["path"], value)
                steps.append({"op": "write", "path": operation["path"], "bytes": len(value),
                              "sha256": hashlib.sha256(value).hexdigest()})
        # Completion/stop acknowledgement is written by this worker only after
        # leaving its operation loop. A late cancel cannot overwrite completion.
    except Exception as exc:
        status, error = "failed", type(exc).__name__
    result = {"identity_digest": row["identity_digest"], "worker_pid": pid, "status": status,
              "exit_code": 0 if status == "completed" else 1, "steps": steps, "error_type": error}
    with _connect(path) as db:
        db.execute("BEGIN IMMEDIATE")
        latest = db.execute("SELECT * FROM runs WHERE handle_id=?", (handle_id,)).fetchone()
        if (_identity_body(latest) == identity and latest["worker_pid"] == pid
                and latest["result_json"] is None):
            db.execute("UPDATE runs SET result_json=?,result_digest=?,status=?,heartbeat=? WHERE handle_id=?",
                       (_json(result), sha256_digest(result), status, time.time(), handle_id))
        db.commit()
