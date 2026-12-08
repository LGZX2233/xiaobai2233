"""P0-1: a `starting` attempt with no durable handle must converge publicly.

`attempt_start` commits `starting` + task `executing` before calling the
provider, then records the provider handle in a second commit. If the process
dies after the provider started, or the handle commit fails, the attempt is
left in `starting` with no handle. `attempt.cancel` must not report a confirmed
stop it cannot observe: it converges such an attempt to `interrupted` with
explicit unknown evidence and no provider replay, after which `task.terminate`
can proceed.
"""

from __future__ import annotations

import json
import shutil
from datetime import datetime, timezone
from pathlib import Path

import pytest

from project_kernel.application.attempt.service import AttemptService
from project_kernel.application.delivery.service import DeliveryService
from project_kernel.application.design.service import DesignService
from project_kernel.contracts import ObjectRef, sha256_digest
from project_kernel.contracts.dto import (
    ExecutionHandle,
    ProviderCapabilities,
)
from project_kernel.contracts.errors import KernelError, temporary_unavailable
from project_kernel.domain import flow
from project_kernel.evidence import ArtifactStorage
from p01_store.helpers import make_store
from p02_design.helpers import context, prepare_dispatch, seed

PROJ = "proj-a"
OUTPUT_POLICY = {
    "declarations": [{"kind": "report", "relative_path": "report.txt", "retention_days": 7}],
    "budget": {"max_files": 2, "max_total_bytes": 32},
}


def governed_dispatch(store, root):
    """A dispatch whose budget pins an output policy on every strategy."""
    prepared = prepare_dispatch(store, root, confirm=False)
    budget = seed(store, "budget", "governed-budget", {"output_policy": OUTPUT_POLICY})
    body = {
        **prepared["body"],
        "budget_ref": budget.to_dict(),
        "strategies": [
            {**strategy, "budget_ref": budget.to_dict()}
            for strategy in prepared["body"]["strategies"]
        ],
    }
    design = DesignService(store)
    drafted = design.dispatch_draft(context(store, "governed-draft", body), body)
    assert drafted.status == "committed", drafted.error
    packet = drafted.object_refs[0]
    confirm = {"draft_ref": packet.to_dict(), "expected_baseline_digest": sha256_digest(body)}
    confirmed = design.dispatch_confirm(context(store, "governed-confirm", confirm), confirm)
    assert confirmed.status == "committed", confirmed.error
    return {**prepared, "packet": packet}


class ProbeExecutor:
    """A provider that counts real side effects; the start path is the only one."""

    def __init__(self):
        self.starts = 0
        self.cancels = 0
        self.polls = 0

    def capabilities(self):
        return ProviderCapabilities(
            "starting-recovery-probe", ("start",), "directory_only", can_cancel=True
        )

    def start(self, packet_ref, body, root_ref, scope, epoch):
        self.starts += 1
        attempt_id = body["attempt_id"]
        return ExecutionHandle(
            "handle-" + attempt_id,
            "starting-recovery-probe",
            "run-" + attempt_id,
            attempt_id,
            attempt_id,
            epoch,
            datetime.now(timezone.utc).isoformat(),
        )

    def cancel(self, scope, handle, reason):
        self.cancels += 1
        raise AssertionError("an attempt without a durable handle must not call provider.cancel")

    def poll(self, scope, handle):
        self.polls += 1
        raise AssertionError("a starting attempt with a lost handle must not poll")


