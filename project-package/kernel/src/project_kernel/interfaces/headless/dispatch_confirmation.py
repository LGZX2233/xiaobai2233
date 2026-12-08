"""Host-owned handoff to the existing frozen dispatch.confirm command."""

from __future__ import annotations

import hmac
import json
import secrets
from collections import OrderedDict
from copy import deepcopy

from ...application.design.dispatch_snapshot import require_latest_dispatch_draft
from ...application.design.references import current, exact
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input, stale_revision
from ...data.queries.service import QueryService

_MAX_SNAPSHOTS = 128


class DispatchConfirmation:
    def __init__(self, store, *, validate_draft=None):
        self._store = store
        self._validate_draft = validate_draft
        self._key = secrets.token_bytes(32)
        self._snapshots = OrderedDict()

    def snapshot(self, draft_ref, *, include_review=False):
        store = self._store
        with QueryService(store)._read_tx():
            ref, row = current(store, draft_ref, "execution_packet", "draft")
            body = row["payload"]
            task_id = body["task_ref"]["object_id"]
            require_latest_dispatch_draft(store, ref, task_id)
            if store.get_head("execution_packet", ref.object_id, "current") is not None:
                raise KernelError(stale_revision("execution packet has already left its draft phase"))
            if self._validate_draft is not None:
                self._validate_draft(body)
            draft_head = store.get_head("execution_packet", ref.object_id, "draft")
            task_head = store.get_head("task", task_id, "current")
            if task_head is None:
                raise KernelError(stale_revision("task has no current revision"))
            task_ref = ObjectRef(store.project_id, "task", task_id, task_head["revision_id"])
            payload = {"draft_ref": ref.to_dict(), "expected_baseline_digest": row["digest"]}
            guards = [
                _head(ref, "draft", draft_head["head_version"]),
                _head(ref, "current", 0),
                _head(task_ref, "current", task_head["head_version"]),
            ]
            arguments = {"payload": payload, "expected_heads": guards}
            data = json.dumps(arguments, separators=(",", ":"))
            token = hmac.digest(self._key, data.encode(), "sha256").hex()[:32]
            self._snapshots[token] = arguments
            self._snapshots.move_to_end(token)
            if len(self._snapshots) > _MAX_SNAPSHOTS:
                self._snapshots.popitem(last=False)
            snapshot = {
                "schema": "dispatch-confirmation/1",
                "draft_ref": ref.to_dict(),
                "baseline_digest": row["digest"],
                "task_ref": task_ref.to_dict(),
                "strategy_ids": [strategy["strategy_id"] for strategy in body["strategies"]],
                "as_of_seq": str(store.next_commit_seq() - 1),
                "confirmation_payload": {"snapshot_token": token},
            }
            if include_review:
                _, task = exact(store, body["task_ref"], "task")
                snapshot["review"] = {
                    "title": task["payload"]["title"],
                    "design_ref": body["design_ref"],
                    "requirement_refs": body["requirement_refs"],
                    "acceptance_refs": body["acceptance_refs"],
                    "environment_ref": body["environment_ref"],
                    "write_paths": body["scope"].get("write_paths", []),
                    "strategies": [
                        {"id": strategy["strategy_id"], "title": strategy["title"]}
                        for strategy in body["strategies"]
                    ],
                }
            return snapshot

    def review_token(self, snapshot_token):
        arguments = self.command_arguments(snapshot_token)
        snapshot = self.snapshot(arguments["payload"]["draft_ref"], include_review=True)
        if snapshot["confirmation_payload"]["snapshot_token"] != snapshot_token:
            raise KernelError(stale_revision("dispatch confirmation basis changed"))
        return snapshot

    def design_review(self, draft_ref, decision_ref):
        store = self._store
        with QueryService(store)._read_tx():
            ref, row = current(store, draft_ref, "design", "draft")
            decision, _ = exact(store, decision_ref)
            body = row["payload"]
            selected = body.get("selected_strategy_id", body["options"][0]["strategy_id"])
            option = next(option for option in body["options"] if option["strategy_id"] == selected)
            head = store.get_head("design", ref.object_id, "current")
            return {
                "schema": "design-review/1",
                "draft_ref": ref.to_dict(),
                "decision_ref": decision.to_dict(),
                "digest": row["digest"],
                "review": {"option": option, "rationale": body["rationale"],
                           "requirement_refs": body["requirement_refs"],
                           "interface_refs": body["interface_refs"]},
                "expected_head": _head(ref, "current", head["head_version"] if head else 0),
            }

    def command_arguments(self, snapshot_token: str):
        arguments = self._snapshots.get(snapshot_token)
        if arguments is None:
            raise KernelError(invalid_input("confirmation snapshot is invalid for this host session; use snapshot"))
        self._snapshots.move_to_end(snapshot_token)
        return deepcopy(arguments)


def _head(ref, pointer, version):
    return {"object_ref": ref.to_dict(), "pointer_name": pointer, "expected_head_version": str(version)}
