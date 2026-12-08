"""Ledger ownership for opt-in packet output policies and collection effects.

Budget revisions own declarations. Attempts pin them before execution, and a
durable collection claim precedes filesystem moves. Unknown captures never
repeat automatically. No background collector or OS sandbox is supplied.
"""

from __future__ import annotations

from pathlib import Path

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import KernelError, invalid_input, permission_denied, required_fact_unknown
from ..data.queries.service import QueryService
from ..data.store.uow import UnitOfWork
from ..domain import flow
from ..domain.output_governance import (
    CleanupCandidate,
    CleanupPlan,
    OutputManifest,
    OutputPolicy,
    ReferenceIndex,
    TaskOutputManifest,
)
from .design.references import exact
from .output_governance import OutputGovernanceService, _now, _safe_output_file
from .security import require_scope


def packet_output_policy(store, packet, strategy_id):
    strategy = next(item for item in packet["strategies"] if item["strategy_id"] == strategy_id)
    budget_ref, budget = exact(store, strategy.get("budget_ref", packet["budget_ref"]))
    value = budget["payload"].get("output_policy")
    if value is None:
        return None, budget_ref
    try:
        return OutputPolicy.from_dict(value), budget_ref
    except (ValueError, TypeError) as exc:
        raise KernelError(invalid_input(f"invalid budget output_policy: {exc}")) from exc


def validate_packet_outputs(store, packet):
    for strategy in packet["strategies"]:
        packet_output_policy(store, packet, strategy["strategy_id"])


def validate_candidate_outputs(store, attempt, candidate):
    """A governed attempt may only verify/adopt captured, ready output bytes."""
    if "output_policy" not in attempt:
        return
    raw = attempt.get("output_manifest_ref")
    if raw is None:
        raise KernelError(required_fact_unknown("governed attempt has no captured output manifest"))
    _, row = exact(store, raw, "output_manifest")
    manifest = row["payload"]
    if (
        manifest["attempt_ref"]["object_id"] != attempt["attempt_id"]
        or manifest["policy_digest"] != attempt["output_policy_digest"]
    ):
        raise KernelError(invalid_input("output manifest belongs to another attempt or policy"))
    ready = {
        entry["entry_id"]: entry for entry in manifest["entries"] if entry["status"] == "ready"
    }
    identities = {(entry["sha256"], str(entry["size_bytes"])) for entry in ready.values()}
    for artifact in candidate.get("artifacts", ()):
        if (artifact.get("sha256"), str(artifact.get("size_bytes"))) not in identities:
            raise KernelError(
                invalid_input("candidate contains undeclared, draft or quarantined output bytes")
            )
    adopted = candidate.get("output_entry_ids", ())
    if not isinstance(adopted, (list, tuple)) or not set(adopted) <= ready.keys():
        raise KernelError(
            invalid_input("candidate output_entry_ids must name captured ready entries")
        )


