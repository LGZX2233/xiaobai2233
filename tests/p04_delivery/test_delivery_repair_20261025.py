"""Repair attempt coverage for the 2026-10-25 delivery lifecycle fixes."""
from __future__ import annotations

import pytest
from project_kernel.application.delivery.service import DeliveryService
from project_kernel.contracts.dto import ObjectRef

from p04_delivery.helpers import Harness, ctx
from p04_delivery.memory_provider import MemoryDeliveryProvider


def _memory_harness(tmp_path):
    harness = Harness(tmp_path)
    provider = MemoryDeliveryProvider(harness.storage)
    harness.to_delivery_ready()
    from p04_delivery.helpers import patch_object

    patch_object(harness.store, "delivery_target", "dt1", provider.target(), "repair-target")
    head = harness.store.get_head("delivery_target", "dt1", "current")
    harness.target_ref = ObjectRef("proj-a", "delivery_target", "dt1", head["revision_id"])
    harness.provider = provider
    harness.svc = DeliveryService(
        harness.store, provider=provider, artifact_storage=harness.storage
    )
    return harness


def test_absent_final_failure_releases_started_latch_for_human_reapproval(tmp_path):
    harness = Harness(tmp_path)
    try:
        harness.to_delivery_ready()
        approval_id, digest = harness.approved()
        operation_id = Harness.operation_id_for("foreign-repair")
        target = tmp_path / "exports" / operation_id
        target.mkdir(parents=True)
        (target / "manifest.json").write_text('{"foreign":true}\n', encoding="utf-8")

        receipt = harness.svc.apply_delivery(ctx("foreign-repair"), approval_id, "snap-1", digest)
        assert receipt.status == "accepted"
        operation = harness.operation(operation_id)
        assert operation["status"] == "failed"
        assert operation["effect_status"] == "absent_final"
        approval, _ = harness.svc._head_payload("approval", approval_id)
        assert approval["status"] == "approved"
        assert approval["operation_id"] == operation_id
        assert approval["apply_started"] is False

        duplicate = harness.svc.claim_delivery(ctx("failed-approval-reuse"), approval_id, digest)
        assert duplicate.status == "rejected"
        revoked = harness.svc.approval_revoke(
            ctx("revoke-failed-approval"),
            approval_id,
            digest,
            is_human=True,
            reason="delivery failed before any external effect",
        )
        assert revoked.status == "committed"
        assert harness.task_phase() == "delivery_ready"

        requested = harness.svc.request_approval(
            ctx("repair-request"), "appr-repair", "snap-1", digest
        )
        assert requested.status == "committed"
        assert harness.svc.decide_approval(
            ctx("repair-decide"), "appr-repair", "approved", digest,
            is_human=True, reason="authorize a fresh delivery attempt",
        ).status == "committed"
        retried = harness.svc.apply_delivery(
            ctx("repair-new-attempt"), "appr-repair", "snap-1", digest
        )
        assert harness.operation(retried.operation_id)["status"] == "applied"
        assert retried.operation_id != operation_id
    finally:
        harness.close()


def test_expired_claim_releases_binding_for_reclaim(tmp_path):
    harness = Harness(tmp_path)
    try:
        harness.to_delivery_ready()
        approval_id, digest = harness.approved()
        first = harness.svc.claim_delivery(
            ctx("expired-claim"), approval_id, digest, lease_seconds=0
        )
        assert first.status == "committed"
        operation_id = first.object_refs[0].object_id
        reconciled = harness.svc.delivery_reconcile(ctx("expire-reconcile"), operation_id)
        assert reconciled.status == "committed"
        assert harness.operation(operation_id)["status"] == "prepared"
        approval, _ = harness.svc._head_payload("approval", approval_id)
        assert approval["operation_id"] is None
        second = harness.svc.claim_delivery(ctx("reclaim"), approval_id, digest)
        assert second.status == "committed"
        assert second.object_refs[0].object_id != operation_id
    finally:
        harness.close()


def test_same_key_claim_crash_resumes_before_provider_call(tmp_path, monkeypatch):
    harness = Harness(tmp_path)
    try:
        harness.to_delivery_ready()
        approval_id, digest = harness.approved()
        original = harness.svc._apply_start

        def crash(*args, **kwargs):
            raise RuntimeError("injected crash before apply-start")

        monkeypatch.setattr(harness.svc, "_apply_start", crash)
        with pytest.raises(RuntimeError):
            harness.svc.apply_delivery(ctx("resume-before-start"), approval_id, "snap-1", digest)
        monkeypatch.setattr(harness.svc, "_apply_start", original)

        replay = harness.svc.apply_delivery(
            ctx("resume-before-start"), approval_id, "snap-1", digest
        )
        assert replay.status == "accepted"
        assert harness.operation(replay.operation_id)["status"] == "applied"
        assert (tmp_path / "exports" / replay.operation_id / "manifest.json").exists()
    finally:
        harness.close()


