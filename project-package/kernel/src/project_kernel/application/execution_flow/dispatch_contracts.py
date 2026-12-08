"""Strict internal batch/branch contract for execution-flow dispatch."""

from __future__ import annotations

import json
from functools import lru_cache
from typing import Any, Mapping

from jsonschema import Draft202012Validator

from ...contracts.resources import contracts_root

DISPATCH_SCHEMA_VERSION = "execution_flow.dispatch.v0.1.0"
DISPATCH_OBJECT_TYPES = {
    "batch": "execution_flow_dispatch_batch",
    "branch": "execution_flow_dispatch_branch",
}


@lru_cache(maxsize=1)
def _schema() -> dict[str, Any]:
    path = contracts_root() / "execution_flow_v1" / "execution-flow-dispatch.schema.json"
    return json.loads(path.read_text(encoding="utf-8"))


def validate_dispatch_payload(kind: str, payload: Mapping[str, Any]) -> dict[str, Any]:
    if kind not in DISPATCH_OBJECT_TYPES:
        raise ValueError("unsupported dispatch object kind")
    if not isinstance(payload, Mapping):
        raise ValueError("dispatch payload must be an object")
    body = json.loads(json.dumps(dict(payload), ensure_ascii=False, allow_nan=False))
    Draft202012Validator(_schema()).validate(body)
    expected = "DispatchBatch" if kind == "batch" else "DispatchBranch"
    if body["kind"] != expected:
        raise ValueError("dispatch kind does not match the selected object")
    return body