class Harness:
    def __init__(self, tmp_path, *, governed=False):
        self.store = make_store(tmp_path, project_id=PROJ)
        self.prepared = (
            governed_dispatch(self.store, tmp_path)
            if governed
            else prepare_dispatch(self.store, tmp_path)
        )
        self.executor = ProbeExecutor()
        self.service = AttemptService(
            self.store,
            self.executor,
            artifact_storage=ArtifactStorage(tmp_path / "artifacts"),
        )
        self.start_payload = {
            "packet_ref": self.prepared["packet"].to_dict(),
            "strategy_id": "s1",
            "execution_root_ref": self.prepared["roots"]["s1"].to_dict(),
        }
        self.attempt_id = None

    def start_with_handle_failure(self):
        def fail_handle(*_args, **_kwargs):
            raise KernelError(temporary_unavailable("injected handle persistence failure"))

        self.service._record_handle = fail_handle
        with pytest.raises(KernelError) as caught:
            self.service.attempt_start(context(self.store, "start"), self.start_payload)
        assert caught.value.error.code == "TEMPORARY_UNAVAILABLE"
        self.attempt_id = self.store.current_head_ids("attempt")[0]
        # Restore the real method for later lifecycle calls in the same test.
        del self.service._record_handle

    def attempt(self):
        return self.service._head(self.attempt_id)[0]

    def task(self):
        task_id = self.prepared["task"].object_id
        head = self.store.get_head("task", task_id, "current")
        ref = ObjectRef(self.store.project_id, "task", task_id, head["revision_id"])
        return self.store.get_revision(ref)["payload"]

    def cancel(self, key="cancel", reason="provider start is unobservable"):
        head = self.store.get_head("attempt", self.attempt_id, "current")
        return self.service.attempt_cancel(
            context(self.store, key),
            {
                "attempt_ref": ObjectRef(
                    self.store.project_id, "attempt", self.attempt_id, head["revision_id"]
                ).to_dict(),
                "reason": reason,
            },
        )

    def terminate(self, key="terminate"):
        return DeliveryService(self.store).task_terminate(
            context(self.store, key),
            self.prepared["task"].to_dict(),
            "terminated",
            "provider start outcome unknown",
        )

    def audit(self, event_type):
        rows = self.store.conn.execute(
            "SELECT payload FROM audit_event WHERE event_type=? ORDER BY commit_seq, event_index",
            (event_type,),
        ).fetchall()
        return [json.loads(row[0]) for row in rows]


@pytest.fixture
def harness(tmp_path):
    instance = Harness(tmp_path)
    try:
        yield instance
    finally:
        instance.store.close()


@pytest.fixture
def governed_harness(tmp_path):
    instance = Harness(tmp_path, governed=True)
    try:
        yield instance
    finally:
        instance.store.close()


def test_handle_failure_keeps_starting_and_preserves_the_original_error(harness):
    harness.start_with_handle_failure()
    body = harness.attempt()

    assert body["status"] == "starting"
    assert "execution_handle" not in body
    assert body["handle_persistence_error"]["code"] == "TEMPORARY_UNAVAILABLE"
    assert body["unrecorded_execution_handle_id"].startswith("handle-")
    assert body["unrecorded_provider_run_id"].startswith("run-")
    assert harness.executor.starts == 1
    # 20261026 B1 re-baseline (user-approved walkthrough fix): the start path
    # now attempts an immediate stop through the still-in-memory handle when
    # the handle commit fails. The probe refuses that cancel, so the stop
    # stays outstanding and honestly recorded instead of silently unattempted.
    assert harness.executor.cancels == 1
    assert body["cancel_status"] == "unknown"
    assert "must not call provider.cancel" in body["unrecorded_stop_error"]["message"]

    [event] = harness.audit("attempt.handle_unrecorded")
    assert event["attempt_id"] == harness.attempt_id
    assert event["error"]["code"] == "TEMPORARY_UNAVAILABLE"
    assert event["error"]["message"].endswith("injected handle persistence failure")

    # The task is already executing; the attempt stays non-terminal on purpose.
    assert harness.task()["phase"] == "executing"
    assert not flow.attempt_is_terminal("starting")
    assert flow.attempt_transition("starting", "interrupted")
    assert not flow.attempt_transition("starting", "completed")


def test_cancel_converges_after_a_simulated_process_exit_before_handle_commit(harness):
    def process_exit(*_args, **_kwargs):
        raise SystemExit("simulated process exit after provider start")

    harness.service._record_handle = process_exit
    with pytest.raises(SystemExit):
        harness.service.attempt_start(context(harness.store, "crash-start"), harness.start_payload)
    del harness.service._record_handle
    harness.attempt_id = harness.store.current_head_ids("attempt")[0]

    before = harness.attempt()
    assert before["status"] == "starting"
    assert "handle_persistence_error" not in before
    assert harness.executor.starts == 1

    harness.cancel()
    after = harness.attempt()
    assert after["status"] == "interrupted"
    assert after["cancel_status"] == "unknown"
    assert harness.executor.starts == 1
    assert harness.executor.cancels == 0


