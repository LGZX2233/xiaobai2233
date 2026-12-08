"""Attempt comparison read model (``attempts.compare``).

``AttemptQueries`` is a mixin over the ledger reads and envelope helpers
defined by the ``service.QueryService`` facade.
"""

from __future__ import annotations

from typing import Any

from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input
from .watermarks import COMPLETE, INCOMPLETE


class AttemptQueries:
    """Provider-free attempt comparison with explicit cost completeness."""

    # attempts.compare -----------------------------------------------------
    def attempts_compare(
        self, task_ref: dict[str, Any], *, as_of_seq: str | int | None = None
    ) -> dict[str, Any]:
        task = ObjectRef.from_dict(task_ref)
        if task.project_id != self.store.project_id:
            raise KernelError(invalid_input("task_ref belongs to another project"))
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)

            task_packets: set[str] = set()
            for packet_id, revision_id, _ in self._current_heads(
                "execution_packet", "current", as_of
            ):
                payload = self._payload("execution_packet", packet_id, revision_id) or {}
                tref = payload.get("task_ref")
                if isinstance(tref, dict) and tref.get("object_id") == task.object_id:
                    task_packets.add(packet_id)

            # Linkage lives on earlier revisions (settle revisions only carry the
            # status), so scan the whole revision chain, not just the current head.
            by_attempt: dict[str, list[tuple[str, str, dict[str, Any], int, int]]] = {}
            for row in self._revisions_at("attempt", as_of):
                by_attempt.setdefault(row[0], []).append(row)
            index_link: dict[str, str] = {}
            for attempt_id, task_id, packet_ref in self.store.conn.execute(
                "SELECT attempt_id, task_id, packet_ref FROM attempt_index"
            ).fetchall():
                if task_id == task.object_id:
                    index_link[attempt_id] = packet_ref

            attempts: list[dict[str, Any]] = []
            for attempt_id in sorted(set(by_attempt) | set(index_link)):
                revisions = by_attempt.get(attempt_id, [])
                packet_id: str | None = None
                belongs = attempt_id in index_link
                for _, _, rev_payload, _, _ in revisions:
                    tref = rev_payload.get("task_ref")
                    pref = rev_payload.get("packet_ref")
                    if isinstance(pref, dict) and pref.get("object_id") in task_packets:
                        belongs = True
                        packet_id = packet_id or pref["object_id"]
                    elif isinstance(pref, dict) and attempt_id in index_link:
                        packet_id = packet_id or pref.get("object_id")
                    if isinstance(tref, dict) and tref.get("object_id") == task.object_id:
                        belongs = True
                if not belongs or not revisions:
                    continue
                latest = revisions[-1][2]
                attempts.append(
                    self._describe_attempt(attempt_id, packet_id, latest, revisions, as_of)
                )

            attempts.sort(key=lambda a: a["attempt_id"])
            groups: dict[str, list[str]] = {}
            for attempt in attempts:
                groups.setdefault(attempt["packet_id"] or "unlinked", []).append(
                    attempt["attempt_id"]
                )

            reported: list[dict[str, Any]] = []
            unknown: list[dict[str, Any]] = []
            dedup: list[dict[str, Any]] = []
            seen_usage_keys: set[str] = set()
            for attempt in attempts:
                cost = attempt.pop("_cost")
                usage_key = attempt.pop("_usage_key")
                if usage_key and usage_key in seen_usage_keys:
                    dedup.append(
                        {
                            "attempt_id": attempt["attempt_id"],
                            "usage_key": usage_key,
                            "reason": "duplicate_source_redelivery",
                        }
                    )
                    attempt["cost"] = {
                        "state": "deduplicated",
                        "reason": "duplicate_source_redelivery",
                    }
                    continue
                if usage_key:
                    seen_usage_keys.add(usage_key)
                if cost is None:
                    attempt["cost"] = {"state": "unknown", "reason": "usage_not_reported"}
                    unknown.append(
                        {"attempt_id": attempt["attempt_id"], "reason": "usage_not_reported"}
                    )
                else:
                    attempt["cost"] = {"state": "reported", "amount": cost}
                    reported.append(
                        {
                            "attempt_id": attempt["attempt_id"],
                            "amount": cost,
                            "formula_version": "p06-attempt-cost-1.0.0",
                        }
                    )

            total: str | None = None
            if reported and not unknown:
                try:
                    total = str(sum(int(r["amount"]) for r in reported))
                except (TypeError, ValueError):
                    total = None

            if not attempts:
                comparability = {"comparable": False, "reason": "no_attempts"}
            elif len(attempts) < 2:
                comparability = {"comparable": False, "reason": "fewer_than_two_attempts"}
            elif len(groups) > 1:
                comparability = {"comparable": False, "reason": "different_execution_packet"}
            else:
                comparability = {"comparable": True, "reason": None}

            failures = sorted(
                a["attempt_id"]
                for a in attempts
                if a["status"] in ("failed", "unknown", "interrupted", "cancelled")
            )
            selections = []
            for oid, rid, seq in self._current_heads("selection", "current", as_of):
                body = self._payload("selection", oid, rid) or {}
                aid = (body.get("attempt_ref") or {}).get("object_id")
                if (
                    any(attempt["attempt_id"] == aid for attempt in attempts)
                    and body.get("purpose") == "delivery"
                    and body.get("status", "current") == "current"
                ):
                    selections.append((oid, rid, body))
            # A legacy store can contain several unrelated current choices.
            # Commit order is not an explicit tie-break decision, so retain the
            # ambiguity until an acknowledged attempt.select supersedes them.
            selection = selections[0][2] if len(selections) == 1 else None
            selected = next(
                (
                    a
                    for a in attempts
                    if selection and a["attempt_id"] == selection["attempt_ref"]["object_id"]
                ),
                None,
            )
            cost_completeness = COMPLETE if reported and not unknown and not dedup else INCOMPLETE
            data = {
                "task_ref": task.to_dict(),
                "formula_version": "p06-attempt-cost-1.0.0",
                "attempts": attempts,
                "comparable_groups": {k: sorted(v) for k, v in sorted(groups.items())},
                "comparability": comparability,
                "failures_retained": failures,
                "selection_state": (
                    "ambiguous" if len(selections) > 1 else "selected" if selections else "not_selected"
                ),
                "selection_refs": [
                    ObjectRef(self.store.project_id, "selection", oid, rid).to_dict()
                    for oid, rid, _ in selections
                ],
                "cost": {
                    "reported": reported,
                    "unknown": unknown,
                    "deduplicated": dedup,
                    "total": total,
                    "completeness": cost_completeness,
                    "missing_usage_is_not_zero": True,
                },
                "selected": (
                    {
                        "attempt_id": selected["attempt_id"],
                        "basis": "explicit_selection",
                        "reason": selection["reason"],
                        "cost": selected.get("cost"),
                    }
                    if selected
                    else None
                ),
            }
            return env.finalize("attempts.compare", data, as_of_seq=as_of)
        return {}  # pragma: no cover

    # attempts.observations -------------------------------------------------
    def attempts_observations(
        self, *, as_of_seq: str | int | None = None
    ) -> dict[str, Any]:
        """List attempt observations and their settlement state (B5).

        ``attempt.reconcile`` creates ``attempt_observation`` records as
        ``pending`` and the kernel resolves them once the observe flow ends.
        Observations carry no head until resolution, so this reads the latest
        revision per object directly and surfaces the ones no flow has
        resolved yet — nothing stays pending silently.
        """
        env = self._envelope(snapshot_only=as_of_seq is not None)
        with self._read_tx():
            as_of = env.resolve_as_of(as_of_seq)
            latest: dict[str, tuple[str, dict[str, Any], int]] = {}
            for oid, rid, payload, seq, _ordinal in self._revisions_at(
                "attempt_observation", as_of
            ):
                latest[oid] = (rid, payload, seq)
            observations = []
            for oid in sorted(latest):
                rid, payload, seq = latest[oid]
                observations.append(
                    {
                        "observation_id": oid,
                        "attempt_id": (payload.get("attempt_ref") or {}).get("object_id"),
                        "status": payload.get("status"),
                        "attempt_status": payload.get("attempt_status"),
                        "result_ref": payload.get("result_ref"),
                        "revision_id": rid,
                        "commit_seq": str(seq),
                    }
                )
            unsettled = [o for o in observations if o["status"] == "pending"]
            data = {
                "observations": observations,
                "unsettled": unsettled,
                "unsettled_count": len(unsettled),
            }
            return env.finalize("attempts.observations", data, as_of_seq=as_of)
        return {}  # pragma: no cover

    def _describe_attempt(
        self,
        attempt_id: str,
        packet_id: str | None,
        payload: dict[str, Any],
        revisions: list[tuple[str, str, dict[str, Any], int, int]],
        as_of: int,
    ) -> dict[str, Any]:
        strategy_id = None
        mode = payload.get("mode")
        handle = payload.get("execution_handle_id")
        cost: str | None = None
        usage_key: str | None = None
        for _, _, rev_payload, _, _ in revisions:
            strategy_id = strategy_id or rev_payload.get("strategy_id")
            mode = mode or rev_payload.get("mode")
            handle = handle or rev_payload.get("execution_handle_id")
            for key in ("usage", "cost", "amount", "token_usage"):
                value = rev_payload.get(key)
                if isinstance(value, dict) and isinstance(value.get("amount"), str):
                    cost = value["amount"]
                elif isinstance(value, str) and value.isdigit():
                    cost = value
                elif isinstance(value, bool):
                    pass
                elif isinstance(value, int) and value >= 0:
                    cost = str(value)
            for key in ("source_use_key", "source_outcome_key", "source_seq", "effect_id"):
                if rev_payload.get(key):
                    usage_key = f"{key}:{rev_payload[key]}"
        # The index is a legacy read model without its own commit watermark.
        # Bind it to the immutable verification revision so a historical read
        # cannot observe a report committed after its fixed as_of sequence.
        verification = self.store.conn.execute(
            "SELECT vi.result FROM verification_index vi"
            " JOIN revision r ON r.project_id=vi.project_id"
            " AND r.type='verification' AND r.object_id=vi.report_ref"
            " WHERE vi.project_id=? AND vi.attempt_id=? AND r.commit_seq<=?"
            " ORDER BY r.commit_seq DESC, r.ordinal DESC LIMIT 1",
            (self.store.project_id, attempt_id, as_of),
        ).fetchone()
        if verification is None:
            for oid, rid, _, _, _ in self._revisions_at("verification", as_of):
                rev_payload = self._payload("verification", oid, rid) or {}
                aref = rev_payload.get("attempt_ref")
                if isinstance(aref, dict) and aref.get("object_id") == attempt_id:
                    verification = (rev_payload.get("result"),)
        return {
            "attempt_id": attempt_id,
            "packet_id": packet_id,
            "strategy_id": strategy_id,
            "status": payload.get("status"),
            "mode": mode,
            "execution_handle_id": handle,
            "exit_code": payload.get("exit_code"),
            "verification_result": verification[0] if verification else None,
            "revision_count": len(revisions),
            "_cost": cost,
            "_usage_key": usage_key,
        }
