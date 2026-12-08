"""Opt-in MCP operation discovery; authorization stays in the existing catalog.

Only definitions are deferred. Every gateway request is validated against the
original operation schema by the MCP adapter before reaching the Kernel.
"""

from __future__ import annotations

import json
import re
from copy import deepcopy

from .client import HeadlessError

DISCOVERY_MAX_BYTES = 7168  # Leave room below DSH's 8192-byte result bound.
DISCOVERY_MAX_ACTIONS = 8
COMPACT_INSTRUCTIONS = (
    "Ordinary/light fast path: for everyday coding, bugfixes, analysis, or handoffs without a formal task or design escalation, "
    "skip task.create, environment.*, module.*, and execution_flow.* — check existing state/notes with kernel_host_sync or "
    "kernel_query(query=\"knowledge.search\", payload={\"query\":\"...\",\"allow_shared\":false,\"limit\":10}), work natively, "
    "and save concise decisions/handoffs via kernel_command(command=\"knowledge.record\", ...) or revise via knowledge.revise "
    "(using knowledge_ref, revision, and expected_head_version; never knowledge_id). "
    "Formal operations: choose operations from the exposed query/command enums and use kernel_discover(actions=[...]) once per stage "
    "only for uncached schemas you intend to call (use search with no action/actions to list exposed names; never pass "
    "records.get, context.sync, records.commit_batch, or execution.entrypoint to kernel_discover). "
    "Read facts with kernel_query(query=..., payload=...) before dependent work; match each query's exact required payload fields. "
    "context.resolve returns selection metadata, not record bodies: if kernel_host_pull is available, use it for bodies and kernel_host_sync "
    "for the current index (these dedicated interfaces are not automatically in kernel_query). "
    "kernel_host_commit_batch batches only formal design/dispatch commands (task.create, requirement.*, design.*, rules.save/preview, dispatch.*); "
    "use kernel_command directly for knowledge.record and other commands. "
    "For a formal design choice, pass decision_ref from resources.save(kind=design_decision) to design.confirm; delivery requires separate approval. "
    "When exposed, follow kernel_deployment's execution.entrypoint. An ordinary executor uses attempt.start. Use execution_flow only for a configured flow "
    "with isolated child roots referencing parent_ref; Native shell/subagent work does not create a Kernel attempt. "
    "Check real evidence before reporting success; on an unknown write query command.receipt with the original key and never replay blindly."
)


def compact_instructions(operations) -> str:
    """Return compact gateway guidance tailored to the session's exposed operations."""
    exposed = {
        item["action"]
        for item in operations.values()
        if not item.get("aggregate") and isinstance(item.get("action"), str)
    }
    if {"knowledge.record", "knowledge.revise"} <= exposed:
        return COMPACT_INSTRUCTIONS
    search_clause = (
        'check existing state/notes with kernel_host_sync or kernel_query(query="knowledge.search", payload={"query":"...","allow_shared":false,"limit":10})'
        if "knowledge.search" in exposed
        else "check existing state with kernel_host_sync or exposed kernel_query operations"
    )
    if "knowledge.record" in exposed:
        knowledge_save = ', and save concise decisions/handoffs via kernel_command(command="knowledge.record", ...)'
    else:
        knowledge_save = ", and use only commands exposed in the kernel_command enum"
    batch_direct = (
        "use kernel_command directly for knowledge.record and other commands."
        if "knowledge.record" in exposed
        else "use kernel_command directly for other exposed commands."
    )
    return (
        "Ordinary/light fast path: for everyday coding, bugfixes, analysis, or handoffs without a formal task or design escalation, "
        f"skip task.create, environment.*, module.*, and execution_flow.* — {search_clause}, work natively"
        f"{knowledge_save}. "
        "Formal operations: choose operations from the exposed query/command enums and use kernel_discover(actions=[...]) once per stage "
        "only for uncached schemas you intend to call (use search with no action/actions to list exposed names; never pass "
        "records.get, context.sync, records.commit_batch, or execution.entrypoint to kernel_discover). "
        "Read facts with kernel_query(query=..., payload=...) before dependent work; match each query's exact required payload fields. "
        "context.resolve returns selection metadata, not record bodies: if kernel_host_pull is available, use it for bodies and kernel_host_sync "
        "for the current index (these dedicated interfaces are not automatically in kernel_query). "
        "kernel_host_commit_batch batches only formal design/dispatch commands (task.create, requirement.*, design.*, rules.save/preview, dispatch.*); "
        f"{batch_direct} "
        "For a formal design choice, pass decision_ref from resources.save(kind=design_decision) to design.confirm; delivery requires separate approval. "
        "When exposed, follow kernel_deployment's execution.entrypoint. An ordinary executor uses attempt.start. Use execution_flow only for a configured flow "
        "with isolated child roots referencing parent_ref; Native shell/subagent work does not create a Kernel attempt. "
        "Check real evidence before reporting success; on an unknown write query command.receipt with the original key and never replay blindly."
    )

