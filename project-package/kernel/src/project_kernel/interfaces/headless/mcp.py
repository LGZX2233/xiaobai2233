"""Optional MCP stdio adapter; all project behavior remains in the Kernel.

Targets the official Python SDK 2.3 API. Importing the core never imports MCP.
Tool schemas contain no trusted identities, Store paths or provider launchers.

Phase 1 (CALL-AMP-FIX-20261019) adds the aggregate tools ``kernel_host_sync``,
``kernel_host_pull`` and ``kernel_host_commit_batch`` on top of the unchanged
single-object tools. Aggregate tools default on; ``aggregate_tools=False`` (or
``PK_AGGREGATE_TOOLS=0``) restores the exact pre-aggregate catalog and behavior.

Phase 2 (PK-ASSET-EXP-20261026) optionally exposes read-only design assets:
``kernel://assets/...`` resources (whitelisted workspace files with sha256
metadata) and skill prompts from the project registry. Pass ``asset_root``
(an absolute workspace directory) to enable; omitting it, or setting
``PK_ASSET_RESOURCES=0``, keeps the exact pre-asset catalog and behavior.
Asset writes never go through this layer; the kernel command surface stays
the only write path.
"""

from __future__ import annotations

import argparse
import asyncio
import concurrent.futures
import json
import math
import os
import queue
import sys
import threading
from collections.abc import Mapping
from copy import deepcopy
from pathlib import Path
from typing import Any
from urllib.parse import unquote

from jsonschema import Draft202012Validator

from ... import __version__
from ...application.design.service import BATCH_REUSABLE_COMMANDS
from ...contracts import ValidationError
from ...contracts.errors import KernelError
from ...contracts.resources import contracts_root
from ...mode_policy import ModePolicy
from .aggregate import HostAggregator, HostCallBudget
from .assets import AssetExposure, assets_enabled, normalize_asset_root
from .client import (
    CommandRejected,
    HeadlessError,
    UnknownCommandOutcome,
    skill_manifest,
)
from .host import open_session
from .mcp_compact import (
    DISCOVERY_MAX_BYTES,
    SHORT_TOOL_NAMES,
    compact_catalog,
    compact_instructions,
    discover_operations,
    named_catalog,
    project_query_result,
    resolve_operation,
    tool_name_text,
)
from .mcp_handoff import (
    HANDOFF_ACTIONS,
    HANDOFF_INSTRUCTIONS,
    enrich_handoff_read,
    enrich_handoff_write,
    handoff_catalog,
    handoff_key,
    handoff_request,
    normalize_handoff_scope,
)
from .module_context import MODULE_CONTEXT_SCHEMA, ModuleContext
from .project_experience import (
    EXPERIENCE_SCHEMA,
    LEARNING_SCHEMA,
    PROJECT_EXPERIENCE_TOOL,
    PROJECT_LEARNING_TOOL,
)
from .telemetry import CallTelemetry

#: Environment rollback switch: ``PK_AGGREGATE_TOOLS=0`` disables aggregate tools.
ENV_AGGREGATE_TOOLS = "PK_AGGREGATE_TOOLS"
_DISABLED_FLAGS = frozenset({"0", "false", "no", "off"})

_ID_PATTERN = "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$"

_OBJECT_REF_SCHEMA = {
    "type": "object",
    "properties": {
        "project_id": {"type": "string", "pattern": _ID_PATTERN},
        "object_type": {"type": "string", "minLength": 1},
        "object_id": {"type": "string", "minLength": 1},
        "revision_id": {"type": "string", "minLength": 1},
    },
    "required": ["object_type", "object_id", "revision_id"],
    "additionalProperties": False,
}

_CAPTURE_SCHEMA = {
    "type": "object",
    "properties": {
        "attempt_ref": {
            **_OBJECT_REF_SCHEMA,
            "properties": {**_OBJECT_REF_SCHEMA["properties"], "object_type": {"const": "attempt"}},
            "required": ["project_id", "object_type", "object_id", "revision_id"],
        },
        "paths": {"type": "array", "items": {"type": "string", "minLength": 1, "maxLength": 240},
                  "minItems": 1, "maxItems": 8, "uniqueItems": True},
    },
    "required": ["attempt_ref", "paths"],
    "additionalProperties": False,
}

_PREPARE_SCHEMA = {
    "type": "object",
    "properties": {
        "task_ref": {
            **_OBJECT_REF_SCHEMA,
            "properties": {**_OBJECT_REF_SCHEMA["properties"], "object_type": {"const": "task"}},
            "required": ["project_id", "object_type", "object_id", "revision_id"],
        },
    },
    "required": ["task_ref"],
    "additionalProperties": False,
}

_INTEGRATION_REF = {
    **_OBJECT_REF_SCHEMA,
    "properties": {**_OBJECT_REF_SCHEMA["properties"], "digest": {"type": "string", "pattern": "^[a-f0-9]{64}$"}},
    "required": ["project_id", "object_type", "object_id", "revision_id", "digest"],
}
_INTEGRATION_PATH = {"type": "string", "minLength": 1, "maxLength": 240}
_CHECKED_CANDIDATE_PAYLOAD = {
    "type": "object",
    "properties": {
        "workBindingRef": _INTEGRATION_REF,
        "sourceCandidateRef": _INTEGRATION_REF,
        "checkerReceiptRef": _INTEGRATION_REF,
        "artifactBindings": {"type": "array", "minItems": 1, "maxItems": 100, "items": {
            "type": "object",
            "properties": {"relativePath": _INTEGRATION_PATH, "registrationRef": _INTEGRATION_REF},
            "required": ["relativePath", "registrationRef"],
            "additionalProperties": False,
        }},
    },
    "required": ["workBindingRef", "sourceCandidateRef", "checkerReceiptRef", "artifactBindings"],
    "additionalProperties": False,
}
_INTEGRATION_SCHEMA = {
    "type": "object",
    "properties": {
        "packet_ref": _INTEGRATION_REF,
        "strategy_id": {"type": "string", "pattern": _ID_PATTERN},
        "sources": {"type": "array", "minItems": 2, "maxItems": 8, "items": {
            "type": "object",
            "properties": {
                "candidate_ref": _INTEGRATION_REF,
                "artifact_ref": {
                    "type": "object",
                    "properties": {"artifact_id": {"type": "string", "pattern": _ID_PATTERN},
                                   "sha256": {"type": "string", "pattern": "^[a-f0-9]{64}$"},
                                   "size_bytes": {"type": "string", "pattern": "^(0|[1-9][0-9]{0,18})$"},
                                   "media_type": {"type": "string", "minLength": 1, "maxLength": 256},
                                   "required": {"type": "boolean"}},
                    "required": ["artifact_id", "sha256", "size_bytes", "media_type", "required"],
                    "additionalProperties": False,
                },
                "relative_path": _INTEGRATION_PATH,
                "source_path": _INTEGRATION_PATH,
            },
            "required": ["candidate_ref", "artifact_ref", "relative_path"],
            "additionalProperties": False,
        }},
    },
    "required": ["packet_ref", "strategy_id", "sources"],
    "additionalProperties": False,
}

_DISPATCH_SNAPSHOT_SCHEMA = {
    "type": "object",
    "properties": {
        "draft_ref": {
            **_OBJECT_REF_SCHEMA,
            "properties": {**_OBJECT_REF_SCHEMA["properties"], "object_type": {"const": "execution_packet"}},
            "required": ["project_id", "object_type", "object_id", "revision_id"],
        },
    },
    "required": ["draft_ref"],
    "additionalProperties": False,
}

_DISPATCH_TOKEN_PAYLOAD = {
    "type": "object",
    "properties": {"snapshot_token": {"type": "string", "pattern": "^[a-f0-9]{32}$"}},
    "required": ["snapshot_token"],
    "additionalProperties": False,
}

_NATIVE_REVIEW_SCHEMA = {
    "oneOf": [
        _DISPATCH_TOKEN_PAYLOAD,
        {"type": "object", "properties": {"draft_ref": _OBJECT_REF_SCHEMA, "decision_ref": _OBJECT_REF_SCHEMA},
         "required": ["draft_ref", "decision_ref"], "additionalProperties": False},
    ],
}

_EXPECTED_HEAD_SCHEMA = {
    "type": "object",
    "properties": {
        "object_ref": _OBJECT_REF_SCHEMA,
        "pointer_name": {"type": "string", "enum": ["draft", "current"]},
        "expected_head_version": {"type": "string", "pattern": "^(0|[1-9][0-9]*)$"},
    },
    "required": ["object_ref", "pointer_name", "expected_head_version"],
    "additionalProperties": False,
}

_KNOWN_DIGEST_SCHEMA = {
    "type": "object",
    "properties": {
        "object_type": {"type": "string", "minLength": 1},
        "object_id": {"type": "string", "minLength": 1},
        "revision_id": {"type": "string", "minLength": 1},
        "digest": {"type": "string", "minLength": 1},
    },
    "required": ["object_type", "object_id", "revision_id", "digest"],
    "additionalProperties": False,
}

_HOST_SYNC_SCHEMA = {
    "type": "object",
    "properties": {
        "purpose": {"type": "string", "minLength": 1},
        "watermark": {
            "type": ["object", "null"],
            "properties": {
                "commit_seq": {"type": "string", "pattern": "^(0|[1-9][0-9]*)$"},
                "event_index": {"type": "integer", "minimum": 0},
            },
            "required": ["commit_seq", "event_index"],
            "additionalProperties": False,
        },
        "known_digests": {"type": "array", "items": _KNOWN_DIGEST_SCHEMA, "maxItems": 1000},
        "object_types": {
            "type": "array",
            "items": {"type": "string", "minLength": 1},
            "maxItems": 100,
        },
        "inline": {"type": "string", "enum": ["changed", "none", "mandatory"]},
        "mandatory_refs": {"type": "array", "items": _OBJECT_REF_SCHEMA},
        "max_rows": {"type": "integer", "minimum": 1, "maximum": 1000},
        "max_body_bytes": {"type": "integer", "minimum": 1, "maximum": 1048576},
    },
    "additionalProperties": False,
}