def test_same_key_apply_start_crash_resumes_only_for_idempotent_provider(tmp_path, monkeypatch):
    harness = Harness(tmp_path)
    try:
        harness.to_delivery_ready()
        approval_id, digest = harness.approved()
        original = harness.svc._do_apply

        def crash(*args, **kwargs):
            raise RuntimeError("injected crash after apply-start")

        monkeypatch.setattr(harness.svc, "_do_apply", crash)
        with pytest.raises(RuntimeError):
            harness.svc.apply_delivery(ctx("resume-after-start"), approval_id, "snap-1", digest)
        monkeypatch.setattr(harness.svc, "_do_apply", original)

        replay = harness.svc.apply_delivery(
            ctx("resume-after-start"), approval_id, "snap-1", digest
        )
        assert replay.status == "accepted"
        assert harness.operation(replay.operation_id)["status"] == "applied"
        assert (tmp_path / "exports" / replay.operation_id / "manifest.json").exists()
    finally:
        harness.close()


def test_apply_start_crash_does_not_retry_a_provider_without_idempotency(tmp_path, monkeypatch):
    harness = _memory_harness(tmp_path)
    try:
        approval_id, digest = harness.approved()
        original = harness.svc._do_apply

        def crash(*args, **kwargs):
            raise RuntimeError("injected crash after apply-start")

        monkeypatch.setattr(harness.svc, "_do_apply", crash)
        with pytest.raises(RuntimeError):
            harness.svc.apply_delivery(ctx("unsafe-resume"), approval_id, "snap-1", digest)
        monkeypatch.setattr(harness.svc, "_do_apply", original)
        replay = harness.svc.apply_delivery(ctx("unsafe-resume"), approval_id, "snap-1", digest)
        assert replay.status == "accepted"
        assert harness.operation(replay.operation_id)["status"] == "applying"
        assert harness.provider.apply_calls == []
    finally:
        harness.close()


def test_only_apply_start_commit_winner_calls_non_idempotent_provider(tmp_path, monkeypatch):
    harness = _memory_harness(tmp_path)
    try:
        approval_id, digest = harness.approved()
        original = harness.svc._apply_start
        competing = DeliveryService(
            harness.store, provider=harness.provider, artifact_storage=harness.storage
        )

        def interleaved_start(start_ctx, operation_id):
            receipt, committed = competing._apply_start(start_ctx, operation_id)
            assert committed
            competing._do_apply(ctx("start-winner"), operation_id, harness.svc._snapshot("snap-1"))
            return original(start_ctx, operation_id)

        monkeypatch.setattr(harness.svc, "_apply_start", interleaved_start)
        receipt = harness.svc.apply_delivery(ctx("racing-start"), approval_id, "snap-1", digest)
        assert harness.operation(receipt.operation_id)["status"] == "applied"
        assert harness.provider.apply_calls == [(receipt.operation_id, "memory")]
    finally:
        harness.close()


def test_untyped_digest_error_cannot_prove_no_write(tmp_path, monkeypatch):
    from project_kernel.contracts.errors import KernelError, artifact_digest_mismatch

    harness = _memory_harness(tmp_path)
    try:
        approval_id, digest = harness.approved()

        def ambiguous_error(*args, **kwargs):
            raise KernelError(artifact_digest_mismatch("provider failed at an unspecified stage"))

        monkeypatch.setattr(harness.provider, "apply", ambiguous_error)
        receipt = harness.svc.apply_delivery(ctx("ambiguous-digest"), approval_id, "snap-1", digest)
        assert harness.operation(receipt.operation_id)["status"] == "unknown"
    finally:
        harness.close()


def test_human_resolution_fences_unknown_without_replaying_provider(tmp_path):
    harness = _memory_harness(tmp_path)
    try:
        approval_id, digest = harness.approved()
        harness.provider.publish_effect = False
        harness.provider.observation_unavailable = True
        applied = harness.svc.apply_delivery(ctx("unknown-human"), approval_id, "snap-1", digest)
        assert applied.status == "accepted"
        assert harness.operation(applied.operation_id)["status"] == "unknown"

        attested = harness.svc.attest_absence(
            ctx("resolve-unknown"), applied.operation_id,
            reason="operator confirmed no external effect", is_human=True
        )
        assert attested.status in {"accepted", "committed"}
        resolved = harness.svc.delivery_reconcile(ctx("resolve-unknown-reconcile"), applied.operation_id)
        assert resolved.status == "committed"
        operation = harness.operation(applied.operation_id)
        assert operation["status"] == "failed"
        assert operation["effect_status"] == "absent_final"
        assert operation["fence_evidence_ref"]["object_type"] == "fence"
        assert harness.provider.apply_calls == [(applied.operation_id, "memory")]
        approval, _ = harness.svc._head_payload("approval", approval_id)
        assert approval["status"] == "approved"
        assert approval["operation_id"] == applied.operation_id
        assert approval["apply_started"] is False
        revoked = harness.svc.approval_revoke(
            ctx("revoke-human-fence"),
            approval_id,
            digest,
            is_human=True,
            reason="confirmed no external effect; require a new approval",
        )
        assert revoked.status == "committed"
        assert harness.task_phase() == "delivery_ready"
    finally:
        harness.close()