class OutputRecordService:
    def __init__(self, store):
        self.store = store
        self.collector = OutputGovernanceService()

    def _head(self, kind, oid):
        head = self.store.get_head(kind, oid, "current")
        if head is None:
            return None, None
        ref = ObjectRef(self.store.project_id, kind, oid, head["revision_id"])
        return ref, self.store.get_revision(ref)["payload"]

    def _publish(self, h, kind, oid, body):
        head = self.store.get_head(kind, oid, "current")
        ref = h.records.append_revision(kind, oid, body, kind + ".v1")
        h.records.publish_head(ref, "current", str(head["head_version"]) if head else None)
        return ref

    def prepare(self, packet, strategy_id, attempt_id, root):
        policy, budget_ref = packet_output_policy(self.store, packet, strategy_id)
        if policy is None:
            return {}
        # A distinct child for every retry keeps earlier failed bytes intact.
        relative = ".kernel-outputs/" + attempt_id
        _safe_output_file(Path(root), relative)
        return {
            "output_policy": policy.to_dict(),
            "output_policy_digest": policy.digest(),
            "output_budget_ref": budget_ref.to_dict(),
            "output_directory": relative,
            "output_execution_root": str(Path(root).resolve()),
        }

    def create_directory(self, body, root):
        if "output_policy" in body:
            path = _safe_output_file(Path(root), body["output_directory"])
            path.mkdir(parents=True, exist_ok=False)
            return str(path)
        return None

    def capture(self, ctx, attempt_id):
        require_scope(self.store, ctx.scope, "attempt.execute")
        attempt_ref, attempt = self._head("attempt", attempt_id)
        if attempt is None or "output_policy" not in attempt:
            return None
        existing_ref, existing = self._head("output_capture", attempt_id)
        if existing is not None:
            if existing["status"] == "captured":
                return ObjectRef.from_dict(existing["manifest_ref"])
            raise KernelError(
                required_fact_unknown(
                    "output capture is in progress or unknown; inspect before reconciliation"
                )
            )
        policy = OutputPolicy.from_dict(attempt["output_policy"])
        if policy.digest() != attempt["output_policy_digest"]:
            raise KernelError(invalid_input("persisted output policy digest differs"))
        source_refs = (
            attempt["packet_ref"],
            attempt["execution_root_ref"],
            attempt["output_budget_ref"],
        )
        claim = {
            "attempt_ref": attempt_ref.to_dict(),
            "source_refs": list(source_refs),
            "policy_digest": policy.digest(),
            "status": "collecting",
            "captured_at": _now(),
        }

        def claim_cb(h):
            if self._head("output_capture", attempt_id)[1] is not None:
                raise KernelError(required_fact_unknown("output capture is already claimed"))
            h.outcome.object_refs = (self._publish(h, "output_capture", attempt_id, claim),)

        claim_ctx = CommandContext(
            ctx.scope, ctx.command_id, attempt_id + ":output-claim", sha256_digest(claim)
        )
        uow = UnitOfWork(self.store, claim_ctx, "output.capture.claim")
        receipt = uow.execute(claim_cb)
        if receipt.status == "rejected" or not uow.did_commit:
            raise KernelError(
                receipt.error or required_fact_unknown("output capture is already claimed")
            )
        try:
            directory = _safe_output_file(
                Path(attempt["output_execution_root"]), attempt["output_directory"]
            )
            manifest = self.collector.collect(
                directory,
                attempt_ref=attempt_ref.to_dict(),
                source_refs=source_refs,
                policy=policy,
                captured_at=claim["captured_at"],
            )
            settlement = {**claim, "status": "captured", "manifest_digest": manifest.digest()}
        except Exception as exc:
            manifest = None
            settlement = {**claim, "status": "unknown", "error_type": type(exc).__name__}

        def settle_cb(h):
            if manifest is not None:
                ref = self._publish(h, "output_manifest", attempt_id, manifest.body())
                settlement["manifest_ref"] = ref.to_dict()
                h.outcome.object_refs = (ref,)
            self._publish(h, "output_capture", attempt_id, settlement)
            h.audit(
                "output.capture.settled", {"attempt_id": attempt_id, "status": settlement["status"]}
            )

        settle_ctx = CommandContext(
            ctx.scope, ctx.command_id, attempt_id + ":output-settle", sha256_digest(settlement)
        )
        receipt = UnitOfWork(self.store, settle_ctx, "output.capture.settle").execute(settle_cb)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        if manifest is None:
            raise KernelError(
                required_fact_unknown(
                    "output capture outcome is unknown; collection was not replayed"
                )
            )
        return receipt.object_refs[0]

    def close_task(self, h, task_ref, *, adopted_records=()):
        """Append a task summary in the caller's closing UnitOfWork."""
        attempts = [
            row
            for row in QueryService(self.store).latest_revisions("attempt")
            if row["payload"].get("task_ref", {}).get("object_id") == task_ref.object_id
        ]
        manifests = []
        failed = []
        for row in attempts:
            attempt = row["payload"]
            if not flow.attempt_is_terminal(attempt.get("status", "unknown")):
                raise KernelError(
                    required_fact_unknown(
                        "active or unknown attempts must settle before task closure"
                    )
                )
            if attempt.get("status") != "completed":
                failed.append(row["object_id"])
            if "output_policy" not in attempt:
                continue
            _, capture = self._head("output_capture", row["object_id"])
            if capture is None or capture.get("status") != "captured":
                raise KernelError(required_fact_unknown("attempt outputs are not captured"))
            _, revision = exact(self.store, capture["manifest_ref"], "output_manifest")
            manifest = OutputManifest.from_dict(revision["payload"])
            if manifest.digest() != capture["manifest_digest"]:
                raise KernelError(invalid_input("output manifest digest differs"))
            manifests.append(manifest)
        if not manifests:
            return None
        # All current project records conservatively protect referenced bytes.
        # Capture/manifests themselves cannot make their own outputs adopted.
        records = list(adopted_records) + self._reference_records()
        manifest = self.collector.close_task(
            task_ref.to_dict(),
            manifests,
            references=ReferenceIndex.scan(records),
            failed_attempt_ids=failed,
        )
        ref = self._publish(h, "task_output_manifest", task_ref.object_id, manifest.body())
        h.audit(
            "output.task.closed",
            {
                "manifest_ref": ref.to_dict(),
                "digest": manifest.digest(),
                "counts": manifest.body()["counts"],
            },
        )
        return ref

    def _reference_records(self):
        records = []
        for row in self.store.current_revisions():
            if row["object_type"] in {
                "budget",
                "execution_packet",
                "output_manifest",
                "task_output_manifest",
                "output_capture",
                "output_cleanup_plan",
            }:
                continue
            records.append(
                {key: value for key, value in row["payload"].items() if key != "output_policy"}
            )
        return records

    def plan_cleanup(self, ctx, task_ref):
        """Persist a dry run with current reference/retention checks; move no files."""
        require_scope(self.store, ctx.scope, "project.admin")
        task, _ = exact(self.store, task_ref, "task")

        def cb(h):
            _, current_task = self._head("task", task.object_id)
            if not current_task or not flow.closed_is_terminal(current_task.get("phase")):
                raise KernelError(invalid_input("output cleanup requires a closed task"))
            _, summary = self._head("task_output_manifest", task.object_id)
            if summary is None:
                raise KernelError(required_fact_unknown("task has no captured output summary"))
            # Re-evaluate protection at planning time, so new citations and
            # elapsed retention are respected without rewriting the close record.
            original = TaskOutputManifest.from_dict(summary)
            refs = ReferenceIndex.scan(self._reference_records())
            from dataclasses import replace

            now = _now()
            entries = tuple(
                replace(
                    item,
                    protected=refs.references(item.output)
                    or (
                        item.output.retention_until is not None
                        and item.output.retention_until > now
                    ),
                    cleanup_eligible=not refs.references(item.output)
                    and not (
                        item.output.retention_until is not None
                        and item.output.retention_until > now
                    )
                    and item.disposition != "adopted",
                )
                for item in original.entries
            )
            refreshed = replace(original, entries=entries)
            roots = {}
            for item in refreshed.entries:
                aid = item.output.attempt_ref["object_id"]
                _, attempt = self._head("attempt", aid)
                roots[aid] = _safe_output_file(
                    Path(attempt["output_execution_root"]), attempt["output_directory"]
                )
            plan = self.collector.plan_cleanup(refreshed, attempt_roots=roots, now=now)
            oid = (
                "cleanup-"
                + sha256_digest({"principal": ctx.scope.principal_id, "key": ctx.idempotency_key})[
                    :24
                ]
            )
            ref = self._publish(
                h,
                "output_cleanup_plan",
                oid,
                {
                    **plan.body(),
                    "task_ref": task.to_dict(),
                    "close_manifest_digest": original.digest(),
                    "reviewed_manifest": refreshed.body(),
                },
            )
            h.outcome.object_refs = (ref,)
            h.audit(
                "output.cleanup.planned",
                {
                    "plan_ref": ref.to_dict(),
                    "mode": "dry_run",
                    "candidate_count": len(plan.candidates),
                },
            )

        return UnitOfWork(self.store, ctx, "output.cleanup.plan").execute(cb)

    def apply_cleanup(self, ctx, plan_ref, *, authorize=False):
        """Apply one explicitly authorized plan with a durable claim and audit.

        A failed or interrupted move remains unknown. Repeating this API only
        returns a known success or blocks; it never repeats an unknown effect.
        """
        require_scope(self.store, ctx.scope, "project.admin")
        if authorize is not True:
            raise KernelError(permission_denied("output cleanup requires explicit authorization"))
        ref, row = exact(self.store, plan_ref, "output_cleanup_plan")
        saved = row["payload"]
        manifest = TaskOutputManifest.from_dict(saved["reviewed_manifest"])
        plan = CleanupPlan(
            saved["task_manifest_digest"],
            saved["planned_at"],
            tuple(CleanupCandidate(**item) for item in saved["candidates"]),
        )
        oid = "cleanup-apply-" + sha256_digest(ref.to_dict())[:24]
        prepared = {}

        def claim(h):
            existing_ref, existing = self._head("output_cleanup_operation", oid)
            if existing is not None:
                if existing["status"] != "succeeded":
                    raise KernelError(
                        required_fact_unknown(
                            "cleanup outcome is unknown; inspect the existing operation"
                        )
                    )
                h.outcome.object_refs = (existing_ref,)
                h.outcome.operation_id = oid
                return
            task_ref = ObjectRef.from_dict(saved["task_ref"])
            _, task = self._head("task", task_ref.object_id)
            _, summary = self._head("task_output_manifest", task_ref.object_id)
            if (
                task is None
                or not flow.closed_is_terminal(task.get("phase"))
                or summary is None
                or TaskOutputManifest.from_dict(summary).digest() != saved["close_manifest_digest"]
            ):
                raise KernelError(invalid_input("cleanup task or close manifest changed"))
            references = ReferenceIndex.scan(self._reference_records())
            selected = {item.entry_id for item in plan.candidates}
            if any(
                references.references(item.output)
                for item in manifest.entries
                if item.output.entry_id in selected
            ):
                raise KernelError(
                    invalid_input("new output references invalidate the cleanup plan")
                )
            roots = {}
            for candidate in plan.candidates:
                _, attempt = self._head("attempt", candidate.attempt_id)
                roots[candidate.attempt_id] = _safe_output_file(
                    Path(attempt["output_execution_root"]), attempt["output_directory"]
                )
            body = {
                "operation_id": oid,
                "plan_ref": ref.to_dict(),
                "status": "applying",
                "authorized_by": ctx.scope.principal_id,
                "mode": "recoverable_quarantine",
            }
            claim_ref = self._publish(h, "output_cleanup_operation", oid, body)
            h.outcome.object_refs = (claim_ref,)
            h.outcome.operation_id = oid
            h.audit("output.cleanup.authorized", {"operation_id": oid, "plan_ref": ref.to_dict()})
            prepared.update(body=body, roots=roots)

        uow = UnitOfWork(self.store, ctx, "output.cleanup.apply")
        receipt = uow.execute(claim)
        if not uow.did_commit or not prepared:
            return receipt
        try:
            moved = self.collector.apply_cleanup(
                plan, task_manifest=manifest, attempt_roots=prepared["roots"], authorize=True
            )
            status = "succeeded" if len(moved) == len(plan.candidates) else "unknown"
            observation = {"moved_entry_ids": [candidate.entry_id for candidate in moved]}
        except Exception as exc:
            status = "unknown"
            observation = {"error_type": type(exc).__name__}
        settled = {**prepared["body"], **observation, "status": status}

        def settle(h):
            operation_ref = self._publish(h, "output_cleanup_operation", oid, settled)
            h.outcome.object_refs = (operation_ref,)
            h.audit("output.cleanup.settled", {"operation_id": oid, "status": status})

        settle_ctx = CommandContext(
            ctx.scope, ctx.command_id, oid + ":settle", sha256_digest(settled)
        )
        result = UnitOfWork(self.store, settle_ctx, "output.cleanup.settle").execute(settle)
        if result.status == "rejected":
            raise KernelError(result.error)
        return receipt