# Presentation aliases only; operation names and authorization stay unchanged.
SHORT_TOOL_NAMES = {
    "kernel_command": "command", "kernel_query": "query", "kernel_discover": "discover",
    "kernel_host_sync": "sync", "kernel_host_pull": "pull",
    "kernel_host_commit_batch": "commit", "kernel_deployment": "deployment",
    "kernel_capture_artifacts": "capture", "kernel_module_context": "context",
    "kernel_prepare_resources": "prepare", "kernel_dispatch_snapshot": "snapshot",
    "kernel_project_impact": "impact", "kernel_prepare_integration": "integrate",
    "kernel_prepare_checked_candidate": "check_candidate",
}


def _short_name(name):
    if name in SHORT_TOOL_NAMES:
        return SHORT_TOOL_NAMES[name]
    for prefix, replacement in (("kernel_query_", "q_"), ("kernel_command_", "c_")):
        if name.startswith(prefix):
            return replacement + name[len(prefix):]
    return name


def tool_name_text(text, names):
    """Keep advertised names in adapter descriptions/instructions accurate."""
    for original in sorted(names, key=len, reverse=True):
        text = text.replace(original, names[original])
    return text


def named_catalog(catalog, mode="legacy"):
    """Return one advertised surface plus raw-name aliases, never two schemas.

    Aliases help direct MCP callers only. A host registry such as DSH still
    requires its advertised name; changing mode requires a fresh host session.
    """
    if mode not in {"legacy", "short"}:
        raise ValueError("tool_names must be 'legacy' or 'short'")
    if mode == "legacy":
        return catalog, {}
    aliases = {name: _short_name(name) for name in catalog}
    if len(set(aliases.values())) != len(catalog):
        raise ValueError("short tool names collide")
    names = {**SHORT_TOOL_NAMES, **aliases}
    result = {}
    for original, descriptor in catalog.items():
        item = deepcopy(descriptor)
        item["name"] = aliases[original]
        item["description"] = tool_name_text(item["description"], names)
        result[item["name"]] = item
    return result, aliases


def _tool(name, kind, properties, required, description):
    return {
        "name": name,
        "kind": kind,
        "compact": True,
        "inputSchema": {
            "type": "object",
            "properties": properties,
            "required": required,
            "additionalProperties": False,
        },
        "description": description,
    }