_HOST_PULL_SCHEMA = {
    "type": "object",
    "properties": {
        "purpose": {"type": "string", "minLength": 1},
        "mandatory_refs": {"type": "array", "minItems": 1, "items": _OBJECT_REF_SCHEMA},
        "task_ref": _OBJECT_REF_SCHEMA,
        "max_body_bytes": {"type": "integer", "minimum": 1, "maximum": 1048576},
    },
    "required": ["mandatory_refs"],
    "additionalProperties": False,
}

_HOST_COMMIT_BATCH_SCHEMA = {
    "type": "object",
    "properties": {
        "batch_key": {"type": "string", "pattern": _ID_PATTERN},
        "items": {
            "type": "array",
            "minItems": 1,
            "maxItems": 100,
            "items": {
                "type": "object",
                "properties": {
                    "command": {"type": "string", "minLength": 1},
                    "payload": {"type": "object"},
                    "expected_heads": {
                        "type": "array",
                        "items": _EXPECTED_HEAD_SCHEMA,
                        "maxItems": 100,
                    },
                },
                "required": ["command", "payload"],
                "additionalProperties": False,
            },
        },
        "flush": {"type": "boolean"},
    },
    "required": ["batch_key", "items"],
    "additionalProperties": False,
}

_AGGREGATE_DESCRIPTIONS = {
    "sync": (
        "Start a bounded MCP read epoch with a fresh as-of snapshot, index and delta "
        "since the watermark in one RPC. MCP has no trusted model-step hook: this "
        "explicit sync request starts the read epoch, not a provider model step. "
        "Unresolved writes/failed flushes block the new epoch. Pass known_digests to "
        "avoid unchanged bodies; use kernel_host_pull for needed exact refs."
    ),
    "pull": (
        "PULL bodies for exact refs only (ref + digest), at most three times in the "
        "current MCP read epoch. A definite direct command receipt refreshes read "
        "visibility without resetting this budget or settling unknown effects. "
        "Discovery is kernel_host_sync, not pull; unchanged bodies come back as "
        "unchanged=true with zero bytes. Never re-query an object whose digest is known."
    ),
    "commit_batch": (
        "Commit formal design/dispatch edits as one atomic batch: one receipt, one commit, "
        "per-item expected_heads for CAS, at most one batch in the current MCP read epoch. "
        "Only batchable commands are accepted ("
        + ", ".join(sorted(BATCH_REUSABLE_COMMANDS))
        + "); use kernel_command directly for knowledge.record/revise and other commands. "
        "Use a stable batch_key; on timeout read the original receipt instead of resubmitting."
    ),
}

_LEGACY_QUERY_NOTE = (
    " Default path is the aggregate kernel_host_sync; use a single-object query only to "
    "PULL one body. Do not query per form; at most one aggregate sync and one aggregate "
    "commit in the current MCP read epoch."
)
_LEGACY_COMMAND_NOTE = (
    " Default path is the aggregate kernel_host_commit_batch: commit all edits of one "
    "step as one batch. Use a single-object command only outside a batch; do not update "
    "per form; at most one aggregate commit in the current MCP read epoch."
)


def _aggregate_flag_from_env() -> bool:
    value = os.environ.get(ENV_AGGREGATE_TOOLS)
    if value is None or str(value).strip() == "":
        return True
    return str(value).strip().lower() not in _DISABLED_FLAGS


def _aggregate_enabled(aggregate_tools=True) -> bool:
    return bool(aggregate_tools) and _aggregate_flag_from_env()


def _pop_host_options(config):
    """Pop aggregate-only host options before strict ``open_session`` validation."""
    config = dict(config)
    aggregate_tools = config.pop("aggregate_tools", None)
    call_budget = config.pop("call_budget", None)
    if aggregate_tools is None:
        aggregate_tools = _aggregate_flag_from_env()
    if not isinstance(aggregate_tools, bool):
        raise ValueError("aggregate_tools must be a boolean")
    if call_budget is not None:
        HostCallBudget(call_budget)  # fail closed on invalid budgets before opening
    return config, aggregate_tools, call_budget


_CONTRACT_SCHEMA_DIRS = ("v1", "v1_1", "negotiation_v1", "v2")
_DESIGN_REF_PREFIX = "https://project-kernel.invalid/design/"


def _local_schema(schema, document, owner_dir="v1"):
    """Bundle only referenced contract definitions; never retrieve remote refs.

    A ref carries its versioned directory in the URL
    (``https://project-kernel.invalid/design/<dir>/<file>#/...``); a relative
    ref resolves against the owner document's directory. 20261101-kernel-
    interface-packaging: the skill manifest now maps v1.1 payloads whose
    schemas reference ``v1_1`` documents, so a fixed ``v1`` root could no
    longer resolve every tool schema.
    """
    root = contracts_root()
    definitions = {}

    def visit(value, owner_file, owner_base):
        if isinstance(value, list):
            return [visit(item, owner_file, owner_base) for item in value]
        if not isinstance(value, dict):
            return value
        result = {}
        for key, item in value.items():
            if key in {"$id", "$schema"}:
                continue
            if key != "$ref":
                result[key] = visit(item, owner_file, owner_base)
                continue
            url, _, fragment = item.partition("#")
            if url:
                if not url.startswith(_DESIGN_REF_PREFIX):
                    raise ValueError("schema ref is not a local frozen contract")
                rest = url[len(_DESIGN_REF_PREFIX):]
                base_dir, _, basename = rest.partition("/")
                if not basename:
                    raise ValueError("schema ref is not a local frozen contract")
            else:
                basename = owner_file
                base_dir = owner_base
            if base_dir not in _CONTRACT_SCHEMA_DIRS:
                raise ValueError("schema ref is not a local frozen contract")
            path = root / base_dir / basename
            if path.parent != root / base_dir or not path.is_file():
                raise ValueError("schema ref is not a local frozen contract")
            name = base_dir + "-" + basename + fragment.replace("/", "-")
            if name not in definitions:
                definitions[name] = {}
                target = json.loads(path.read_text(encoding="utf-8"))
                if fragment:
                    for part in fragment.lstrip("/").split("/"):
                        target = target[unquote(part).replace("~1", "/").replace("~0", "~")]
                definitions[name] = visit(target, basename, base_dir)
            result[key] = "#/$defs/" + name.replace("~", "~0").replace("/", "~1")
        return result

    result = visit(schema, document, owner_dir)
    if definitions:
        result["$defs"] = definitions
    return result


def _self_contained_schema(schema):
    """Copy one aggregate schema; it must be self-contained (no external $ref)."""
    candidate = deepcopy(schema)
    Draft202012Validator.check_schema(candidate)
    return candidate


#: Role-scoped tool surfaces. The host picks a workflow role; the MCP adapter
#: exposes only the skills that role needs instead of the full 75-tool catalog.
#: The role is a *view filter only*: capabilities and the frozen catalog still
#: gate every call, and aggregate host tools stay available (sync/pull/commit).
ROLE_SKILLS: dict[str, frozenset[str] | None] = {
    "ordinary": frozenset({"state.read", "knowledge.curate"}),
    "design": frozenset({"state.read", "context.read", "trace.read", "design.dispatch", "knowledge.curate"}),
    "execution": frozenset({"state.read", "context.read", "events.read", "trace.read", "execute.verify", "knowledge.curate"}),
    "closeout": frozenset(
        {
            "state.read",
            "context.read",
            "events.read",
            "trace.read",
            "delivery.review",
            "records.reconcile",
            "execute.verify",
            "knowledge.curate",
        }
    ),
    "full": None,  # sentinel resolved by the caller (no filter)
}


def _role_filtered_catalog(catalog: dict[str, dict], role: str | None) -> dict[str, dict]:
    if role in (None, "full"):
        return catalog
    allowed = ROLE_SKILLS[role]
    assert allowed is not None
    include_commit_batch = role != "ordinary"
    return {
        name: descriptor
        for name, descriptor in catalog.items()
        if descriptor.get("skill") in allowed
        or (descriptor.get("aggregate") and (include_commit_batch or descriptor.get("action") != "commit_batch"))
        or descriptor.get("action") == "command.receipt"
    }


def _aggregate_tool_catalog(granted_capabilities, allow_commands):
    granted = frozenset(granted_capabilities)
    tools = {}
    if "project.read" in granted:
        tools["kernel_host_sync"] = {
            "name": "kernel_host_sync",
            "kind": "query",
            "aggregate": True,
            "action": "sync",
            "inputSchema": _self_contained_schema(_HOST_SYNC_SCHEMA),
            "description": _AGGREGATE_DESCRIPTIONS["sync"],
        }
        tools["kernel_host_pull"] = {
            "name": "kernel_host_pull",
            "kind": "query",
            "aggregate": True,
            "action": "pull",
            "inputSchema": _self_contained_schema(_HOST_PULL_SCHEMA),
            "description": _AGGREGATE_DESCRIPTIONS["pull"],
        }
    if allow_commands and "design.write" in granted:
        tools["kernel_host_commit_batch"] = {
            "name": "kernel_host_commit_batch",
            "kind": "command",
            "aggregate": True,
            "action": "commit_batch",
            "inputSchema": _self_contained_schema(_HOST_COMMIT_BATCH_SCHEMA),
            "description": _AGGREGATE_DESCRIPTIONS["commit_batch"],
        }
    return tools


def _refine_mcp_payload_schema(action: str, payload_schema: Mapping[str, Any]) -> dict[str, Any]:
    """Refine shared v1.1 grouped enum schemas at the MCP layer without touching contracts."""
    refined = deepcopy(dict(payload_schema))
    props = refined.get("properties")
    if action == "knowledge.record" and isinstance(props, dict):
        props.pop("knowledge_ref", None)
        props.pop("expected_head_version", None)
        refined["required"] = ["revision"]
    elif action == "knowledge.revise" and isinstance(props, dict):
        props.pop("knowledge_id", None)
        refined["required"] = ["knowledge_ref", "revision"]
    elif action in {"module.register", "module.revise"} and isinstance(props, dict):
        required = [
            "module_id",
            "scope_root",
            "baseline_ref",
            "requirement_refs",
            "acceptance_refs",
            "source_entries",
            "declared_depends_on",
            "reason",
        ]
        if action == "module.register":
            props.pop("expected_head_version", None)
        else:
            required.append("expected_head_version")
        refined["required"] = required
        refined["additionalProperties"] = False
        props["scope_root"] = {
            "type": "object",
            "properties": {
                "paths": {"type": "array", "minItems": 1, "items": {"type": "string", "minLength": 1}},
                "object_types": {"type": "array", "items": {"type": "string", "minLength": 1}},
            },
            "required": ["paths", "object_types"],
            "additionalProperties": False,
        }
        props["source_entries"] = {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "path": {"type": "string", "minLength": 1},
                    "symbols": {"type": "array", "items": {"type": "string", "minLength": 1}},
                },
                "required": ["path", "symbols"],
                "additionalProperties": False,
            },
        }
    return refined


