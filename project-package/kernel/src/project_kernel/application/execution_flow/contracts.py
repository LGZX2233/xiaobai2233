"""Strict payload validation for the independent execution-flow contract."""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Any, Mapping

from jsonschema import Draft202012Validator

from ...contracts.resources import contracts_root

SCHEMA_VERSION = "execution_flow.v0.1.0"
CONTRACT_KINDS = {
    "baseline": ("BaselineSet", "baseline_id", "execution_flow_baseline"),
    "handoff": ("HandoffContract", "handoff_id", "execution_flow_handoff"),
    "module": ("ModuleContract", "module_id", "execution_flow_module"),
    "acceptance": ("AcceptanceBundle", "acceptance_id", "execution_flow_acceptance"),
    "comparability": ("ComparabilityProfile", "profile_id", "execution_flow_comparability"),
}


@lru_cache(maxsize=1)
def _schema() -> dict[str, Any]:
    path = contracts_root() / "execution_flow_v1" / "execution-flow.schema.json"
    return json.loads(path.read_text(encoding="utf-8"))


def validate_contract(kind: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    """Return a detached JSON object after validating its exact versioned shape."""
    if kind not in CONTRACT_KINDS:
        raise ValueError("unsupported execution-flow contract kind")
    if not isinstance(payload, Mapping):
        raise ValueError("execution-flow contract must be an object")
    body = json.loads(json.dumps(dict(payload), ensure_ascii=False, allow_nan=False))
    Draft202012Validator(_schema()).validate(body)
    expected_kind, identity_field, _object_type = CONTRACT_KINDS[kind]
    if body["kind"] != expected_kind or body.get(identity_field) != body.get("contract_id"):
        raise ValueError("contract kind and stable contract_id must match the selected object")
    typed_refs: list[tuple[Mapping[str, Any], str]] = []
    if kind == "baseline":
        typed_refs.append((body["acceptance_ref"], "execution_flow_acceptance"))
        typed_refs.extend((ref, "execution_flow_module") for ref in body["module_refs"])
    elif kind == "handoff":
        typed_refs.extend(
            (body[field], expected)
            for field, expected in (
                ("baseline_ref", "execution_flow_baseline"),
                ("acceptance_ref", "execution_flow_acceptance"),
            )
        )
    elif kind == "comparability":
        typed_refs.extend(
            (body[field], expected)
            for field, expected in (
                ("baseline_ref", "execution_flow_baseline"),
                ("acceptance_ref", "execution_flow_acceptance"),
            )
        )
    for ref, expected_type in typed_refs:
        if ref["object_type"] != expected_type:
            raise ValueError(f"{kind} requires a {expected_type} reference")
    return body


def exact_refs(value: Any):
    """Yield exact revision references anywhere in a validated contract."""
    if isinstance(value, dict):
        if {"project_id", "object_type", "object_id", "revision_id", "digest"} <= value.keys():
            yield value
        else:
            for item in value.values():
                yield from exact_refs(item)
    elif isinstance(value, list):
        for item in value:
            yield from exact_refs(item)
