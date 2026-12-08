"""Offline CLI for the controlled test-store replacement (backend-gaps G9).

The RPC surface deliberately never replaces an active project store, and this
entry keeps that boundary: it is an explicit, human-run maintenance tool for
explicitly configured **test** project roots only. Ordinary deployments never
touch it, and the frontend only needs to show the command (backend-gaps G9).

Usage::

    python -m project_kernel.evidence.recover --config recovery.json

Config keys (all required)::

    live_path       absolute path of the test store being replaced
    project_id / store_id   identity of that store
    backup_root     absolute root that holds the verified backup image
    audit_root      absolute root for intent/history/receipt (outside the DB)
    artifact_root   absolute artifact storage root for verification
    principal       trusted maintenance principal (needs project.admin)
    action          "apply" or "reconcile" (reconcile never repeats a swap)
    idempotency_key stable key; same key + payload replays the receipt
    payload         the restore.apply payload (restore_plan_ref and human_decision_ref)

Optional ``target_id`` must be a non-empty string matching the approved
controlled target. If omitted, it defaults to ``store_id``.

The exit code is 0 for a ``succeeded`` receipt, 1 for entry or configuration
errors, and 2 for receipts requiring inspection of the audit directory.

The implementation lives in the headless consumer layer
(:mod:`project_kernel.interfaces.headless.recover_cli`) because it wires the
application-layer recovery authorization; the ``evidence.recover`` module is
a thin ``python -m`` shell that keeps the documented entry point and respects
the evidence-layer import boundary (p05 provider-boundary check).
"""

from ..interfaces.headless.recover_cli import main

if __name__ == "__main__":
    raise SystemExit(main())
