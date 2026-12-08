"""Strict JSON Schema (2020-12) validation over the frozen contracts.

Two-layer validation, matching the design: the envelope schema validates the
JSON-RPC envelope, then {command|query, payload} is validated against the
per-command / per-query schema. Every schema uses additionalProperties=false.
$id URIs under https://project-kernel.invalid/ are resolved to local files and
never fetched over the network.

Protocol versions are dispatch inputs, never inferred:

* ``1.0.0`` (default) validates against the frozen ``v1`` directory exactly as
  before this module grew version dispatch — no default argument changes the v1
  path;
* ``1.1.0`` validates against the incremental ``v1_1`` directory, whose
  unchanged definitions are absolute ``$ref``s back into ``v1``;
* ``2.0.0`` validates query and context-render result schemas against the
  additive ``v2`` directory; command and initialize-result schemas are not
  defined there and are rejected with ``ValidationError``;
* any other version falls back to the v1 schema, so the const/dispatch failure
  is reported as the existing INVALID_INPUT verdict.

The registry loads all available directories so cross-version ``$ref``s resolve
locally. Initialize requests continue to use the frozen v1 envelope.
"""

from __future__ import annotations

import json
from typing import Any, Mapping

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

from .errors import BlockError, invalid_input
from .resources import contracts_root

DEFAULT_PROTOCOL_VERSION = "1.0.0"
PROTOCOL_VERSION_V1_1 = "1.1.0"
PROTOCOL_VERSION_V2 = "2.0.0"

#: Versions this build can validate; used to trust a result's self-declaration.
_KNOWN_PROTOCOL_VERSIONS = frozenset(
    {DEFAULT_PROTOCOL_VERSION, PROTOCOL_VERSION_V1_1, PROTOCOL_VERSION_V2}
)

_SCHEMA_BASE = {
    "negotiation_v1": "https://project-kernel.invalid/design/negotiation_v1/",
    "v1": "https://project-kernel.invalid/design/v1/",
    "v1_1": "https://project-kernel.invalid/design/v1_1/",
    "v2": "https://project-kernel.invalid/design/v2/",
}
_SCHEMA_DIRS = {
    "negotiation_v1": contracts_root() / "negotiation_v1",
    "v1": contracts_root() / "v1",
    "v1_1": contracts_root() / "v1_1",
    "v2": contracts_root() / "v2",
}
#: Files in a contract directory that are not schemas (no ``$id``).
_NON_SCHEMA_FILES = frozenset({"bundle-manifest.json"})


class ValidationError(ValueError):
    """Raised when a message fails schema validation; wraps a BlockError."""

    def __init__(self, error: BlockError):
        super().__init__(f"{error.code}: {error.message}")
        self.error = error


def _load_schemas() -> dict[str, dict[str, Any]]:
    schemas: dict[str, dict[str, Any]] = {}
    for version, directory in _SCHEMA_DIRS.items():
        if not directory.is_dir():
            continue
        for path in sorted(directory.glob("*.json")):
            if path.name in _NON_SCHEMA_FILES:
                continue
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
            sid = data.get("$id")
            if sid:
                schemas[sid] = data
    return schemas


_SCHEMAS: dict[str, dict[str, Any]] | None = None


def _schemas() -> dict[str, dict[str, Any]]:
    global _SCHEMAS
    if _SCHEMAS is None:
        _SCHEMAS = _load_schemas()
    return _SCHEMAS


def _registry() -> Registry:
    resources = [(uri, Resource.from_contents(schema)) for uri, schema in _schemas().items()]
    return Registry().with_resources(resources)


def _validator_for(schema: Mapping[str, Any]) -> Draft202012Validator:
    return Draft202012Validator(schema, registry=_registry())


def _schema_version(protocol_version: str | None) -> str:
    """Map an explicitly supported protocol version to its local schemas."""
    if protocol_version == PROTOCOL_VERSION_V1_1:
        return "v1_1"
    if protocol_version == PROTOCOL_VERSION_V2:
        return "v2"
    return "v1"


