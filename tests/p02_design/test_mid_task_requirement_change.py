"""Mid-task requirement change through the existing commands (executing re-plan).

The v1 contract has no ``requirement.supersede`` command.  This suite pins the
minimal adopted route: while a task is ``executing`` and its current packet has
no unsettled attempt, a new requirement/acceptance revision can be confirmed and
a newly drafted packet can replace ``task.packet_ref`` without retconning the
old packet, attempt or later evidence.
"""

from __future__ import annotations

import copy
import sys
from dataclasses import replace

from project_kernel.application.attempt.service import AttemptService
from project_kernel.application.design.service import DesignService
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.dto import ExpectedHead, ObjectRef, ProviderCapabilities
from project_kernel.domain import flow
from project_kernel.evidence import ArtifactStorage

from p01_store.helpers import make_store
from p02_design.helpers import context, prepare_dispatch
from p03_attempt.fixture_executor import FixtureSubprocessExecutor


class _RunningExecutor:
    """TEST-ONLY provider that leaves its attempt non-terminal (running)."""

    def __init__(self) -> None:
        self.calls = 0

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities("running-test-provider", ("run",), "directory_only")

    def run(self, strategy_id, execution_root):
        self.calls += 1
        return {"status": "running", "stdout": b"still running", "stderr": b""}


def _attempt_service(store, tmp_path, executor=None):
    return AttemptService(
        store,
        executor=executor,
        artifact_storage=ArtifactStorage(tmp_path / "artifacts"),
    )


def _task(store, task_id):
    head = store.get_head("task", task_id, "current")
    return store.get_revision(
        ObjectRef(store.project_id, "task", task_id, head["revision_id"])
    )["payload"]


def _start(service, packet, root, key):
    payload = {
        "packet_ref": packet.to_dict(),
        "strategy_id": "s1",
        "execution_root_ref": root.to_dict(),
    }
    receipt = service.attempt_start(context(service.store, key, payload), payload)
    assert receipt.status == "accepted", receipt.error
    return receipt


def _save_v2_draft(store, prepared, key="req-v2-save"):
    """Append the changed requirement as a new draft revision (same object)."""
    old_draft = ObjectRef.from_dict(
        store.get_revision(prepared["requirement"])["payload"]["confirmed_from_ref"]
    )
    draft_head = store.get_head("requirement", old_draft.object_id, "draft")
    save_ctx = replace(
        context(store, key),
        expected_heads=(
            ExpectedHead(old_draft, "draft", str(draft_head["head_version"])),
        ),
    )
    saved = DesignService(store).requirement_save(
        save_ctx,
        {
            "object_id": prepared["requirement"].object_id,
            "title": "output v2",
            "source_text": "produce output and also handle the changed v2 semantics",
            "assumptions": [],
            "negative_requirements": [],
            "source_refs": [],
        },
    )
    assert saved.status == "committed", saved.error
    return saved.object_refs[0]


def _save_and_confirm_v2(store, prepared):
    """Record and confirm the changed requirement through public services."""
    design = DesignService(store)
    draft_ref = _save_v2_draft(store, prepared)
    requirement_id = prepared["requirement"].object_id
    current = store.get_head("requirement", requirement_id, "current")
    confirm_ctx = replace(
        context(store, "req-v2-confirm"),
        expected_heads=(
            ExpectedHead(
                ObjectRef(
                    store.project_id,
                    "requirement",
                    requirement_id,
                    current["revision_id"],
                ),
                "current",
                str(current["head_version"]),
            ),
        ),
    )
    item = {
        **prepared["item"],
        "item_id": "i2",
        "requirement_ref": draft_ref.to_dict(),
        "criterion": "v2 output semantics match",
    }
    confirmed = design.requirement_confirm(
        confirm_ctx,
        {
            "draft_ref": draft_ref.to_dict(),
            "acceptance_items": [item],
            "confirmed_assumptions": [],
        },
    )
    assert confirmed.status == "committed", confirmed.error
    requirement, acceptance = confirmed.object_refs
    return {"requirement": requirement, "acceptance": acceptance, "draft": draft_ref}


def _draft_replacement(store, prepared, confirmed):
    body = copy.deepcopy(prepared["body"])
    body["requirement_refs"] = [confirmed["requirement"].to_dict()]
    body["acceptance_refs"] = [confirmed["acceptance"].to_dict()]
    body["strategies"] = [
        {**strategy, "acceptance_refs": [confirmed["acceptance"].to_dict()]}
        for strategy in prepared["body"]["strategies"]
    ]
    receipt = DesignService(store).dispatch_draft(
        context(store, "packet-v2-draft"), body
    )
    assert receipt.status == "committed", receipt.error
    return {"packet": receipt.object_refs[0], "body": body}