def compact_catalog(operations, expected_heads_schema):
    """Advertise two/three small gateways plus explicitly enabled aggregates."""
    result = {
        name: descriptor for name, descriptor in operations.items() if descriptor.get("aggregate")
    }
    result["kernel_discover"] = _tool(
        "kernel_discover", "query",
        {
            "action": {"type": "string", "minLength": 1, "maxLength": 128},
            "actions": {
                "type": "array", "minItems": 1, "maxItems": DISCOVERY_MAX_ACTIONS,
                "uniqueItems": True,
                "items": {"type": "string", "minLength": 1, "maxLength": 128},
            },
            "search": {"type": "string", "maxLength": 128},
            "kind": {"type": "string", "enum": ["query", "command"]},
            "offset": {"type": "integer", "minimum": 0},
            "limit": {"type": "integer", "minimum": 1, "maximum": 20},
            "schema_pointer": {"type": "string", "maxLength": 1024},
        }, [],
        "Search permitted operation names, request up to eight schemas with actions, or fetch one "
        "fragment with action and schema_pointer. Continue a batch with the same actions and next_offset as offset.",
    )
    result["kernel_discover"]["inputSchema"].update({
        "not": {"required": ["action", "actions"]},
        "dependentRequired": {"schema_pointer": ["action"]},
    })
    result["kernel_discover"]["discovery"] = True
    for kind in ("query", "command"):
        names = sorted({
            item["action"] for item in operations.values()
            if item["kind"] == kind and not item.get("aggregate")
        })
        if not names:
            continue
        properties = {
            kind: {"type": "string", "enum": names},
            "payload": {"type": "object"},
        }
        required = [kind, "payload"]
        if kind == "command":
            properties.update({
                "idempotency_key": {
                    "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$",
                },
                "expected_heads": deepcopy(expected_heads_schema),
            })
            required.append("idempotency_key")
            description = (
                "Submit the named command with its schema-valid payload and a stable idempotency_key. "
                "Supply exact expected_heads for operations that require CAS."
            )
        else:
            properties.update({
                "as_of_seq": {"type": "string", "pattern": "^(0|[1-9][0-9]*)$"},
                "page_token": {"type": "string", "minLength": 1},
                "result_paths": {
                    "type": "array", "minItems": 1, "maxItems": 20, "uniqueItems": True,
                    "items": {"type": "string", "pattern": "^/", "maxLength": 1024},
                },
            })
            description = (
                "Read a query page with payload, optional as_of_seq and page_token, or select JSON pointers "
                "relative to data with result_paths, retaining envelope freshness, gaps and explicit omissions. "
                "context.resolve returns selection metadata, not bodies."
            )
        tool = _tool(
            "kernel_" + kind, kind, properties, required, description,
        )
        if kind == "command":
            definitions = properties["expected_heads"].pop("$defs", None)
            if definitions:
                tool["inputSchema"]["$defs"] = definitions
        result["kernel_" + kind] = tool
    return result


def _pointer_value(document, pointer, *, label="schema_pointer"):
    if not pointer:
        return document
    if not pointer.startswith("/"):
        hint = " starting with '/' (or omit schema_pointer for the full schema)" if label == "schema_pointer" else ""
        raise HeadlessError({"code": "INVALID_INPUT", "message": f"{label} must be a JSON pointer{hint}"})
    value = document
    try:
        for part in pointer[1:].split("/"):
            part = part.replace("~1", "/").replace("~0", "~")
            if isinstance(value, list):
                if not part.isdecimal() or (len(part) > 1 and part.startswith("0")):
                    raise ValueError("invalid array index")
                value = value[int(part)]
            else:
                value = value[part]
    except (KeyError, IndexError, ValueError, TypeError) as exc:
        raise HeadlessError({"code": "INVALID_INPUT", "message": f"{label} not found"}) from exc
    return value


