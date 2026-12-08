"""Pure serialization of an execution scope for persistence and digests.

Shared by the application layer (attempt service, execution flow) and internal
providers (trusted scoped process) so neither side imports across the boundary.
"""

from __future__ import annotations


def _scope_snapshot(scope):
    """Persist the complete trusted scope without reconstituting authority from JSON."""
    return {
        "project_id": scope.project_id,
        "store_id": scope.store_id,
        "principal_id": scope.principal_id,
        "capabilities": sorted(scope.capabilities),
        "mode": scope.mode,
        "workspace_id": scope.workspace_id,
        "session_id": scope.session_id,
        "task_id": scope.task_id,
        "attempt_id": scope.attempt_id,
        "resolved_config_ref": (
            scope.resolved_config_ref.to_dict() if scope.resolved_config_ref else None
        ),
        "rule_refs": [ref.to_dict() for ref in scope.rule_refs],
    }