def _confirm_packet(store, batch, key="packet-v2-confirm"):
    return DesignService(store).dispatch_confirm(
        context(store, key),
        {
            "draft_ref": batch["packet"].to_dict(),
            "expected_baseline_digest": sha256_digest(batch["body"]),
        },
    )


def test_executing_replan_confirms_replacement_packet_between_attempts(tmp_path):
    store = make_store(tmp_path, project_id="proj-a")
    try:
        prepared = prepare_dispatch(store, tmp_path)
        service = _attempt_service(
            store,
            tmp_path,
            FixtureSubprocessExecutor(
                {"s1": [sys.executable, "-c", "print('v1 work')"]}
            ),
        )
        first = _start(
            service, prepared["packet"], prepared["roots"]["s1"], "attempt-v1-start"
        )
        assert service._attempt_status(first.operation_id) == "completed"
        old_attempt_ref = ObjectRef(
            store.project_id,
            "attempt",
            first.operation_id,
            store.get_head("attempt", first.operation_id, "current")["revision_id"],
        )
        old_packet_row = store.get_revision(prepared["packet"])
        old_attempt_row = store.get_revision(old_attempt_ref)
        old_requirement_row = store.get_revision(prepared["requirement"])
        old_acceptance_row = store.get_revision(prepared["acceptance"])
        assert _task(store, prepared["task"].object_id)["phase"] == "executing"

        confirmed = _save_and_confirm_v2(store, prepared)
        replacement = _draft_replacement(store, prepared, confirmed)
        result = _confirm_packet(store, replacement)
        assert result.status == "committed", result.error

        task = _task(store, prepared["task"].object_id)
        assert task["phase"] == "executing"
        assert task["packet_ref"] == replacement["packet"].to_dict()
        assert (
            store.get_head(
                "execution_packet", replacement["packet"].object_id, "current"
            )["revision_id"]
            == replacement["packet"].revision_id
        )
        assert (
            store.get_head("requirement", prepared["requirement"].object_id, "current")[
                "revision_id"
            ]
            == confirmed["requirement"].revision_id
        )
        assert (
            store.get_head("acceptance", prepared["acceptance"].object_id, "current")[
                "revision_id"
            ]
            == confirmed["acceptance"].revision_id
        )

        # Old facts are appended-to, never rewritten or retracted.
        assert store.get_revision(prepared["packet"]) == old_packet_row
        assert (
            store.get_head("execution_packet", prepared["packet"].object_id, "current")[
                "revision_id"
            ]
            == prepared["packet"].revision_id
        )
        assert store.get_revision(old_attempt_ref) == old_attempt_row
        assert store.get_revision(prepared["requirement"]) == old_requirement_row
        assert store.get_revision(prepared["acceptance"]) == old_acceptance_row

        # The replacement packet is startable (task stays executing).
        second = _start(
            service, replacement["packet"], prepared["roots"]["s1"], "attempt-v2-start"
        )
        assert second.operation_id != first.operation_id
        assert service._attempt_status(second.operation_id) == "completed"
        attempts = store.conn.execute(
            "SELECT DISTINCT object_id FROM revision WHERE type='attempt'"
        ).fetchall()
        assert {row[0] for row in attempts} == {first.operation_id, second.operation_id}
        assert (
            _task(store, prepared["task"].object_id)["packet_ref"]
            == replacement["packet"].to_dict()
        )
    finally:
        store.close()


def test_executing_replan_rejected_while_current_packet_attempt_is_open(tmp_path):
    store = make_store(tmp_path, project_id="proj-a")
    try:
        prepared = prepare_dispatch(store, tmp_path)
        executor = _RunningExecutor()
        service = _attempt_service(store, tmp_path, executor)
        opened = _start(
            service, prepared["packet"], prepared["roots"]["s1"], "open-attempt"
        )
        assert service._attempt_status(opened.operation_id) == "running"
        task_before = _task(store, prepared["task"].object_id)
        old_packet_row = store.get_revision(prepared["packet"])

        confirmed = _save_and_confirm_v2(store, prepared)
        replacement = _draft_replacement(store, prepared, confirmed)
        result = _confirm_packet(store, replacement)
        assert result.status == "rejected"
        assert result.error.code == "REQUIRED_FACT_UNKNOWN"
        assert "active attempts" in result.error.message
        assert opened.operation_id in result.error.message

        # Nothing moved: same task revision/packet, no new packet head, same attempt.
        task_after = _task(store, prepared["task"].object_id)
        assert task_after == task_before
        assert task_after["phase"] == "executing"
        assert task_after["packet_ref"] == prepared["packet"].to_dict()
        assert (
            store.get_head(
                "execution_packet", replacement["packet"].object_id, "current"
            )
            is None
        )
        assert store.get_revision(prepared["packet"]) == old_packet_row
        assert service._attempt_status(opened.operation_id) == "running"
        assert executor.calls == 1
    finally:
        store.close()


