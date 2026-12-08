"""Verified sink effects outrank a mistaken human absence assertion (G/H)."""

from __future__ import annotations

import json

import pytest

from p04_delivery.helpers import Harness, ctx, seed_revision


def _start(harness):
    harness.to_delivery_ready()
    approval_id, digest = harness.approved()
    claim = harness.svc.claim_delivery(ctx("claim"), approval_id, digest)
    operation_id = claim.object_refs[0].object_id
    harness.svc.apply_start_delivery(ctx("start"), operation_id)
    manifest = harness.svc._delivery_manifest(operation_id, harness.svc._snapshot("snap-1"))
    return approval_id, digest, operation_id, manifest


def _assert_approval_cannot_authorize_a_second_effect(harness, approval_id, digest, operation_id):
    approval, _ = harness.svc._head_payload("approval", approval_id)
    assert approval["apply_started"] is True
    assert approval["operation_id"] == operation_id
    revoked = harness.svc.approval_revoke(
        ctx("revoke"), approval_id, digest,
        is_human=True, reason="mistaken absence must not enable a second delivery",
    )
    assert revoked.status == "rejected"
    assert revoked.error.code == "CANCEL_PENDING"
    reclaimed = harness.svc.claim_delivery(ctx("second-claim"), approval_id, digest)
    assert reclaimed.status == "rejected"
    assert harness.svc._delivery_heads() == [operation_id]
    assert len(list((harness.tmp_path / "exports").glob("*/manifest.json"))) == 1


@pytest.mark.parametrize("state", ["applying", "unknown"])
def test_attest_rejects_a_bundle_already_applied_without_settlement(tmp_path, monkeypatch, state):
    harness = Harness(tmp_path)
    try:
        approval_id, digest, operation_id, manifest = _start(harness)
        if state == "unknown":
            harness.svc.delivery_reconcile(ctx("unknown"), operation_id)
        harness.exporter.export(manifest, "exports")
        target = tmp_path / "exports" / operation_id / "manifest.json"
        original = target.read_bytes()

        def no_write(*args, **kwargs):
            pytest.fail("attest/reconcile must only observe the existing effect")

        monkeypatch.setattr(harness.exporter, "export", no_write)
        attested = harness.svc.attest_absence(
            ctx("mistaken-attest"), operation_id, reason="operator made a mistake", is_human=True
        )
        assert attested.status == "rejected"
        assert attested.error.code == "INVALID_INPUT"
        assert "already applied" in attested.error.message
        assert harness.store.current_head_ids("fence") == []
        assert harness.operation(operation_id)["status"] == state
        reconciled = harness.svc.delivery_reconcile(ctx("recover"), operation_id)
        assert reconciled.status == "committed"
        assert harness.operation(operation_id)["status"] == "applied"
        assert harness.operation(operation_id)["manifest_digest"] == manifest.digest()
        assert target.read_bytes() == original
        _assert_approval_cannot_authorize_a_second_effect(harness, approval_id, digest, operation_id)
    finally:
        harness.close()


@pytest.mark.parametrize("state", ["applying", "unknown"])
@pytest.mark.parametrize("fence_source", ["human", "legacy"])
def test_reconcile_applied_overrides_prior_absence_fence(
    tmp_path, monkeypatch, state, fence_source
):
    harness = Harness(tmp_path)
    try:
        approval_id, digest, operation_id, manifest = _start(harness)
        if state == "unknown":
            harness.svc.delivery_reconcile(ctx("unknown"), operation_id)
        if fence_source == "human":
            attested = harness.svc.attest_absence(
                ctx("attest-before-publication"), operation_id,
                reason="sink was absent at inspection", is_human=True,
            )
            assert attested.status == "accepted"
            fence_ref = attested.object_refs[0]
        else:
            fence_ref = seed_revision(
                harness.store, "fence", "old-fence", {"operation_id": operation_id}, "old-fence"
            )
        fence_before = harness.store.get_revision(fence_ref)
        harness.exporter.export(manifest, "exports")
        target = tmp_path / "exports" / operation_id / "manifest.json"
        original = target.read_bytes()

        def no_write(*args, **kwargs):
            pytest.fail("reconciliation must not apply a second effect")

        monkeypatch.setattr(harness.exporter, "export", no_write)
        reconciled = harness.svc.delivery_reconcile(ctx("reconcile-after-publication"), operation_id)
        assert reconciled.status == "committed"
        operation = harness.operation(operation_id)
        assert operation["status"] == operation["effect_status"] == "applied"
        assert operation["manifest_digest"] == manifest.digest()
        assert "fence_evidence_ref" not in operation
        assert harness.store.get_revision(fence_ref) == fence_before
        events = harness.store.conn.execute(
            "SELECT payload, object_refs FROM audit_event "
            "WHERE event_type='delivery.absence_fence_contradicted'"
        ).fetchall()
        assert len(events) == 1
        event = json.loads(events[0][0])
        assert event["operation_id"] == operation_id
        assert event["fence_evidence_ref"] == fence_ref.to_dict()
        assert event["verified_digest"] == manifest.digest()
        assert fence_ref.to_dict() in json.loads(events[0][1])
        assert target.read_bytes() == original
        _assert_approval_cannot_authorize_a_second_effect(harness, approval_id, digest, operation_id)
    finally:
        harness.close()


def test_attest_observes_outside_the_write_transaction_and_replay_does_not_reobserve(
    tmp_path, monkeypatch
):
    harness = Harness(tmp_path)
    try:
        _, _, operation_id, manifest = _start(harness)
        observe = harness.provider.observe
        calls = []

        def outside_transaction(*args, **kwargs):
            assert not harness.store.conn.in_transaction
            calls.append(args[0])
            return observe(*args, **kwargs)

        monkeypatch.setattr(harness.provider, "observe", outside_transaction)
        attested = harness.svc.attest_absence(
            ctx("attest"), operation_id, reason="checked sink", is_human=True
        )
        assert attested.status == "accepted"
        assert calls == [operation_id]
        harness.exporter.export(manifest, "exports")
        replay = harness.svc.attest_absence(
            ctx("attest"), operation_id, reason="checked sink", is_human=True
        )
        assert replay == attested
        assert calls == [operation_id]
        harness.svc.delivery_reconcile(ctx("reconcile"), operation_id)
        assert calls == [operation_id, operation_id]
        assert harness.operation(operation_id)["status"] == "applied"
    finally:
        harness.close()