def _schema_error_detail(validator: Draft202012Validator, instance: Any, *, max_items: int = 3, max_chars: int = 500) -> str:
    """Format safe, structural JSON Schema hints without echoing raw caller values."""
    errors = sorted(
        validator.iter_errors(instance),
        key=lambda err: (len(err.absolute_path), ".".join(str(p) for p in err.absolute_path), str(err.validator)),
    )
    hints: list[str] = []
    seen: set[str] = set()
    for err in errors:
        path = ".".join(str(p) for p in err.absolute_path) or "(root)"
        hint = ""
        kind = err.validator
        if kind == "required" and isinstance(err.instance, Mapping):
            missing = [k for k in err.validator_value if k not in err.instance]
            if missing:
                hint = f"missing required field(s) at {path}: {', '.join(missing[:8])}"
        elif kind == "additionalProperties" and isinstance(err.instance, Mapping) and isinstance(err.schema, Mapping):
            allowed = sorted(err.schema.get("properties", {}).keys())
            extra = sorted(k for k in err.instance if k not in err.schema.get("properties", {}))
            if extra:
                allowed_txt = ", ".join(allowed[:12]) if allowed else "none (empty object {})"
                hint = f"unexpected field(s) at {path}: {', '.join(extra[:8])}; allowed: {allowed_txt}"
        elif kind == "type":
            hint = f"invalid type at {path} (expected {err.validator_value})"
        elif kind == "enum" and isinstance(err.validator_value, list):
            allowed = [json.dumps(v, ensure_ascii=False) for v in err.validator_value[:10]]
            hint = f"invalid value at {path} (allowed: {', '.join(allowed)})"
        elif kind == "pattern":
            hint = f"invalid format at {path} (pattern {err.validator_value})"
        elif kind in {"minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum"}:
            hint = f"constraint {kind}={err.validator_value} violated at {path}"
        elif kind == "dependentRequired" and isinstance(err.validator_value, Mapping) and isinstance(err.instance, Mapping):
            deps = [
                f"{trigger} requires {', '.join(req)}"
                for trigger, req in err.validator_value.items()
                if trigger in err.instance and any(r not in err.instance for r in req)
            ]
            if deps:
                hint = f"dependent field rule at {path}: {'; '.join(deps[:4])}"
        else:
            hint = f"schema constraint '{kind}' failed at {path}"
        if hint and hint not in seen:
            seen.add(hint)
            hints.append(hint)
            if len(hints) >= max_items:
                break
    text = "; ".join(hints)
    if len(text) > max_chars:
        text = text[: max_chars - 3].rstrip() + "..."
    return text


