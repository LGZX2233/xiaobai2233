"""Durable activation claims for the private, in-process DSH Web bridge."""

import json
import math
import time
from dataclasses import replace

from ..contracts import sha256_digest
from .trusted_scoped_process import TrustedScopedProcessExecutor, _connect, _identity_body, _json

_HANDOFF = "\n\nFrozen branch handoff:\n"
_TERMINAL = {"completed", "failed", "cancelled"}


class DshNativeExecutor(TrustedScopedProcessExecutor):
    _handle_id_prefix = "kernel-child-"

    def __init__(self, journal, *, plans, branch_prompt_resolver):
        self._branch_prompt = branch_prompt_resolver
        self._offers = {}
        self._admitted = {}
        super().__init__(journal, plans=plans, provider_id="dsh-native")

    def _normalize_plan(self, value):
        if not isinstance(value, dict) or set(value) != {"prompt", "timeout_seconds"}:
            raise ValueError("native DSH plans require prompt and timeout_seconds")
        prompt, seconds = value["prompt"], value["timeout_seconds"]
        if not isinstance(prompt, str) or not 1 <= len(prompt.encode()) <= 32768:
            raise ValueError("native DSH prompt must contain 1..32768 bytes")
        if (isinstance(seconds, bool) or not isinstance(seconds, (int, float))
                or not math.isfinite(seconds) or not 1 <= seconds <= 900):
            raise ValueError("native DSH timeout must be finite in 1..900 seconds")
        return dict(value)

    def capabilities(self):
        return replace(super().capabilities(), supported_actions=("start_scoped", "poll", "reconcile"),
                       can_cancel=False)

    def _plan_for_operation(self, operation):
        base = super()._plan_for_operation(operation)
        prompt = base["prompt"] + _HANDOFF + self._branch_prompt(operation)
        return self._normalize_plan({**base, "prompt": prompt})

    def _matches_plan(self, identity):
        base = self.plans.get(identity["strategy_id"])
        return (base is not None and identity["plan"]["timeout_seconds"] == base["timeout_seconds"]
                and identity["plan"]["prompt"].startswith(base["prompt"] + _HANDOFF))

    def _launch(self, operation, handle, identity):
        target = (operation["dispatch_batch_id"], operation["dispatch_branch_id"])
        self._offers[target] = (handle.execution_handle_id, time.monotonic() + 30)

    def launch_marker(self, batch_id, branch_id):
        offer = self._offers.get((batch_id, branch_id))
        return offer[0] if offer is not None else None

    def claim(self, *, batch_id, branch_id, offer_token):
        target = (batch_id, branch_id)
        offer = self._offers.get(target)
        if offer is None or offer[0] != offer_token:
            return {"status": "unavailable"}
        del self._offers[target]
        if time.monotonic() > offer[1]:
            return {"status": "unavailable"}
        activation_id, _deadline = offer
        with _connect(self.path) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM runs WHERE handle_id=?", (activation_id,)).fetchone()
            if row is None or row["claimed"]:
                return {"status": "unavailable"}
            identity = _identity_body(row)
            db.execute("UPDATE runs SET claimed=1,status='activation_claimed' WHERE handle_id=?",
                       (activation_id,))
            db.commit()
        timeout = identity["plan"]["timeout_seconds"]
        self._admitted[activation_id] = time.monotonic() + timeout
        return {"status": "claimed", "activation_id": activation_id,
                "cwd": identity["boundary"]["root"], "prompt": identity["plan"]["prompt"],
                "scope": identity["boundary"], "label": branch_id, "timeout_seconds": timeout}

    def report(self, *, activation_id, status, child_id=None, message_id=None):
        if status not in _TERMINAL | {"running", "unknown"} or (
            child_id is not None and child_id != activation_id
        ):
            raise ValueError("native child observation does not match the claim")
        with _connect(self.path) as db:
            db.execute("BEGIN IMMEDIATE")
            row = db.execute("SELECT * FROM runs WHERE handle_id=?", (activation_id,)).fetchone()
            if row is None or not row["claimed"]:
                return {"status": "unavailable"}
            _identity_body(row)
            if row["result_json"] or activation_id not in self._admitted:
                return {"status": row["status"]}
            if status in _TERMINAL:
                if child_id is None or not isinstance(message_id, str) or not 1 <= len(message_id) <= 256:
                    raise ValueError("terminal observation requires the native child and message IDs")
                result = {"identity_digest": row["identity_digest"], "status": status,
                          "child_id": child_id, "message_id": message_id,
                          "worker_pid": None, "exit_code": None}
                db.execute("UPDATE runs SET status=?,result_json=?,result_digest=? WHERE handle_id=?",
                           (status, _json(result), sha256_digest(result), activation_id))
            else:
                db.execute("UPDATE runs SET status=? WHERE handle_id=?", (status, activation_id))
            db.commit()
        if status != "running":
            self._admitted.pop(activation_id, None)
        return {"status": status}

    def _outcome(self, scope, handle, row, identity):
        outcome = super()._outcome(scope, handle, row, identity)
        if row is not None and row["result_json"]:
            result = json.loads(row["result_json"])
            if result["child_id"] != handle.execution_handle_id:
                raise ValueError("durable native child differs from the trusted handle")
            return replace(outcome, usage_unknown_reason="native DSH usage is not attached to the attempt")
        deadline = self._admitted.get(handle.execution_handle_id, 0)
        if row is not None and row["status"] == "running" and time.monotonic() <= deadline:
            return replace(outcome, status="running", completeness="complete",
                           usage_unknown_reason="native DSH child is running")
        return outcome