def test_cancel_converges_an_unobservable_start_to_interrupted_without_replay(harness):
    harness.start_with_handle_failure()
    receipt = harness.cancel()
    body = harness.attempt()

    assert receipt.status == "committed"
    assert body["status"] == "interrupted"
    assert flow.attempt_is_terminal(body["status"])
    assert body["cancel_status"] == "unknown"
    assert body["cancel_status"] != "pending"
    assert body["cancel_reason"] == "provider start is unobservable"
    assert body["error"]["type"] == "UnobservableStartingAttempt"
    assert body["handle_persistence_error"]["code"] == "TEMPORARY_UNAVAILABLE"

    source = harness.store.get_revision(ObjectRef.from_dict(body["source_result_ref"]))["payload"]
    result = source["result"]
    assert result["status"] == "interrupted"
    assert result["provider_observation"] == "unavailable_without_handle"
    assert result["provider_restarted"] is False
    assert result["handle_persistence_error"]["code"] == "TEMPORARY_UNAVAILABLE"

    [event] = harness.audit("attempt.cancel.unobservable")
    assert event["attempt_id"] == harness.attempt_id
    assert event["attempt_status"] == "interrupted"
    assert event["cancel_status"] == "unknown"
    assert event["provider_restarted"] is False
    assert event["handle_persistence_error"]["code"] == "TEMPORARY_UNAVAILABLE"

    # The provider was started exactly once and is never polled or replayed.
    # 20261026 B1 re-baseline: the one cancel call is the start path's own
    # compensation (refused by the probe, recorded as unknown); the
    # convergence above never touches the provider again.
    assert harness.executor.starts == 1
    assert harness.executor.cancels == 1
    assert harness.executor.polls == 0


def test_task_terminate_succeeds_after_convergence_and_keeps_the_attempt_failed(harness):
    harness.start_with_handle_failure()
    harness.cancel()
    receipt = harness.terminate()

    assert receipt.status == "committed"
    task = harness.task()
    assert task["phase"] == "closed"
    assert task["terminal_outcome"] == "terminated"
    assert task["terminate_reason"] == "provider start outcome unknown"
    assert harness.attempt()["status"] == "interrupted"
    assert harness.attempt()["status"] != "completed"
    assert harness.executor.starts == 1


def test_cancel_replay_returns_the_committed_receipt_without_replaying(harness):
    harness.start_with_handle_failure()
    first = harness.cancel(key="same-cancel")
    second = harness.cancel(key="same-cancel")

    assert second == first
    assert harness.attempt()["status"] == "interrupted"
    assert harness.executor.starts == 1
    # 20261026 B1 re-baseline: the single cancel call is the start path's
    # compensation (refused by the probe). A replay of an already-terminal
    # cancel redelivers nothing; replay redelivery fires only for a
    # still-outstanding pending intent (20261026-attempt-integrity-exits).
    assert harness.executor.cancels == 1


def test_late_handle_cannot_regress_a_converged_attempt(harness):
    harness.start_with_handle_failure()
    harness.cancel()
    late = ExecutionHandle(
        "handle-late",
        "starting-recovery-probe",
        "run-late",
        harness.attempt_id,
        harness.attempt_id,
        "1",
        datetime.now(timezone.utc).isoformat(),
    )

    with pytest.raises(KernelError) as caught:
        harness.service._record_handle(
            context(harness.store, "late-handle"), harness.attempt_id, late
        )
    assert caught.value.error.code == "STALE_REVISION"
    assert harness.attempt()["status"] == "interrupted"
    assert "execution_handle" not in harness.attempt()


def test_governed_attempt_converges_and_task_terminates_with_captured_outputs(governed_harness):
    governed_harness.start_with_handle_failure()
    assert "output_policy" in governed_harness.attempt()
    governed_harness.cancel()
    body = governed_harness.attempt()

    assert body["status"] == "interrupted"
    assert body["output_manifest_ref"]
    assert "output_capture_error" not in body
    assert governed_harness.terminate().status == "committed"
    assert governed_harness.task()["phase"] == "closed"
    assert governed_harness.executor.starts == 1


def test_governed_attempt_with_released_output_dir_converges_but_closure_blocks(governed_harness):
    governed_harness.start_with_handle_failure()
    body = governed_harness.attempt()
    output_root = Path(body["output_execution_root"]) / body["output_directory"]
    assert output_root.is_dir()
    shutil.rmtree(output_root)
    governed_harness.cancel()
    body = governed_harness.attempt()

    # The attempt still reaches a terminal state; missing output evidence is
    # recorded instead of fabricating a captured manifest.
    assert body["status"] == "interrupted"
    assert "output_manifest_ref" not in body
    assert body["output_capture_error"]["code"] == "REQUIRED_FACT_UNKNOWN"

    # Task closure still refuses to invent evidence: the attempt converged but
    # the task cannot terminate until the lost output directory is reconciled.
    terminated = governed_harness.terminate()
    assert terminated.status == "rejected"
    assert terminated.error.code == "REQUIRED_FACT_UNKNOWN"
    assert governed_harness.task()["phase"] == "executing"
    assert governed_harness.executor.starts == 1
