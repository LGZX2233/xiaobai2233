"""Shared constants and pure helpers for the P06 read models.

The vocabulary here is part of the public query payloads: timeline object
categories, the approval status set and the normalized environment fact
projection. Keeping it separate lets every query mixin share one definition
without importing the ``QueryService`` facade.
"""

from __future__ import annotations

from typing import Any

_APPROVAL_STATUSES = ("pending", "approved", "rejected", "expired", "superseded", "revoked")

_CATEGORY_BY_TYPE = {
    "requirement": "requirement",
    "design": "design",
    "execution_packet": "dispatch",
    "approval": "approval",
    "delivery": "delivery",
    "verification": "verification",
    "attempt": "attempt",
    "task": "task",
    "artifact": "artifact",
    "archive_manifest": "archive",
}

_FACT_STATES = ("satisfied", "missing", "too_old", "unknown", "not_checked")


def _category(object_type: str) -> str:
    return _CATEGORY_BY_TYPE.get(object_type, "revision")


def _normalize_fact(fact: Any) -> dict[str, Any]:
    """Project an EnvironmentSnapshot fact onto the report fields (04 §5)."""
    if not isinstance(fact, dict):
        return {
            "requirement": None,
            "required_version": None,
            "installed_version": None,
            "path": None,
            "state": "unknown",
            "detail": fact,
        }
    state = fact.get("state")
    if state not in _FACT_STATES:
        state = "unknown"
    return {
        "requirement": fact.get("requirement") or fact.get("name") or fact.get("requirement_ref"),
        "required_version": fact.get("required_version") or fact.get("requirement_version"),
        "installed_version": (
            fact.get("installed_version") or fact.get("actual_version") or fact.get("version")
        ),
        "path": fact.get("path") or fact.get("locator"),
        "state": state,
        "detail": fact,
    }