def _bytes(value):
    return len(json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8"))


def _discover_action(item, arguments, *, maximum_bytes=DISCOVERY_MAX_BYTES):
    pointer = arguments.get("schema_pointer", "")
    fragment = _pointer_value(item["inputSchema"], pointer)
    response = {
        "action": item["action"], "kind": item["kind"], "protocol": item["protocol"],
        "schema_pointer": pointer, "inputSchema": fragment,
    }
    if _bytes(response) > maximum_bytes:
        response.pop("inputSchema")
        children = list(fragment) if isinstance(fragment, dict) else list(range(len(fragment))) if isinstance(fragment, list) else []
        offset, limit = arguments.get("offset", 0), arguments.get("limit", 8)
        response.update({
            "schema_omitted": True, "schema_bytes": _bytes(fragment),
            "schema_pointers": [], "children_total": len(children),
            "offset": offset, "next_offset": None,
            "note": "Full schema exceeds the result bound; request child schema_pointer paths. Validation still uses the full schema.",
        })
        for key in children[offset:offset + limit]:
            child = pointer + "/" + str(key).replace("~", "~0").replace("/", "~1")
            response["schema_pointers"].append(child)
            if _bytes(response) > maximum_bytes - 128:
                response["schema_pointers"].pop()
                break
        end = offset + len(response["schema_pointers"])
        response["next_offset"] = end if end < len(children) else None
    return response


def _discover_batch(by_action, arguments):
    actions = arguments["actions"]
    kind = arguments.get("kind")
    # Check the whole request before returning even a partial authorized page.
    for index, action in enumerate(actions):
        item = by_action.get(action)
        if item is not None and (not kind or kind == item["kind"]):
            continue
        error = {"code": "UNSUPPORTED_COMMAND", "action_index": index}
        # Limit the echoed value to operation-name characters and size.
        label = f"actions[{index}]"
        if re.fullmatch(r"[A-Za-z0-9._:-]{1,128}", action):
            error["action"] = action
            label += f" ({action})"
        if item is None:
            error["reason"] = "operation_unavailable"
            error["message"] = f"{label} is not exposed by this session."
        else:
            error["reason"] = "kind_mismatch"
            error["message"] = f"{label} does not match the requested kind. Retry with the correct kind or omit kind."
        error["message"] += " Use discovery with search and no action or actions to list permitted operation names."
        raise HeadlessError(error)
    offset, limit = arguments.get("offset", 0), arguments.get("limit", DISCOVERY_MAX_ACTIONS)
    response = {
        "operations": [], "total": len(actions), "offset": offset, "next_offset": None,
        "note": "Continue with the same actions and next_offset as offset. For schema_omitted entries use action and schema_pointer.",
    }
    for index in range(offset, min(len(actions), offset + limit)):
        item = by_action[actions[index]]
        described = _discover_action(item, {})
        response["next_offset"] = index + 1 if index + 1 < len(actions) else None
        response["operations"].append(described)
        if _bytes(response) <= DISCOVERY_MAX_BYTES:
            continue
        response["operations"].pop()
        if response["operations"]:
            response["next_offset"] = index
            break
        # An otherwise bounded single-operation schema may need fragmentation
        # when wrapped in batch metadata. Always make progress on the first item.
        available = DISCOVERY_MAX_BYTES - _bytes(response)
        response["operations"].append(_discover_action(item, {}, maximum_bytes=available))
    return response


def discover_operations(operations, arguments):
    """Return complete JSON with explicit omissions rather than a cut-off schema."""
    by_action = {
        item["action"]: item for item in operations.values() if not item.get("aggregate")
    }
    action = arguments.get("action")
    if "actions" in arguments:
        if action is not None or "schema_pointer" in arguments:
            raise HeadlessError({"code": "INVALID_INPUT", "message": "actions cannot be combined with action or schema_pointer"})
        return _discover_batch(by_action, arguments)
    if action is not None:
        item = by_action.get(action)
        if item is None or (arguments.get("kind") and arguments["kind"] != item["kind"]):
            raise HeadlessError({"code": "UNSUPPORTED_COMMAND", "message": "operation is not exposed by this session"})
        return _discover_action(item, arguments)
    if "schema_pointer" in arguments:
        raise HeadlessError({"code": "INVALID_INPUT", "message": "schema_pointer requires action"})
    words = arguments.get("search", "").lower().split()
    items = sorted(by_action.values(), key=lambda item: (item["kind"], item["action"]))
    items = [item for item in items if (
        (not arguments.get("kind") or arguments["kind"] == item["kind"])
        and all(word in (item["action"] + " " + item["skill"]).lower() for word in words)
    )]
    offset, limit = arguments.get("offset", 0), arguments.get("limit", 8)
    page = [{key: item[key] for key in ("action", "kind", "skill", "protocol")} for item in items[offset:offset + limit]]
    return {
        "operations": page, "total": len(items), "offset": offset,
        "next_offset": offset + len(page) if offset + len(page) < len(items) else None,
        "note": "Set actions to fetch several exact input schemas together, or action for one. Entries reflect negotiated capabilities and the role view; provider readiness is checked on invocation.",
    }


def resolve_operation(operations, kind, arguments):
    action = arguments[kind]
    descriptor = next((item for item in operations.values() if (
        not item.get("aggregate") and item["kind"] == kind and item["action"] == action
    )), None)
    if descriptor is None:
        raise HeadlessError({"code": "UNSUPPORTED_COMMAND", "message": "operation is not exposed by this session"})
    return descriptor, {key: value for key, value in arguments.items() if key not in {kind, "result_paths"}}


def _insert_path(target, source, parts, value):
    """Build the same object/list shape, using explicit null gaps in sparse lists."""
    part = parts[0]
    key = int(part) if isinstance(source, list) else part
    if isinstance(target, list):
        while len(target) <= key:
            target.append(None)
    if len(parts) == 1:
        target[key] = deepcopy(value)
        return
    child = source[key]
    if isinstance(target, list):
        if target[key] is None:
            target[key] = [] if isinstance(child, list) else {}
    elif key not in target:
        target[key] = [] if isinstance(child, list) else {}
    _insert_path(target[key], child, parts[1:], value)


def project_query_result(result, paths):
    """Explicitly project read-only data while preserving the original envelope."""
    if not paths or not isinstance(result, dict) or "data" not in result:
        return result
    source = result["data"]
    selections = [(path, _pointer_value(source, path, label="result_path")) for path in paths]
    retained = []
    if result.get("query") == "execution_flow.task_workflow" and isinstance(source, dict):
        retained = ["/" + key for key in (
            "schema", "status", "stale", "taskRef", "liveTaskRef", "taskSourceState",
            "taskPhase", "terminalOutcome", "completionKind", "flowScope", "asOf", "coverage",
        ) if key in source]
        selections = [(path, _pointer_value(source, path)) for path in retained if path not in paths] + selections
    response = {key: deepcopy(value) for key, value in result.items() if key != "data"}
    response["data"] = [] if isinstance(source, list) else {}
    response["result_projection"] = {
        "partial": True, "requested_paths": list(paths), "retained_paths": retained,
        "included_paths": [], "omitted_paths": [], "sparse_array_gaps": "unselected indexes are null",
        "source_data_bytes": _bytes(source),
        "note": "Unselected data is omitted; for omitted_paths request narrower paths or smaller native query limits.",
    }
    if _bytes(response) > DISCOVERY_MAX_BYTES:
        raise HeadlessError({"code": "RESULT_TOO_LARGE", "message": "query envelope metadata exceeds the result bound; use narrower native query filters"})
    for path, value in selections:
        projected = deepcopy(response["data"])
        _insert_path(projected, source, [part.replace("~1", "/").replace("~0", "~") for part in path[1:].split("/")], value)
        previous = response["data"]
        response["data"] = projected
        response["result_projection"]["included_paths"].append(path)
        # Reserve room for omission markers for the remaining requested paths.
        if _bytes(response) > DISCOVERY_MAX_BYTES - 512:
            response["data"] = previous
            response["result_projection"]["included_paths"].pop()
            response["result_projection"]["omitted_paths"].append(path)
    if _bytes(response) > DISCOVERY_MAX_BYTES:
        raise HeadlessError({"code": "RESULT_TOO_LARGE", "message": "projection metadata exceeds the result bound; request fewer shorter paths"})
    return response