def _schema_by_name(name: str, *, version: str = "v1") -> dict[str, Any]:
    schema_id = _SCHEMA_BASE[version] + name
    schemas = _schemas()
    if version == "v2" and schema_id not in schemas:
        raise ValidationError(
            invalid_input(f"{name} is not supported by protocol version {PROTOCOL_VERSION_V2}")
        )
    return schemas[schema_id]


def _validate(schema_name: str, value: Any, *, version: str = "v1") -> None:
    schema = _schema_by_name(schema_name, version=version)
    errors = sorted(_validator_for(schema).iter_errors(value), key=lambda e: list(e.absolute_path))
    if errors:
        first = errors[0]
        path = "/".join(str(p) for p in first.absolute_path) or "(root)"
        detail = f"{path}: {first.message}"
        raise ValidationError(invalid_input(f"{schema_name} validation failed at {detail}"))


def request_protocol_version(value: Any) -> str:
    """Read ``params.protocol_version`` without trusting the rest of the envelope.

    A malformed envelope reports the default version here and is then rejected by
    the v1 schema, keeping the pre-1.1 error verdicts identical.
    """
    if isinstance(value, Mapping):
        params = value.get("params")
        if isinstance(params, Mapping):
            version = params.get("protocol_version")
            if isinstance(version, str):
                return version
    return DEFAULT_PROTOCOL_VERSION


def validate_command_envelope(value: Any) -> None:
    version = _schema_version(request_protocol_version(value))
    _validate("command-envelope.schema.json", value, version=version)


def validate_command_payload(
    command: str, payload: Any, protocol_version: str = DEFAULT_PROTOCOL_VERSION
) -> None:
    version = _schema_version(protocol_version)
    _validate(
        "command-payloads.schema.json",
        {"command": command, "payload": payload},
        version=version,
    )


def validate_query_envelope(value: Any) -> None:
    version = _schema_version(request_protocol_version(value))
    _validate("query-envelope.schema.json", value, version=version)


def validate_query_payload(
    query: str, payload: Any, protocol_version: str = DEFAULT_PROTOCOL_VERSION
) -> None:
    version = _schema_version(protocol_version)
    _validate(
        "query-payloads.schema.json", {"query": query, "payload": payload}, version=version
    )


def validate_initialize_request(value: Any) -> None:
    _validate("initialize-request.schema.json", value)


def validate_initialize_result(
    value: Any, protocol_version: str = DEFAULT_PROTOCOL_VERSION
) -> None:
    """Validate an initialize result against the version it actually declares.

    The caller names the version it *requested*; a server that supports 1.1.0
    negotiates up and answers with the additive fields (``authorized_commands``
    / ``unavailable_queries`` / …) whose home is ``negotiation_v1``. Validating
    that answer against the frozen v1 schema would reject it for having exactly
    the fields negotiation added, so a declared, known version wins over the
    caller's default. An unknown declaration still falls through to the v1
    schema and keeps the pre-1.1 verdict.
    """
    declared = value.get("protocol_version") if isinstance(value, Mapping) else None
    if declared in _KNOWN_PROTOCOL_VERSIONS:
        protocol_version = declared
    if protocol_version in (PROTOCOL_VERSION_V1_1, PROTOCOL_VERSION_V2):
        selected = declared
        if selected == protocol_version:
            _validate("initialize-result.schema.json", value, version="negotiation_v1")
            return
    version = _schema_version(protocol_version)
    _validate("initialize-result.schema.json", value, version=version)


def validate_provider_capabilities(value: Any) -> None:
    schema = _schema_by_name("initialize-result.schema.json")["properties"]["provider_capabilities"]
    errors = list(_validator_for(schema).iter_errors(value))
    if errors:
        raise ValidationError(
            invalid_input("invalid configured provider capabilities: " + errors[0].message)
        )


def validate_delivery_snapshot_body(value: Any) -> None:
    _validate("delivery-snapshot.schema.json", value)


def validate_command_receipt(value: Any) -> None:
    _validate("command-receipt.schema.json", value)


def validate_context_render_result(value: Any) -> None:
    _validate("context-render-result.schema.json", value, version="v2")