def test_unconfirmed_requirement_draft_cannot_enter_a_packet(tmp_path):
    store = make_store(tmp_path, project_id="proj-a")
    try:
        prepared = prepare_dispatch(store, tmp_path)
        design = DesignService(store)
        draft_ref = _save_v2_draft(store, prepared, "req-draft-only")
        packets_before = store.conn.execute(
            "SELECT COUNT(*) FROM revision WHERE type='execution_packet'"
        ).fetchone()[0]

        body = copy.deepcopy(prepared["body"])
        body["requirement_refs"] = [draft_ref.to_dict()]
        result = design.dispatch_draft(context(store, "packet-from-draft"), body)
        assert result.status == "rejected"
        assert result.error.code == "STALE_REVISION"
        assert (
            store.conn.execute(
                "SELECT COUNT(*) FROM revision WHERE type='execution_packet'"
            ).fetchone()[0]
            == packets_before
        )
        assert (
            store.get_head("requirement", prepared["requirement"].object_id, "current")[
                "revision_id"
            ]
            == prepared["requirement"].revision_id
        )
    finally:
        store.close()


def test_executing_replan_does_not_rewrite_old_verification_or_approval(tmp_path):
    """Old verification/approval facts stay exactly as recorded after re-plan.

    A full invalidation of a pending approval against the replaced packet is a
    known residual (approval_pending/verifying/delivery_ready are out of scope);
    this asserts the adopted route never silently rewrites those facts.
    """
    from p04_delivery.helpers import Harness, ctx as delivery_ctx

    harness = Harness(tmp_path)
    try:
        harness.to_delivery_ready()
        snapshot_id, snapshot_digest, _ = harness.freeze()
        requested = harness.svc.request_approval(
            delivery_ctx("request-1"), "appr-1", snapshot_id, snapshot_digest
        )
        assert requested.status == "committed", requested.error
        approval_ref = requested.object_refs[0]
        approval_row = harness.store.get_revision(approval_ref)
        assert approval_row["payload"]["status"] == "pending"
        assert harness.task_phase() == "approval_pending"

        report_ref = harness.report_ref
        report_row = harness.store.get_revision(report_ref)
        assert report_row["payload"]["validity"] == "current"

        # A new attempt is legal from approval_pending and returns to executing.
        restarted = harness.attempt.attempt_start(
            delivery_ctx("replan-attempt"),
            {
                "packet_ref": harness.prepared["packet"].to_dict(),
                "strategy_id": "s1",
                "execution_root_ref": harness.prepared["roots"]["s1"].to_dict(),
            },
        )
        assert restarted.status == "accepted", restarted.error
        assert harness.task_phase() == "executing"

        prepared = harness.prepared
        confirmed = _save_and_confirm_v2(harness.store, prepared)
        replacement = _draft_replacement(harness.store, prepared, confirmed)
        result = _confirm_packet(harness.store, replacement)
        assert result.status == "committed", result.error

        task = _task(harness.store, prepared["task"].object_id)
        assert task["phase"] == "executing"
        assert task["packet_ref"] == replacement["packet"].to_dict()
        # The old verification report and the pending approval keep their bytes
        # and their current heads; the re-plan does not retcon or supersede them.
        assert harness.store.get_revision(report_ref) == report_row
        assert (
            harness.store.get_head("verification", report_ref.object_id, "current")[
                "revision_id"
            ]
            == report_ref.revision_id
        )
        assert harness.store.get_revision(approval_ref) == approval_row
        assert (
            harness.store.get_head("approval", approval_ref.object_id, "current")[
                "revision_id"
            ]
            == approval_ref.revision_id
        )
        assert (
            harness.store.get_revision(approval_ref)["payload"]["status"] == "pending"
        )
    finally:
        harness.close()


def test_flow_allows_replan_only_in_executing():
    for command in ("dispatch.draft", "dispatch.confirm"):
        transition = flow.task_transition("executing", command)
        assert isinstance(transition, flow.ProposedTransition), command
        assert transition.to_state == "executing"
        for phase in ("verifying", "delivery_ready", "approval_pending", "delivering"):
            assert isinstance(flow.task_transition(phase, command), flow.Rejection), (
                phase,
                command,
            )