def _json_utf8_len(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _project_capabilities_describe(
    result: Any,
    operations: Mapping[str, Any],
    *,
    role: str | None,
    compact: bool,
    discover_name: str = "discover",
) -> Any:
    """Project capabilities.describe to the active role view and MCP result bound."""
    if (
        not isinstance(result, Mapping)
        or not isinstance(result.get("data"), Mapping)
        or not isinstance(result["data"].get("capabilities"), list)
    ):
        return result
    data = deepcopy(dict(result["data"]))
    out = {**result, "data": data}
    original = data["capabilities"]
    exposed = {
        item["action"]
        for item in operations.values()
        if isinstance(item, Mapping) and not item.get("aggregate") and isinstance(item.get("action"), str)
    }
    if role not in (None, "full"):
        filtered = [
            entry for entry in original
            if isinstance(entry, Mapping) and entry.get("name") in exposed
        ]
        data["capabilities"] = filtered
        data["role"] = role
        data["role_filtered"] = True
        data["omitted_by_role_count"] = len(original) - len(filtered)
    if not compact or _json_utf8_len(out) <= DISCOVERY_MAX_BYTES:
        return out
    entries = list(data["capabilities"])
    exposed_only = [
        entry for entry in entries
        if isinstance(entry, Mapping) and entry.get("name") in exposed
    ]
    if len(exposed_only) < len(entries):
        data["omitted_unexposed_count"] = len(entries) - len(exposed_only)
        entries = exposed_only
        data["capabilities"] = entries
    if _json_utf8_len(out) <= DISCOVERY_MAX_BYTES:
        return out
    compacted = []
    for entry in entries:
        if not isinstance(entry, Mapping):
            continue
        item = {
            "name": entry.get("name"),
            "kind": entry.get("kind"),
            "state": entry.get("state"),
        }
        if entry.get("state") != "available" and entry.get("reason_code"):
            item["reason_code"] = entry.get("reason_code")
        compacted.append(item)
    data["compact_entries"] = True
    data["capabilities"] = compacted
    if _json_utf8_len(out) <= DISCOVERY_MAX_BYTES:
        return out
    kept = list(compacted)
    omitted = 0
    data["truncated"] = True
    data["note"] = (
        f"Bounded for MCP result limit; use {discover_name}(search=...) or query result_paths for details."
    )
    while kept and _json_utf8_len(out) > DISCOVERY_MAX_BYTES:
        kept.pop()
        omitted += 1
        data["capabilities"] = kept
        data["omitted_count"] = omitted
    return out


def _schema_cases(payloads: Mapping[str, Any], label: str) -> dict[str, Any]:
    """Map each command/query name to its payload schema.

    v1.1 writes some incremental commands as a grouped ``enum`` branch
    (``knowledge.record``/``revise`` share one payload shape). Reading only
    ``const`` branches silently dropped those names from the MCP tool catalog.
    """
    cases: dict[str, Any] = {}
    for case in payloads.get("oneOf", ()):
        properties = case.get("properties", {})
        if not isinstance(properties, Mapping):
            continue
        name_property = properties.get(label)
        payload_schema = properties.get("payload")
        if not isinstance(name_property, Mapping) or not isinstance(payload_schema, Mapping):
            continue
        names: list[str] = []
        if isinstance(name_property.get("const"), str):
            names = [name_property["const"]]
        elif isinstance(name_property.get("enum"), list):
            names = [name for name in name_property["enum"] if isinstance(name, str)]
        for name in names:
            cases.setdefault(name, payload_schema)
    return cases


def tool_catalog(
    client,
    granted_capabilities,
    *,
    allow_commands=False,
    aggregate_tools=True,
    initialized=None,
    only_actions=None,
):
    if initialized is None:
        initialized = client.initialize()
    matrix = skill_manifest()
    from ...bootstrap import COMMAND_CAPABILITIES

    enabled = _aggregate_enabled(aggregate_tools)
    by_name = {}
    for field, document, label in (
        ("queries", "query-payloads.schema.json", "query"),
        ("commands", "command-payloads.schema.json", "command"),
    ):
        if field == "commands" and not allow_commands:
            continue
        payloads = json.loads((contracts_root() / "v1" / document).read_text(encoding="utf-8"))
        cases = _schema_cases(payloads, label)
        v1_1_cases: dict[str, Any] = {}
        if initialized.get("protocol_version") == "1.1.0":
            # Both surfaces have 1.1 additions: commands (module.adopt, …) and
            # queries (evidence.read, module.describe, …). Loading them for
            # commands only made every 1.1 query invisible to MCP tool catalogs.
            incremental = json.loads(
                (contracts_root() / "v1_1" / document).read_text(encoding="utf-8")
            )
            v1_1_cases = _schema_cases(incremental, label)
        for skill, descriptor in matrix["skills"].items():
            for action in descriptor.get(field, ()):
                if only_actions is not None and action not in only_actions:
                    continue
                capability = "project.read" if field == "queries" else COMMAND_CAPABILITIES[action]
                protocol = "1.0.0"
                if action not in cases:
                    if action not in v1_1_cases:
                        continue
                    protocol = "1.1.0"
                if (
                    action not in initialized["supported_" + field]
                    or capability not in granted_capabilities
                ):
                    continue
                name = "kernel_" + label + "_" + action.replace(".", "_")
                raw_payload_schema = cases.get(action) or v1_1_cases[action]
                properties = {"payload": _refine_mcp_payload_schema(action, raw_payload_schema)}
                required = ["payload"]
                if field == "commands":
                    properties["idempotency_key"] = {
                        "type": "string",
                        "pattern": "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
                    }
                    properties["expected_heads"] = {
                        "type": "array",
                        "items": {
                            "$ref": "https://project-kernel.invalid/design/v1/common.schema.json#/$defs/expected_head"
                        },
                    }
                    required.append("idempotency_key")
                else:
                    properties["as_of_seq"] = {"type": "string", "pattern": "^(0|[1-9][0-9]*)$"}
                    if action in {"project.timeline", "approvals.queue"}:
                        properties["page_token"] = {"type": "string", "minLength": 1}
                schema = _local_schema(
                    {
                        "type": "object",
                        "properties": properties,
                        "required": required,
                        "additionalProperties": False,
                    },
                    document,
                    owner_dir="v1_1" if protocol == "1.1.0" else "v1",
                )
                Draft202012Validator.check_schema(schema)
                by_name.setdefault(
                    name,
                    {
                        "name": name,
                        "action": action,
                        "skill": skill,
                        "kind": label,
                        "protocol": protocol,
                        "inputSchema": schema,
                        "description": descriptor["trigger"]
                        + (
                            ". Use a stable key; on timeout read the original receipt."
                            if label == "command"
                            else ". Read a project-ledger envelope."
                        ),
                    },
                )
    if enabled:
        for descriptor in by_name.values():
            note = (
                _LEGACY_COMMAND_NOTE if descriptor["kind"] == "command" else _LEGACY_QUERY_NOTE
            )
            descriptor["description"] = descriptor["description"] + note
        by_name.update(_aggregate_tool_catalog(granted_capabilities, allow_commands))
    return by_name


def _aggregate_dispatch(aggregator, action, arguments, *, new_read_epoch=False):
    args = dict(arguments or {})
    if action == "sync":
        # An ordinary MCP session has no provider model-step hook. This explicit
        # read request is the host boundary; never reset on arbitrary tool calls.
        return aggregator.sync(args, new_epoch=new_read_epoch)
    if action == "pull":
        return aggregator.pull(args)
    if action == "commit_batch":
        return aggregator.commit_batch(args)
    raise HeadlessError(
        {"code": "UNSUPPORTED_COMMAND", "message": f"unknown aggregate action {action!r}"}
    )


def _tool_failed(result):
    """An aggregate result is an error when ``ok`` is false or an error is present."""
    if not isinstance(result, dict):
        return True
    if result.get("ok") is False or isinstance(result.get("error"), dict):
        return True
    receipt = result.get("receipt")
    return isinstance(receipt, dict) and receipt.get("status") == "rejected"


def _worker_timeout_result(descriptor, arguments):
    if descriptor is not None and descriptor["kind"] == "command":
        if descriptor.get("handoff"):
            return {"status": "unknown", "command": "knowledge.revise" if "ref" in arguments else "knowledge.record",
                    "idempotency_key": handoff_key(arguments),
                    "recovery": "inspect the original command receipt; do not repeat the write"}
        if descriptor.get("project_learning"):
            return {"status": "unknown", "command": PROJECT_LEARNING_TOOL,
                    "recovery": "inspect the original Workbench learning records before repeating a write"}
        if descriptor.get("capture"):
            return {"status": "unknown", "command": "attempt.capture_artifacts",
                    "recovery": "inspect original host staging/evidence records; do not replay capture"}
        if descriptor.get("task_preparation"):
            return {"status": "unknown", "command": "host.prepare_task_resources",
                    "recovery": "inspect the original technical resource journal; do not repeat preparation"}
        if descriptor.get("aggregate") and descriptor.get("action") == "commit_batch":
            return {
                "status": "unknown",
                "command": "records.commit_batch",
                "idempotency_key": arguments.get("batch_key"),
                "recovery": "reconcile the original batch by batch_key; do not resubmit it",
            }
        return {
            "status": "unknown",
            "command": descriptor["action"],
            "idempotency_key": arguments.get("idempotency_key"),
            "recovery": "query the original command receipt; do not repeat the write",
        }
    return {
        "error": {
            "code": "TEMPORARY_UNAVAILABLE",
            "message": "kernel worker did not respond before its call deadline",
        }
    }


class _KernelWorkerTimeout(TimeoutError):
    pass


class _KernelWorkerUnavailable(RuntimeError):
    pass


class _KernelWorker:
    """Own one MachineSession and its SQLite connection on a serial worker."""

    def __init__(
        self,
        config,
        *,
        session_factory=open_session,
        call_timeout=30,
        shutdown_timeout=5,
        wait_for_ready=True,
    ):
        if (
            isinstance(call_timeout, bool)
            or not isinstance(call_timeout, (int, float))
            or not math.isfinite(call_timeout)
            or call_timeout <= 0
            or isinstance(shutdown_timeout, bool)
            or not isinstance(shutdown_timeout, (int, float))
            or not math.isfinite(shutdown_timeout)
            or shutdown_timeout <= 0
        ):
            raise ValueError("worker timeouts must be positive and finite")
        if not isinstance(wait_for_ready, bool):
            raise ValueError("wait_for_ready must be a boolean")
        self._config = config
        self._session_factory = session_factory
        self._call_timeout = float(call_timeout)
        self._shutdown_timeout = float(shutdown_timeout)
        self._queue = queue.Queue()
        self._ready = concurrent.futures.Future()
        self._state_lock = threading.Lock()
        self._stopping = False
        self._session = None
        self._thread = threading.Thread(
            target=self._run, name="kernel-mcp-session-owner", daemon=True
        )
        self._thread.start()
        self.client = _WorkerClient(self)
        if wait_for_ready:
            self._wait_ready_sync()

    def _request_stop(self):
        with self._state_lock:
            if not self._stopping:
                self._stopping = True
                self._queue.put(None)

    def _wait_ready_sync(self):
        try:
            self._ready.result(timeout=self._shutdown_timeout)
        except concurrent.futures.TimeoutError as exc:
            if self._ready.done():
                self._ready.result()
                return
            self._request_stop()
            raise TimeoutError("Kernel MCP session initialization deadline exceeded") from exc

    async def wait_ready(self):
        try:
            await asyncio.wait_for(
                asyncio.shield(asyncio.wrap_future(self._ready)),
                timeout=self._shutdown_timeout,
            )
        except asyncio.TimeoutError as exc:
            if self._ready.done():
                self._ready.result()
                return
            self._request_stop()
            raise TimeoutError("Kernel MCP session initialization deadline exceeded") from exc

    def _run(self):
        try:
            self._session = self._session_factory(self._config)
        except BaseException as exc:
            with self._state_lock:
                self._stopping = True
                if not self._ready.done():
                    self._ready.set_exception(exc)
            return
        with self._state_lock:
            stopping = self._stopping
            if not stopping:
                self._ready.set_result(None)
        if stopping:
            try:
                self._session.close()
            except Exception:
                pass
            finally:
                return
        while True:
            item = self._queue.get()
            if item is None:
                try:
                    self._session.close()
                except Exception:
                    pass
                return
            callback, future = item
            if future.cancelled():
                continue
            try:
                result = callback(self._session.client)
            except BaseException as exc:
                if not future.done():
                    future.set_exception(exc)
            else:
                if not future.done():
                    future.set_result(result)

    def submit(self, callback):
        if threading.current_thread() is self._thread:
            future = concurrent.futures.Future()
            try:
                future.set_result(callback(self._session.client))
            except BaseException as exc:
                future.set_exception(exc)
            return future
        future = concurrent.futures.Future()
        with self._state_lock:
            if self._stopping:
                future.set_exception(_KernelWorkerUnavailable("Kernel MCP worker is stopping"))
                return future
            self._queue.put((callback, future))
        return future

    def call(self, callback):
        future = self.submit(callback)
        try:
            return future.result(timeout=self._call_timeout)
        except concurrent.futures.TimeoutError as exc:
            if future.done():
                return future.result()
            self._poison(future)
            raise _KernelWorkerTimeout("Kernel MCP call deadline exceeded") from exc

    async def invoke(self, callback):
        future = self.submit(callback)
        try:
            return await asyncio.wait_for(
                asyncio.shield(asyncio.wrap_future(future)), timeout=self._call_timeout
            )
        except asyncio.TimeoutError as exc:
            if future.done():
                return future.result()
            self._poison(future)
            raise _KernelWorkerTimeout("Kernel MCP call deadline exceeded") from exc

    def _poison(self, active_future):
        active_future.cancel()
        with self._state_lock:
            if self._stopping:
                return
            self._stopping = True
            while True:
                try:
                    item = self._queue.get_nowait()
                except queue.Empty:
                    break
                if item is None:
                    continue
                _, queued_future = item
                if not queued_future.done():
                    queued_future.set_exception(
                        _KernelWorkerUnavailable("Kernel MCP session stopped after call timeout")
                    )
            self._queue.put(None)

    async def close_session(self):
        future = self.submit(lambda _client: self._session.close())
        try:
            return await asyncio.wait_for(
                asyncio.shield(asyncio.wrap_future(future)),
                timeout=self._shutdown_timeout,
            )
        except asyncio.TimeoutError:
            return {
                "status": "unknown",
                "source_flush": "unknown",
                "errors": [{"phase": "session_close", "type": "TimeoutError"}],
            }
        except _KernelWorkerUnavailable:
            return {
                "status": "unknown",
                "source_flush": "unknown",
                "errors": [{"phase": "session_close", "type": "WorkerUnavailable"}],
            }

    def stop(self):
        self._request_stop()
        self._thread.join(timeout=self._shutdown_timeout)
        return not self._thread.is_alive()

    async def stop_async(self):
        self._request_stop()
        await asyncio.to_thread(self._thread.join, self._shutdown_timeout)
        return not self._thread.is_alive()


class _WorkerClient:
    """Synchronous client facade for setup code; safe on the owner thread."""

    def __init__(self, worker):
        object.__setattr__(self, "_worker", worker)

    def __getattr__(self, name):
        value = self._worker.call(lambda client: getattr(client, name))
        if callable(value):
            return lambda *args, **kwargs: self._worker.call(
                lambda client: getattr(client, name)(*args, **kwargs)
            )
        return value

    def __setattr__(self, name, value):
        self._worker.call(lambda client: setattr(client, name, value))


def _native_execution_tools():
    identifier = {"type": "string", "minLength": 1, "maxLength": 128}
    return {
        f"kernel_native_{action}": {
            "kind": "command", "action": action, "native": True,
            "inputSchema": {"type": "object", "properties": properties,
                            "required": required, "additionalProperties": False},
        }
        for action, properties, required in (
            ("claim", {"batch_id": identifier, "branch_id": identifier, "offer_token": identifier},
             ["batch_id", "branch_id", "offer_token"]),
            ("report", {"activation_id": identifier, "child_id": identifier,
                        "message_id": {"type": "string", "minLength": 1, "maxLength": 256},
                        "status": {"enum": ["running", "completed", "failed", "cancelled", "unknown"]}},
             ["activation_id", "status"]),
        )
    }


def create_server(
    client,
    *,
    granted_capabilities,
    allow_commands=False,
    aggregate_tools=True,
    call_budget=None,
    telemetry=None,
    aggregator=None,
    asset_root=None,
    asset_manifest=None,
    role=None,
    instructions=None,
    tool_profile=None,
    worker=None,
    initialized=None,
    deployment_discovery=False,
    artifact_capture=False,
    task_preparation=False,
    native_execution=False,
    native_integration=False,
    checked_candidate_preparation=False,
    tool_names=None,
    module_context=None,
    module_context_scope=None,
    native_project_experience=False,
    registered_ordinary=False,
    workspace_root=None,
    handoff_scope=None,
    handoff_mirror=False,
):
    try:
        import mcp_types as types
        from mcp.server import Server
    except ImportError as exc:
        raise RuntimeError("MCP transport requires project-kernel[mcp] (SDK 2.3.x)") from exc

    resolved_workspace_root = Path(workspace_root) if workspace_root is not None else None
    resolved_handoff_scope = normalize_handoff_scope(handoff_scope)
    resolved_handoff_mirror = bool(handoff_mirror)

    if tool_names not in {None, "legacy", "short"}:
        raise ValueError("tool_names must be 'legacy' or 'short'")
    light = role == "ordinary" and tool_profile is None
    implicit_compact = not light and tool_profile is None and tool_names != "legacy"
    if implicit_compact:
        tool_profile = "compact"
    if tool_names is None:
        tool_names = "short" if implicit_compact else "legacy"
    module_exposure = (ModuleContext(module_context, project_scope=module_context_scope)
                       if module_context is not None else None)
    if module_exposure is not None and "project.read" not in granted_capabilities:
        raise ValueError("module context requires project.read")
    if (module_exposure is not None and module_exposure.retention is not None
            and module_exposure.retention.scope["project_id"] != client.project_id):
        raise ValueError("module retention scope does not match the active project")

    enabled = _aggregate_enabled(aggregate_tools)
    catalog = _role_filtered_catalog(
        tool_catalog(
            client,
            frozenset(granted_capabilities),
            allow_commands=allow_commands,
            aggregate_tools=False if light else aggregate_tools,
            initialized=initialized,
            only_actions=HANDOFF_ACTIONS if light else None,
        ),
        role,
    )
    confirmation = (native_execution and allow_commands and tool_profile not in {"none", "queries"}
                    and {"project.read", "dispatch.confirm"} <= set(granted_capabilities)
                    and "kernel_command_dispatch_confirm" in catalog)
    design_review = (native_execution and allow_commands and tool_profile not in {"none", "queries"}
                     and "project.read" in granted_capabilities and "kernel_command_design_confirm" in catalog)
    if confirmation:
        confirm = catalog["kernel_command_dispatch_confirm"]
        schema = confirm["inputSchema"]
        confirm["inputSchema"] = {
            **schema,
            "properties": {"payload": deepcopy(_DISPATCH_TOKEN_PAYLOAD),
                           "idempotency_key": schema["properties"]["idempotency_key"]},
        }
        confirm["description"] = (
            "Confirm the exact reviewed draft using its dispatch_confirmation.confirmation_payload. "
            "Copy the object from dispatch.draft or kernel_dispatch_snapshot after explicit confirmation. "
            "Use the original receipt to recover an unknown write."
        )
    operations = catalog
    exposed_non_aggregate = {
        item.get("action")
        for item in operations.values()
        if not item.get("aggregate") and isinstance(item.get("action"), str)
    }
    if "kernel_host_commit_batch" in operations and "knowledge.record" not in exposed_non_aggregate:
        commit_desc = deepcopy(operations["kernel_host_commit_batch"])
        commit_desc["description"] = commit_desc["description"].replace(
            "for knowledge.record/revise and other commands.",
            "for other exposed commands.",
        )
        operations["kernel_host_commit_batch"] = commit_desc
    legacy_operations = {}
    if implicit_compact:
        # The former default offered individual tools. Keep their existing names and
        # schemas callable on the same filtered operations, outside the advertised list.
        _, old_short_names = named_catalog(operations, "short")
        for name, descriptor in operations.items():
            if not descriptor.get("aggregate"):
                legacy_operations[name] = descriptor
                legacy_operations[old_short_names[name]] = descriptor
    host_instructions = instructions
    adapter_prefix = ""
    adapter_suffix = ""
    if light:
        catalog = handoff_catalog(operations)
        legacy_operations = {"kernel_" + name: item for name, item in catalog.items()}
        if "handoff_write" in catalog:
            adapter_prefix = HANDOFF_INSTRUCTIONS
        elif catalog:
            adapter_prefix = "Read prior project knowledge with handoff_read; omit query for current handoffs."
    elif tool_profile == "compact":
        expected_heads_schema = _local_schema(
            {"type": "array", "items": {
                "$ref": "https://project-kernel.invalid/design/v1/common.schema.json#/$defs/expected_head"
            }}, "common.schema.json",
        )
        catalog = compact_catalog(operations, expected_heads_schema)
        adapter_prefix = compact_instructions(operations)
    elif tool_profile == "none":
        # Context-only profile: the host injects role instructions/facts and
        # deliberately pays no per-step tool-schema tokens.
        catalog = {}
    elif tool_profile == "queries":
        catalog = {
            name: descriptor
            for name, descriptor in catalog.items()
            if descriptor.get("kind") == "query"
        }
    elif tool_profile not in (None, "full"):
        raise ValueError("tool_profile must be one of None, 'full', 'queries', 'none', 'compact'")
    if (artifact_capture and allow_commands and tool_profile not in {"none", "queries"}
            and role in {None, "full", "execution", "closeout"}
            and {"project.read", "attempt.execute"} <= set(granted_capabilities)):
        catalog["kernel_capture_artifacts"] = {
            "name": "kernel_capture_artifacts", "kind": "command", "capture": True,
            "action": "attempt.capture_artifacts", "inputSchema": deepcopy(_CAPTURE_SCHEMA),
            "description": "Capture real files from an exact current completed test attempt into "
                           "trusted ready artifacts. Supply only attempt_ref and canonical relative "
                           "paths. No candidate, verification, approval or delivery is created. "
                           "If the result is unknown, inspect original records; do not replay.",
        }
    if (task_preparation and allow_commands and tool_profile not in {"none", "queries"}
            and role in {None, "full", "design"}
            and {"project.read", "design.write", "rules.publish"} <= set(granted_capabilities)):
        catalog["kernel_prepare_resources"] = {
            "name": "kernel_prepare_resources", "kind": "command", "task_preparation": True,
            "action": "host.prepare_task_resources", "inputSchema": deepcopy(_PREPARE_SCHEMA),
            "description": "Prepare configured technical resources and isolated branch roots for an "
                           "exact current task ref. Use after design confirmation to stage execution. "
                           "Returns recipe, budget, rules and per-strategy root refs. This does not "
                           "approve, dispatch or implement the task. Observe an unknown outcome in "
                           "the original journal without repeating the operation.",
        }
    if confirmation:
        catalog["kernel_dispatch_snapshot"] = {
            "name": "kernel_dispatch_snapshot", "kind": "query", "dispatch_snapshot": True,
            "inputSchema": deepcopy(_DISPATCH_SNAPSHOT_SCHEMA),
            "description": "Read a current execution packet draft's confirmation snapshot, independently "
                           "of sync and pull limits. Review the exact draft and pass confirmation_payload "
                           "unchanged to dispatch.confirm after explicit confirmation.",
        }
        adapter_suffix += (
            "\nFor dispatch.confirm, use dispatch_confirmation.confirmation_payload from dispatch.draft "
            "or the top-level confirmation_payload returned by kernel_dispatch_snapshot. "
            "In DSH, the host shows the exact version for the user's choice before committing. "
            "If the draft or task changed, return to review with the new snapshot. "
            "For dispatch.draft use environment.probe's ready probe.environment_ref, "
            "which pins the settled result. The accepted receipt refers to the pending probe."
        )
    if (native_integration and allow_commands and tool_profile not in {"none", "queries"}
            and role in {None, "full", "execution", "closeout"}
            and {"project.read", "design.write", "dispatch.confirm", "attempt.execute"} <= set(granted_capabilities)):
        catalog["kernel_prepare_integration"] = {
            "name": "kernel_prepare_integration", "kind": "command", "native_integration": True,
            "action": "host.prepare_integration_inputs", "inputSchema": deepcopy(_INTEGRATION_SCHEMA),
            "description": "Prepare exact captured files from every branch of the same settled source batch "
                           "as read-only inputs for the configured integration strategy of that task. "
                           "Pin the returned input_manifest_ref in the integration form. "
                           "This does not run the strategy, check acceptance or approve delivery.",
        }
    if (checked_candidate_preparation and allow_commands and tool_profile not in {"none", "queries"}
            and role in {None, "full", "execution", "closeout"}
            and {"project.read", "attempt.execute"} <= set(granted_capabilities)):
        catalog["kernel_prepare_checked_candidate"] = {
            "name": "kernel_prepare_checked_candidate", "kind": "command", "checked_candidate": True,
            "action": "prepare-checked-candidate",
            "inputSchema": {
                "type": "object",
                "properties": {"payload": _CHECKED_CANDIDATE_PAYLOAD,
                               "idempotency_key": {"type": "string", "pattern": _ID_PATTERN}},
                "required": ["payload", "idempotency_key"],
                "additionalProperties": False,
            },
            "description": "Bind an ordinary attempt candidate to its independent check and exact registered artifacts. "
                           "Use the returned candidate manifest in execution_flow.compare.",
        }
    if native_execution and not light and "project.read" in granted_capabilities and tool_profile != "none":
        catalog["kernel_project_impact"] = {
            "name": "kernel_project_impact", "kind": "query", "project_impact": True,
            "inputSchema": {"type": "object", "properties": {
                "after": {"type": "string", "maxLength": 512},
                "as_of_seq": {"type": "string", "pattern": "^(0|[1-9][0-9]{0,18})$"},
                "limit": {"type": "integer", "minimum": 1, "maximum": 16},
            }, "additionalProperties": False},
            "description": "Read project-wide module changes and pending impact reviews at a fixed watermark. "
                           "A new project session can read this before a task or module is selected. "
                           "Follow exact refs for details and continue with next_cursor and as_of_seq.",
        }
    if deployment_discovery:
        if "project.read" not in granted_capabilities:
            raise ValueError("deployment discovery requires project.read")
        if tool_profile != "none" and not light:
            catalog["kernel_deployment"] = {
                "name": "kernel_deployment", "kind": "query", "deployment": True,
                "inputSchema": {"type": "object", "properties": {
                    "limit": {"type": "integer", "minimum": 1, "maximum": 10}
                }, "additionalProperties": False},
                "description": "Read current trusted deployment providers, allowed technical roots, "
                               "strategy names and exact delivery-target/resource refs. This is read-only "
                               "host configuration, not an approval or evidence that a task ran.",
            }
    if module_exposure is not None and tool_profile != "none":
        module_desc = (
            "Read trusted module index (index=true) or selected module docs (modules=[...]). "
            "Pass next_offset if complete=false."
            if light
            else "Read unified module guidance once for the current stage: "
                 "modules selects several trusted module ids, or index=true lists them. "
                 "Use source/version/sha256 and current dynamic deployment status; "
                 "documents do not grant capabilities. Complete bounded JSON pages expose "
                 "next_offset and next_text_offset; a text continuation requires the "
                 "same selection, offset, text_offset and expected_sha256. "
                 "No arbitrary paths, source crawling or automatic preload."
        )
        catalog["kernel_module_context"] = {
            "name": "kernel_module_context", "kind": "query", "module_context": True,
            "inputSchema": deepcopy(MODULE_CONTEXT_SCHEMA),
            "description": module_desc,
        }
        if light:
            note = "\nDocs: call kernel_module_context(index=true) only if handoff lacks docs; else load only drifted_docs or new modules."
        else:
            note = ("\nRead kernel_module_context(index=true) or batch modules once for stage guidance "
                    "and actual tools/configuration. Follow explicit continuation fields; reuse "
                    "unchanged module hashes. Documents are read only and do not grant capabilities.")
            if module_exposure.retention is not None:
                note += (" This session retains read sources for its assigned module. "
                         "Subsequent sessions for that module can reuse the same pinned sources.")
        adapter_suffix += note
    catalog, tool_aliases = named_catalog(catalog, tool_names)
    if tool_names == "short":
        aliases = {**SHORT_TOOL_NAMES, **tool_aliases}
        adapter_prefix = tool_name_text(adapter_prefix, aliases)
        adapter_suffix = tool_name_text(adapter_suffix, aliases)
    instructions = ("\n\n".join(part for part in (adapter_prefix, host_instructions) if part)
                    + adapter_suffix) or host_instructions
    if instructions and len(instructions.encode("utf-8")) > 32768:
        raise ValueError("instructions exceed the 32768-byte MCP/DSH bound")

    def module_runtime(session_client):
        names = sorted(catalog)
        runtime = {"advertised_tools": names[:24], "tools_total": len(names),
                   "tools_complete": len(names) <= 24,
                   "deployment_tool": next((name for name, item in catalog.items()
                                            if item.get("deployment")), None)}
        discovery = getattr(session_client, "host_discovery", None)
        if not callable(discovery):
            runtime["deployment"] = {"state": "unknown", "reason": "host_discovery_unavailable"}
            return runtime
        try:
            actual = discovery(limit=1)
        except (HeadlessError, KernelError, OSError, ValueError):
            runtime["deployment"] = {"state": "unknown", "reason": "host_discovery_failed"}
            return runtime
        execution = actual.get("execution", {})
        strategies = execution.get("strategies", [])
        runtime["deployment"] = {
            "state": "observed", "schema": actual.get("schema"),
            "mode": actual.get("mode"), "as_of_seq": actual.get("as_of_seq"),
            "execution": {key: execution.get(key) for key in ("configured", "entrypoint", "kind")},
            "delivery": {key: actual.get("delivery", {}).get(key) for key in ("configured", "state")},
            "environment": {"configured": actual.get("environment", {}).get("configured")},
            "resources_omitted": True,
        }
        runtime["deployment"]["execution"].update(strategies=strategies[:8],
                                                    strategies_complete=len(strategies) <= 8)
        return runtime
    telemetry = telemetry if telemetry is not None else CallTelemetry()
    if enabled and aggregator is None:
        aggregator = HostAggregator(client, telemetry, new_contracts=True, budget=call_budget)
    lock = asyncio.Lock()
    resource_lock = asyncio.Lock()
    # Read-only design-asset layer (PK-ASSET-EXP-20261026): absent unless the
    # launcher passes an asset_root; PK_ASSET_RESOURCES=0 rolls it back.
    asset_exposure = None
    if asset_root is not None and assets_enabled(normalize_asset_root(asset_root)):
        asset_exposure = AssetExposure(normalize_asset_root(asset_root), asset_manifest)
    asset_handlers: dict = {}

    if asset_exposure is not None:

        async def list_resources(context, params):
            async with resource_lock:
                items = await asset_exposure.list_resources()
                return types.ListResourcesResult(
                    resources=[
                        types.Resource(
                            uri=item["uri"],
                            name=item["name"],
                            mimeType=item["mime"],
                            size=item["size"],
                            _meta={"kernel": {"sha256": item["sha256"]}},
                        )
                        for item in items
                    ]
                )

        async def read_resource(context, params):
            async with resource_lock:
                try:
                    item = await asset_exposure.read_resource(params.uri)
                except (ValueError, OSError, UnicodeDecodeError) as exc:
                    raise ValueError(f"resource unreadable: {exc}") from exc
                return types.ReadResourceResult(
                    contents=[
                        types.TextResourceContents(
                            uri=item["uri"],
                            mimeType=item["mime"],
                            text=item["text"],
                            _meta={"kernel": {"sha256": item["sha256"], "bytes": item["bytes"]}},
                        )
                    ]
                )

        async def list_prompts(context, params):
            async with resource_lock:
                prompts = await asset_exposure.list_prompts()
                return types.ListPromptsResult(
                    prompts=[
                        types.Prompt(
                            name=prompt["name"],
                            title=prompt["title"],
                            description=prompt["description"],
                            arguments=[],
                        )
                        for prompt in prompts
                    ]
                )

        async def get_prompt(context, params):
            async with resource_lock:
                try:
                    prompt = await asset_exposure.get_prompt(params.name)
                except (ValueError, OSError, UnicodeDecodeError) as exc:
                    raise ValueError(f"prompt unavailable: {exc}") from exc
                return types.GetPromptResult(
                    description=prompt["description"],
                    messages=[
                        types.PromptMessage(
                            role="user", content=types.TextContent(text=prompt["body"])
                        )
                    ],
                )

        asset_handlers = {
            "on_list_resources": list_resources,
            "on_read_resource": read_resource,
            "on_list_prompts": list_prompts,
            "on_get_prompt": get_prompt,
        }

    async def list_tools(context, params):
        return types.ListToolsResult(
            tools=[
                types.Tool(
                    name=item["name"],
                    description=item["description"],
                    input_schema=item["inputSchema"],
                    annotations=types.ToolAnnotations(
                        read_only_hint=item["kind"] == "query",
                        destructive_hint=item["kind"] == "command",
                        idempotent_hint=item["kind"] == "query",
                        open_world_hint=True,
                    ),
                )
                for item in catalog.values()
            ]
        )

    private_tools = _native_execution_tools() if native_execution and not light else {}
    if confirmation or design_review:
        private_tools["kernel_native_review"] = {
            "kind": "query", "native_review": True, "inputSchema": _NATIVE_REVIEW_SCHEMA,
        }
    if native_project_experience and (not light or registered_ordinary) and "project.read" in granted_capabilities:
        private_tools[PROJECT_EXPERIENCE_TOOL] = {
            "kind": "query", "project_experience": True, "inputSchema": EXPERIENCE_SCHEMA,
        }
        private_tools[PROJECT_LEARNING_TOOL] = {
            "kind": "command", "project_learning": True, "inputSchema": LEARNING_SCHEMA,
        }

    def public_tool(name):
        return catalog.get(tool_aliases.get(name, name)) or legacy_operations.get(name)

    async def call_tool(context, params):
        async def invoke_tool():
            descriptor = public_tool(params.name) or private_tools.get(params.name)
            try:
                if descriptor is None:
                    raise HeadlessError(
                        {
                            "code": "UNSUPPORTED_COMMAND",
                            "message": "tool is not exposed by this machine session",
                        }
                    )
                telemetry.record_tool_call(
                    params.name,
                    layer="host" if any(descriptor.get(key) for key in ("native", "project_experience", "project_learning"))
                    else "model",
                    aggregate=bool(descriptor.get("aggregate")),
                )
                arguments = params.arguments or {}
                result_paths = arguments.get("result_paths") if descriptor.get("compact") else None
                tool_validator = Draft202012Validator(descriptor["inputSchema"])
                if not tool_validator.is_valid(arguments):
                    detail = _schema_error_detail(tool_validator, arguments)
                    msg = "arguments do not match the frozen tool schema"
                    if detail:
                        msg = f"{msg}: {detail}"
                    raise HeadlessError(
                        {
                            "code": "INVALID_INPUT",
                            "message": msg,
                        }
                    )
                if descriptor.get("module_context"):
                    if light:
                        result = await module_exposure.read(arguments, compact=True)
                    else:
                        runtime = (await worker.invoke(module_runtime) if worker is not None
                                   else module_runtime(client))
                        result = await module_exposure.read(arguments, runtime=runtime)
                    return types.CallToolResult(
                        content=[types.TextContent(type="text", text=json.dumps(
                            result, ensure_ascii=False, separators=(",", ":"),
                        ))], structured_content=result, is_error=False,
                    )
                if descriptor.get("compact"):
                    if descriptor.get("discovery"):
                        result = discover_operations(operations, arguments)
                        return types.CallToolResult(
                            content=[types.TextContent(type="text", text=json.dumps(
                                result, ensure_ascii=False, separators=(",", ":"),
                            ))], structured_content=result, is_error=False,
                        )
                    descriptor, arguments = resolve_operation(
                        operations, descriptor["kind"], arguments,
                    )
                    op_validator = Draft202012Validator(descriptor["inputSchema"])
                    if not op_validator.is_valid(arguments):
                        detail = _schema_error_detail(op_validator, arguments)
                        discover_name = "discover" if tool_names == "short" else "kernel_discover"
                        msg = (
                            f"arguments do not match the exact operation schema; use "
                            f"{discover_name} with action"
                        )
                        if detail:
                            msg = f"{msg} ({detail})"
                        raise HeadlessError({
                            "code": "INVALID_INPUT",
                            "message": msg,
                        })
                def dispatch(session_client, descriptor=descriptor, arguments=arguments):
                    handoff_kind = descriptor["kind"] if descriptor.get("handoff") else None
                    handoff_input = arguments if handoff_kind == "command" else None
                    handoff_allow_mirror_sync = (
                        resolved_handoff_mirror
                        and handoff_kind == "query"
                        and "query" not in arguments
                    )
                    light_mod_ctx = module_exposure if light else None
                    session_read_docs = (
                        dict(module_exposure.read_digests)
                        if light and module_exposure is not None and module_exposure.read_digests
                        else None
                    )
                    if descriptor.get("handoff"):
                        descriptor, arguments = handoff_request(
                            session_client,
                            arguments,
                            operations,
                            workspace_root=resolved_workspace_root,
                            handoff_scope=resolved_handoff_scope,
                            module_context=light_mod_ctx,
                            read_docs=session_read_docs,
                            handoff_mirror=resolved_handoff_mirror,
                        )
                        if descriptor is None:
                            return arguments
                    if descriptor.get("native_review"):
                        review = session_client.dispatch_confirmation
                        if "snapshot_token" in arguments:
                            if not confirmation:
                                raise HeadlessError({"code": "PERMISSION_DENIED", "message": "dispatch.confirm is required"})
                            return review.review_token(arguments["snapshot_token"])
                        if not design_review:
                            raise HeadlessError({"code": "PERMISSION_DENIED", "message": "design.write is required"})
                        return review.design_review(arguments["draft_ref"], arguments["decision_ref"])
                    if descriptor.get("project_impact"):
                        return session_client.read_project_impact(**arguments)
                    if descriptor.get("project_experience"):
                        return session_client.read_project_experience(**arguments)
                    if descriptor.get("project_learning"):
                        return session_client.project_learning(**arguments)
                    if descriptor.get("native"):
                        operation = getattr(session_client.native_execution, descriptor["action"])
                        return operation(**arguments)
                    if descriptor.get("dispatch_snapshot"):
                        return session_client.dispatch_confirmation.snapshot(arguments["draft_ref"])
                    if descriptor.get("task_preparation"):
                        result = session_client.prepare_task_resources(task_ref=arguments["task_ref"])
                        if result is None:
                            raise HeadlessError({"code": "TEMPORARY_UNAVAILABLE",
                                                 "message": "task preparation is not configured"})
                        if enabled and aggregator is not None:
                            aggregator.invalidate_read_snapshot()
                        return result
                    if descriptor.get("native_integration"):
                        result = session_client.prepare_integration_inputs(**arguments)
                        if enabled and aggregator is not None:
                            aggregator.invalidate_read_snapshot()
                        return result
                    if descriptor.get("checked_candidate"):
                        result = session_client.prepare_checked_candidate(arguments["payload"], arguments["idempotency_key"])
                        if enabled and aggregator is not None and result["receipt"]["status"] == "committed":
                            aggregator.invalidate_read_snapshot()
                        return result
                    if descriptor.get("capture"):
                        result = session_client.capture_artifacts(arguments["attempt_ref"], arguments["paths"])
                        if enabled and aggregator is not None:
                            aggregator.invalidate_read_snapshot()
                        return result
                    if descriptor.get("deployment"):
                        return session_client.host_discovery(limit=arguments.get("limit", 10))
                    if descriptor.get("aggregate"):
                        if descriptor["action"] == "commit_batch":
                            for idx, item in enumerate(arguments["items"]):
                                cmd = item["command"]
                                if cmd not in BATCH_REUSABLE_COMMANDS:
                                    cmd_tool = "command" if tool_names == "short" else "kernel_command"
                                    raise HeadlessError({
                                        "code": "INVALID_INPUT",
                                        "message": (
                                            f"commit_batch items[{idx}].command ({cmd!r}) is not supported in batch commits; "
                                            f"supported batch commands: {', '.join(sorted(BATCH_REUSABLE_COMMANDS))}. "
                                            f"Use {cmd_tool} directly for {cmd!r}."
                                        ),
                                    })
                            if (native_execution
                                    and any(item["command"] == "dispatch.confirm" for item in arguments["items"])):
                                raise HeadlessError({
                                    "code": "INVALID_INPUT",
                                    "message": "confirm the reviewed execution packet with command and its confirmation_payload",
                                })
                        return _aggregate_dispatch(
                            aggregator, descriptor["action"], arguments, new_read_epoch=True,
                        )
                    if descriptor["kind"] == "command":
                        action = descriptor["action"]
                        payload = arguments["payload"]
                        expected_heads = arguments.get("expected_heads", ())
                        if confirmation and action == "dispatch.confirm":
                            prepared = session_client.dispatch_confirmation.command_arguments(payload["snapshot_token"])
                            payload, expected_heads = prepared["payload"], prepared["expected_heads"]
                        fresh_link = (native_execution and action in {"task.create", "requirement.save"}
                                      and session_client.receipt(arguments["idempotency_key"]) is None)
                        marker = None
                        if native_execution and action == "execution_flow.dispatch.send":
                            marker = session_client.native_execution.launch_marker
                            ids = (payload["batch_id"], payload["branch_id"])
                            prior_offer = marker(*ids)
                        result = session_client.command(
                            descriptor["skill"],
                            action,
                            payload,
                            idempotency_key=arguments["idempotency_key"],
                            expected_heads=expected_heads,
                            protocol=descriptor.get("protocol", "1.0.0"),
                        )
                        receipt = result.get("receipt") if isinstance(result, dict) else None
                        if (enabled and aggregator is not None and isinstance(receipt, dict)
                                and receipt.get("status") in {"accepted", "committed"}):
                            aggregator.invalidate_read_snapshot()
                        if marker is not None and isinstance(receipt, dict) and receipt.get("status") == "accepted":
                            new_offer = marker(*ids)
                            if new_offer and new_offer != prior_offer and "recovered_by" not in result:
                                result = {**result, "native_offer": new_offer}
                        if (fresh_link and isinstance(receipt, dict) and receipt.get("status") in {"committed", "accepted"}
                                and "recovered_by" not in result):
                            marker_name = ("task_created_in_call" if action == "task.create"
                                           else "requirement_saved_in_call")
                            result = {**result, marker_name: True}
                        if (confirmation and action == "dispatch.draft" and isinstance(receipt, dict)
                                and receipt.get("status") == "committed"):
                            draft = next((ref for ref in receipt.get("object_refs", ())
                                          if ref.get("object_type") == "execution_packet"), None)
                            if draft is not None:
                                try:
                                    snapshot = session_client.dispatch_confirmation.snapshot(draft)
                                except (KernelError, OSError, ValueError) as exc:
                                    snapshot = {"status": "unavailable", "draft_ref": draft}
                                    if isinstance(exc, KernelError):
                                        snapshot["error"] = exc.error.to_dict()
                                result = {**result, "dispatch_confirmation": snapshot}
                        if handoff_kind == "command":
                            result = enrich_handoff_write(
                                result,
                                handoff_input,
                                arguments,
                                workspace_root=resolved_workspace_root,
                                handoff_scope=resolved_handoff_scope,
                                handoff_mirror=resolved_handoff_mirror,
                            )
                        return result
                    if descriptor.get("protocol") == "1.1.0":
                        # The frozen v1 query envelope cannot name additive
                        # queries (supervisor.report, capabilities.describe …);
                        # sending them through client.query() fails client-side
                        # validation with INVALID_INPUT.
                        return session_client.query_v1_1(
                            descriptor["skill"],
                            descriptor["action"],
                            arguments["payload"],
                            as_of_seq=arguments.get("as_of_seq"),
                            page_token=arguments.get("page_token"),
                        )
                    query_result = session_client.query(
                        descriptor["skill"],
                        descriptor["action"],
                        arguments["payload"],
                        as_of_seq=arguments.get("as_of_seq"),
                        page_token=arguments.get("page_token"),
                    )
                    if handoff_kind == "query":
                        query_result = enrich_handoff_read(
                            session_client,
                            query_result,
                            workspace_root=resolved_workspace_root,
                            handoff_scope=resolved_handoff_scope,
                            module_context=light_mod_ctx,
                            operations=operations,
                            handoff_mirror=resolved_handoff_mirror,
                            allow_mirror_sync=handoff_allow_mirror_sync,
                        )
                    return query_result

                result = (
                    await worker.invoke(dispatch)
                    if worker is not None
                    else dispatch(client)
                )
                if descriptor.get("action") == "capabilities.describe":
                    result = _project_capabilities_describe(
                        result,
                        operations,
                        role=role,
                        compact=(tool_profile == "compact"),
                        discover_name=("discover" if tool_names == "short" else "kernel_discover"),
                    )
                if result_paths:
                    result = project_query_result(result, result_paths)
                failed = _tool_failed(result)
            except _KernelWorkerTimeout:
                result = _worker_timeout_result(descriptor, arguments)
                failed = True
            except _KernelWorkerUnavailable:
                result = {
                    "error": {
                        "code": "TEMPORARY_UNAVAILABLE",
                        "message": "kernel session is unavailable after a worker timeout",
                    }
                }
                failed = True
            except UnknownCommandOutcome as exc:
                result = {
                    "status": "unknown",
                    "command": exc.command,
                    "idempotency_key": exc.idempotency_key,
                    "recovery": "query the original command.receipt; do not automatically repeat the write",
                }
                failed = True
            except CommandRejected as exc:
                # Keep the original Kernel receipt visible to the model instead
                # of collapsing the rejection into a generic error object.
                result = {"receipt": exc.receipt}
                failed = True
            except (HeadlessError, ValidationError, KernelError) as exc:
                error = exc.error
                result = {"error": error.to_dict() if hasattr(error, "to_dict") else error}
                failed = True
            except (OSError, ValueError):
                result = {
                    "error": {
                        "code": "TEMPORARY_UNAVAILABLE",
                        "message": "kernel transport result unavailable",
                    }
                }
                failed = True
            return types.CallToolResult(
                content=[
                    types.TextContent(type="text", text=json.dumps(
                        {key: value for key, value in result.items() if key != "native_offer"}
                        if "native_offer" in result else result, ensure_ascii=False,
                        **({"separators": (",", ":")} if (tool_profile == "compact" or light) else {}),
                    ))
                ],
                structured_content=result,
                is_error=failed,
            )

        if worker is not None:
            return await invoke_tool()
        async with lock:
            return await invoke_tool()

    return Server(
        "project-kernel",
        version=__version__,
        instructions=instructions,
        on_list_tools=list_tools,
        on_call_tool=call_tool,
        get_tool_input_schema=lambda name: (public_tool(name) or {}).get("inputSchema"),
        **asset_handlers,
    )


async def serve(
    config,
    *,
    native_project_experience=False,
    registered_ordinary=False,
    handoff_scope=None,
    handoff_mirror=None,
):
    from mcp.server.stdio import stdio_server

    config = dict(config)
    allow_commands = config.pop("allow_commands", False)
    if not isinstance(allow_commands, bool):
        raise ValueError("allow_commands must be a boolean")
    asset_root_value = config.pop("asset_root", None)
    asset_root = normalize_asset_root(asset_root_value) if asset_root_value is not None else None
    asset_manifest_value = config.pop("asset_manifest", None)
    asset_manifest = None
    role = config.pop("role", None)
    if role is not None and role not in ROLE_SKILLS:
        raise ValueError(f"role must be one of {sorted(ROLE_SKILLS)}")
    instructions = config.pop("instructions", None)
    if instructions is not None:
        if not isinstance(instructions, str) or not instructions.strip():
            raise ValueError("instructions must be a non-empty string")
        if len(instructions.encode("utf-8")) > 32768:
            raise ValueError("instructions exceed the 32768-byte MCP/DSH bound")
    tool_profile = config.pop("tool_profile", None)
    tool_names = config.pop("tool_names", None)
    if tool_names not in {None, "legacy", "short"}:
        raise ValueError("tool_names must be 'legacy' or 'short'")
    module_context = config.pop("module_context", None)
    module_context_scope = (config.get("project_id"), config.get("store_id"))
    if module_context is not None:
        # Validate before opening a machine session.
        ModuleContext(module_context, project_scope=module_context_scope)
    deployment_discovery = config.pop("deployment_discovery", False)
    if not isinstance(deployment_discovery, bool):
        raise ValueError("deployment_discovery must be a boolean")
    workspace_root_value = config.pop("workspace_root", None)
    workspace_root: Path | None = None
    if workspace_root_value is not None:
        if (
            not isinstance(workspace_root_value, str)
            or not Path(workspace_root_value).is_absolute()
            or not Path(workspace_root_value).is_dir()
        ):
            raise ValueError("workspace_root must be an absolute existing directory")
        workspace_root = Path(workspace_root_value)
    elif role == "ordinary":
        workspace_root = Path.cwd()
    config_handoff_scope = config.pop("handoff_scope", None)
    resolved_handoff_scope = normalize_handoff_scope(
        handoff_scope if handoff_scope is not None else config_handoff_scope
    )
    config_handoff_mirror = config.pop("handoff_mirror", False)
    if not isinstance(config_handoff_mirror, bool):
        raise ValueError("handoff_mirror must be a boolean")
    resolved_handoff_mirror = config_handoff_mirror if handoff_mirror is None else bool(handoff_mirror)
    if tool_profile not in (None, "full", "queries", "none", "compact"):
        raise ValueError("tool_profile must be one of None, 'full', 'queries', 'none', 'compact'")
    if asset_manifest_value is not None:
        if asset_root is None:
            raise ValueError("asset_manifest requires asset_root")
        if isinstance(asset_manifest_value, str):
            manifest_path = Path(asset_manifest_value)
            if not manifest_path.is_absolute() or not manifest_path.is_file():
                raise ValueError("asset_manifest must be an absolute existing JSON file")
            asset_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        elif isinstance(asset_manifest_value, dict):
            asset_manifest = asset_manifest_value
        else:
            raise ValueError("asset_manifest must be an absolute JSON file path or object")
        if not isinstance(asset_manifest, dict):
            raise ValueError("asset_manifest JSON object required")
    config, aggregate_tools, call_budget = _pop_host_options(config)
    worker = _KernelWorker(config, wait_for_ready=False)
    telemetry = CallTelemetry()
    aggregator = None
    worker_ready = False
    startup_error = None
    try:
        await worker.wait_ready()
        worker_ready = True
        initialized = await worker.invoke(lambda client: client.initialize())
        if aggregate_tools:
            aggregator = await worker.invoke(
                lambda client: HostAggregator(client, telemetry, budget=call_budget)
            )
        server = create_server(
            worker.client,
            granted_capabilities=config["capabilities"],
            allow_commands=allow_commands,
            aggregate_tools=aggregate_tools,
            telemetry=telemetry,
            aggregator=aggregator,
            asset_root=asset_root,
            asset_manifest=asset_manifest,
            role=role,
            instructions=instructions,
            tool_profile=tool_profile,
            worker=worker,
            initialized=initialized,
            deployment_discovery=deployment_discovery,
            artifact_capture=config.get("artifact_capture") is not None,
            task_preparation=(isinstance(config.get("task_resources"), dict)
                              and config["task_resources"].get("enabled") is True),
            native_execution=(isinstance(config.get("execution_flow"), dict)
                              and config["execution_flow"].get("kind") == "dsh_native"),
            native_integration=(isinstance(config.get("execution_flow"), dict)
                                and config["execution_flow"].get("integration_strategy_id") is not None
                                and config.get("artifact_capture") is not None),
            checked_candidate_preparation=bool(config.get("execution_flow_checker_principals") and config.get("artifact_root")),
            tool_names=tool_names,
            module_context=module_context,
            module_context_scope=module_context_scope,
            native_project_experience=native_project_experience,
            registered_ordinary=registered_ordinary,
            workspace_root=workspace_root,
            handoff_scope=resolved_handoff_scope,
            handoff_mirror=resolved_handoff_mirror,
        )
        async with stdio_server() as streams:
            await server.run(*streams, server.create_initialization_options())
    except Exception as exc:
        startup_error = exc
        raise
    finally:
        aggregate_close = {"status": "disabled"}
        try:
            if aggregator is not None:
                aggregate_close = await worker.invoke(lambda _client: aggregator.close())
        except Exception as exc:  # noqa: BLE001 - reported below, never silent
            aggregate_close = {
                "status": "unknown",
                "errors": [{"phase": "aggregate_close", "type": type(exc).__name__}],
            }
        if worker_ready:
            result = await worker.close_session()
        else:
            result = {
                "status": "unknown",
                "source_flush": "unknown",
                "errors": [
                    {
                        "phase": "session_initialization",
                        "type": type(startup_error).__name__ if startup_error else "Unknown",
                    }
                ],
            }
        worker_stopped = await worker.stop_async()
        if not worker_stopped:
            result = {
                **result,
                "status": "unknown",
                "errors": [
                    *result.get("errors", []),
                    {"phase": "worker_shutdown", "type": "TimeoutError"},
                ],
            }
        print(
            json.dumps({"kernel_host_close": result, "aggregate_close": aggregate_close}),
            file=sys.stderr,
            flush=True,
        )
    if aggregate_close["status"] not in {"succeeded", "disabled"}:
        raise RuntimeError("kernel host aggregate flush outcome unknown")
    if result["status"] != "succeeded":
        raise RuntimeError("kernel host shutdown outcome unknown")


def _apply_scoped_flags(config: dict[str, Any], args: argparse.Namespace, parser: argparse.ArgumentParser) -> None:
    modes = [
        flag
        for flag, enabled in (
            ("--registered-ordinary", args.registered_ordinary),
            ("--scoped-ordinary", args.scoped_ordinary),
            ("--scoped-design", args.scoped_design),
        )
        if enabled
    ]
    if len(modes) > 1:
        parser.error(f"conflicting launch narrowing flags: {', '.join(modes)}")
    caps = set(config.get("capabilities", ()))
    if args.registered_ordinary:
        if (not ModePolicy.is_production(config.get("mode")) or config.get("tool_profile") != "compact"
                or config.get("role") is not None or config.get("require_persisted_identity") is not True
                or config.get("allow_commands") is not True
                or caps != {"project.read", "knowledge.write"}):
            parser.error("--registered-ordinary requires a registered production compact profile")
        config.pop("tool_profile")
        config["role"] = "ordinary"
    elif args.scoped_ordinary:
        if (config.get("tool_profile") != "compact" or config.get("role") is not None
                or config.get("allow_commands") is not True
                or not ({"project.read", "knowledge.write"} <= caps)):
            parser.error("--scoped-ordinary requires a compact profile with project.read and knowledge.write")
        config.pop("tool_profile")
        config["role"] = "ordinary"
        for heavy_key in (
            "deployment_discovery",
            "execution_flow",
            "execution_flow_checker_principals",
            "task_resources",
            "artifact_capture",
            "instructions",
        ):
            config.pop(heavy_key, None)
    elif args.scoped_design:
        if (config.get("tool_profile") != "compact" or config.get("role") is not None
                or not ({"project.read", "design.write"} <= caps)):
            parser.error("--scoped-design requires a compact profile with project.read and design.write")
        config["role"] = "design"
        config["deployment_discovery"] = False
        for exec_key in (
            "execution_flow",
            "execution_flow_checker_principals",
            "task_resources",
            "artifact_capture",
            "instructions",
        ):
            config.pop(exec_key, None)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Private machine MCP stdio bridge")
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--native-project-experience", action="store_true")
    parser.add_argument("--registered-ordinary", action="store_true",
                        help="narrow a registered DSH production conversation to handoff tools")
    parser.add_argument("--scoped-ordinary", action="store_true",
                        help="narrow a compact session config in memory to light ordinary handoff tools")
    parser.add_argument("--scoped-design", action="store_true",
                        help="narrow a compact session config in memory to scoped design tools")
    parser.add_argument("--handoff-scope", default=None,
                        help="optional launcher handoff scope (e.g. work:<id> or module:<id>)")
    parser.add_argument("--handoff-mirror", action="store_true", default=None,
                        help="project active handoff to readable .xiaobai Markdown mirror and ingest edits")
    args = parser.parse_args(argv)
    config = json.loads(args.config.read_text(encoding="utf-8"))
    _apply_scoped_flags(config, args, parser)
    asyncio.run(serve(config,
                      native_project_experience=args.native_project_experience,
                      registered_ordinary=args.registered_ordinary or args.scoped_ordinary,
                      handoff_scope=args.handoff_scope,
                      handoff_mirror=args.handoff_mirror))


if __name__ == "__main__":
    main()
