"""Read the exact source dependencies pinned to a managed attempt."""

from ...contracts import sha256_digest
from ...contracts.errors import KernelError, stale_revision
from ..design.references import current

INPUT_MANIFEST = "execution_flow_integration_inputs"


def integration_input_id(packet_ref, root_ref):
    return "integration-" + sha256_digest({"packet": packet_ref, "root": root_ref})[:32]


def require_current_ref(store, raw, kind):
    ref, row = current(store, raw, kind)
    if raw.get("digest") != row["digest"]:
        raise KernelError(stale_revision("integration dependency digest differs from the stored revision"))
    return ref, row


def assert_source_heads_current(store, manifest):
    current(store, manifest["packet_ref"], "execution_packet")
    current(store, manifest["execution_root_ref"], "execution_root")
    _, batch = require_current_ref(store, manifest["source_batch_ref"], "execution_flow_dispatch_batch")
    require_current_ref(store, batch["payload"]["baseline_ref"], "execution_flow_baseline")
    for source in manifest["sources"]:
        for field, kind in (
            ("branch_ref", "execution_flow_dispatch_branch"), ("form_ref", "execution_flow_branch_task_form"),
            ("attempt_ref", "attempt"), ("candidate_ref", "candidate_manifest"), ("registration_ref", "artifact"),
        ):
            require_current_ref(store, source[field], kind)


def assert_integration_inputs_current(store, attempt):
    """Return the ready input record after checking every pinned dependency."""
    raw = attempt.get("integration_inputs_ref")
    if raw is None:
        return
    _, row = require_current_ref(store, raw, INPUT_MANIFEST)
    body = row["payload"]
    if (body.get("status") != "ready" or body["packet_ref"] != attempt.get("packet_ref")
            or body["execution_root_ref"] != attempt.get("execution_root_ref")
            or body["strategy_id"] != attempt.get("strategy_id")):
        raise KernelError(stale_revision("integration inputs no longer bind the exact attempt root and packet"))
    assert_source_heads_current(store, body)
    return row
