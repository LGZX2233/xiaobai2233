"""L1 logical module identity inside the existing project Store (fix-plan R1).

One ``module`` object type carries the L1 identity declared by the dual-layer
storage design: ``module_id`` / ``scope_root`` / ``baseline_ref`` (an exact L0
revision) / ``requirement_refs`` / ``acceptance_refs`` / ``source_entries`` /
``declared_depends_on``.

Honesty boundaries, restated from the fix plan:

* This is a **logical scope inside the same Store**, not a second database.
  Cross-store transactions, isolation and recovery stay unimplemented and
  unverified; every payload records that fact.
* ``scope_root`` is **declaration and validation only**. Nothing in the write
  paths enforces it yet; :func:`ModuleIdentityService.assert_within_scope`
  exists so callers and tests can validate a path/object against the declared
  scope, and enforcement remains a separate, unwired decision.
* ``baseline_ref`` pins the exact L0 revision; the resolved digest is stored
  alongside so a later reader can detect that the pinned revision moved.

The three ``relationships.md`` relation fields that were defined but never
projected into a machine-readable surface (``requirement_refs`` /
``acceptance_refs`` / ``source_entries``) are carried by this object.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import (
    KernelError,
    invalid_input,
    permission_denied,
    reference_not_found,
    stale_revision,
)
from ..data.store.uow import UnitOfWork
from .security import require_scope

SCHEMA = "module.identity.v0.1.0"
OBJECT_TYPE = "module"
MODULE_ID = re.compile(r"^K-[A-Z0-9-]+$")
_FIELDS = (
    "module_id",
    "scope_root",
    "baseline_ref",
    "requirement_refs",
    "acceptance_refs",
    "source_entries",
    "declared_depends_on",
)
_REF_FIELDS = {"project_id", "object_type", "object_id", "revision_id"}


def _canonical_posix_tokens(raw_path: Any) -> tuple[str, ...] | None:
    """Parse a relative path into canonical POSIX segment tokens, or None if unsafe."""
    if not isinstance(raw_path, str) or not raw_path or ":" in raw_path:
        return None
    normalized = raw_path.replace("\\", "/")
    if normalized.startswith("/") or normalized.endswith("/"):
        return None
    tokens = tuple(normalized.split("/"))
    if any(token in {"", ".", ".."} for token in tokens):
        return None
    return tokens


@dataclass(frozen=True, slots=True)
class ModuleScope:
    """Immutable boundary algebra for an L1 module's declared paths and object types."""

    path_prefixes: tuple[tuple[str, ...], ...]
    object_types: frozenset[str]

    @classmethod
    def from_mapping(cls, scope_root: Mapping[str, Any] | None) -> ModuleScope:
        data = scope_root if isinstance(scope_root, Mapping) else {}
        prefixes = tuple(
            tokens
            for raw in data.get("paths", ())
            if (tokens := _canonical_posix_tokens(raw)) is not None
        )
        types = frozenset(t for t in data.get("object_types", ()) if isinstance(t, str) and t)
        return cls(path_prefixes=prefixes, object_types=types)

    def contains_path(self, candidate: str) -> bool:
        """True iff candidate is a canonical relative path inside at least one declared prefix."""
        tokens = _canonical_posix_tokens(candidate)
        if tokens is None:
            return False
        return any(
            len(tokens) >= len(prefix) and tokens[: len(prefix)] == prefix
            for prefix in self.path_prefixes
        )

    def contains_object_type(self, object_type: str | None) -> bool:
        return object_type is None or object_type in self.object_types

    def enforce(self, path: str, object_type: str | None = None) -> True:
        if not self.contains_path(path):
            raise KernelError(permission_denied(f"path {path!r} is outside the declared module scope"))
        if not self.contains_object_type(object_type):
            raise KernelError(
                permission_denied(f"object type {object_type!r} is outside the declared module scope")
            )
        return True


def _relative_path(value: Any, *, label: str) -> str:
    if not isinstance(value, str) or not value or "\\" in value or ":" in value:
        raise KernelError(invalid_input(f"{label} must be a relative POSIX path"))
    parts = value.split("/")
    if value.startswith("/") or any(part in {"", ".", ".."} for part in parts):
        raise KernelError(invalid_input(f"{label} must be a canonical relative path"))
    return value


def _ref(value: Any, *, label: str) -> dict[str, str]:
    if not isinstance(value, Mapping) or set(value) != _REF_FIELDS:
        raise KernelError(invalid_input(f"{label} must be an exact revision reference"))
    result = {key: value[key] for key in _REF_FIELDS}
    try:
        ObjectRef(**result)
    except (TypeError, ValueError) as exc:
        raise KernelError(invalid_input(f"{label} is not a valid ObjectRef")) from exc
    return result


def _ref_list(value: Any, *, label: str) -> list[dict[str, str]]:
    if not isinstance(value, list):
        raise KernelError(invalid_input(f"{label} must be an array"))
    refs = [_ref(item, label=f"{label}[{index}]") for index, item in enumerate(value)]
    identities = [(r["object_type"], r["object_id"], r["revision_id"]) for r in refs]
    if len(identities) != len(set(identities)):
        raise KernelError(invalid_input(f"{label} contains duplicate references"))
    return refs


def _source_entries(value: Any) -> list[dict[str, Any]]:
    if not isinstance(value, list):
        raise KernelError(invalid_input("source_entries must be an array"))
    entries: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, item in enumerate(value):
        if not isinstance(item, Mapping) or set(item) != {"path", "symbols"}:
            raise KernelError(invalid_input(f"source_entries[{index}] must be {{path, symbols}}"))
        path = _relative_path(item["path"], label=f"source_entries[{index}].path")
        symbols = item["symbols"]
        if not isinstance(symbols, list) or any(not isinstance(s, str) or not s for s in symbols):
            raise KernelError(invalid_input(f"source_entries[{index}].symbols must be nonempty strings"))
        if len(symbols) != len(set(symbols)):
            raise KernelError(invalid_input(f"source_entries[{index}].symbols contains duplicates"))
        if path in seen:
            raise KernelError(invalid_input("source_entries repeats a path"))
        seen.add(path)
        entries.append({"path": path, "symbols": list(symbols)})
    return entries


def _scope_root(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping) or set(value) != {"paths", "object_types"}:
        raise KernelError(invalid_input("scope_root must be {paths, object_types}"))
    paths = value["paths"]
    if not isinstance(paths, list) or not paths:
        raise KernelError(invalid_input("scope_root.paths must be a nonempty array"))
    clean_paths = [_relative_path(path, label="scope_root.paths[]") for path in paths]
    if len(clean_paths) != len(set(clean_paths)):
        raise KernelError(invalid_input("scope_root.paths contains duplicates"))
    object_types = value["object_types"]
    if not isinstance(object_types, list) or any(not isinstance(t, str) or not t for t in object_types):
        raise KernelError(invalid_input("scope_root.object_types must be an array of type names"))
    return {"paths": clean_paths, "object_types": list(dict.fromkeys(object_types))}


class ModuleIdentityService:
    """Register, revise and read L1 module identities; store-write commands."""

    def __init__(self, store):
        self.store = store

    @staticmethod
    def _shape_hint(payload: Any, expected: set[str], prefix: str) -> str:
        if not isinstance(payload, Mapping):
            return f"{prefix}: expected an object with keys {', '.join(sorted(expected))}"
        missing = sorted(expected - set(payload))
        unexpected = sorted(set(payload) - expected)
        parts = []
        if missing:
            parts.append(f"missing: {', '.join(missing)}")
        if unexpected:
            parts.append(f"unexpected: {', '.join(unexpected)}")
        return f"{prefix} ({'; '.join(parts)})" if parts else prefix

    # -- payload validation ------------------------------------------------
    def _validated_body(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        expected = set(_FIELDS) | {"reason"}
        if not isinstance(payload, Mapping) or set(payload) != expected:
            raise KernelError(
                invalid_input(self._shape_hint(payload, expected, "module identity payload shape is invalid"))
            )
        module_id = payload["module_id"]
        if not isinstance(module_id, str) or not MODULE_ID.match(module_id):
            raise KernelError(invalid_input("module_id must match K-[A-Z0-9-]+"))
        baseline = _ref(payload["baseline_ref"], label="baseline_ref")
        row = self.store.get_revision(ObjectRef.from_dict(baseline))
        if row is None:
            raise KernelError(reference_not_found("baseline_ref does not resolve in this store"))
        baseline["digest"] = row["digest"]
        body = {
            "module_id": module_id,
            "scope_root": _scope_root(payload["scope_root"]),
            "baseline_ref": baseline,
            "requirement_refs": _ref_list(payload["requirement_refs"], label="requirement_refs"),
            "acceptance_refs": _ref_list(payload["acceptance_refs"], label="acceptance_refs"),
            "source_entries": _source_entries(payload["source_entries"]),
            "declared_depends_on": self._id_list(payload["declared_depends_on"]),
            "reason": payload["reason"],
        }
        for name, refs in (("requirement_refs", body["requirement_refs"]), ("acceptance_refs", body["acceptance_refs"])):
            for ref in refs:
                if self.store.get_revision(ObjectRef.from_dict(ref)) is None:
                    raise KernelError(
                        reference_not_found(f"{name} entry does not resolve in this store")
                    )
        return body

    @staticmethod
    def _id_list(value: Any) -> list[str]:
        if not isinstance(value, list) or any(not isinstance(i, str) or not MODULE_ID.match(i) for i in value):
            raise KernelError(invalid_input("declared_depends_on must be module ids"))
        if len(value) != len(set(value)):
            raise KernelError(invalid_input("declared_depends_on contains duplicates"))
        return list(value)

    # -- commands ----------------------------------------------------------
    def _commit_revision(
        self,
        ctx: CommandContext,
        *,
        command: str,
        audit_event: str,
        body: Mapping[str, Any],
        expected_version: str,
    ) -> Any:
        def write(h):
            ref = h.records.append_revision(
                OBJECT_TYPE, body["module_id"], {"schema_version": SCHEMA, **body}, SCHEMA
            )
            h.records.publish_head(ref, "current", expected_version)
            h.outcome.object_refs = (ref,)
            h.audit(audit_event, object_refs=[ref.to_dict()])

        return UnitOfWork(self.store, ctx, command).execute(write)

    def register(self, ctx: CommandContext, payload: Mapping[str, Any]) -> Any:
        require_scope(self.store, ctx.scope, "module.register")
        body = self._validated_body(payload)
        if self.store.get_head(OBJECT_TYPE, body["module_id"], "current") is not None:
            raise KernelError(invalid_input("module identity already exists; use revise"))
        return self._commit_revision(
            ctx,
            command="module.register",
            audit_event="module.identity_registered",
            body=body,
            expected_version="0",
        )

    def revise(self, ctx: CommandContext, payload: Mapping[str, Any]) -> Any:
        require_scope(self.store, ctx.scope, "module.register")
        expected = set(_FIELDS) | {"reason", "expected_head_version"}
        if not isinstance(payload, Mapping) or set(payload) != expected:
            raise KernelError(
                invalid_input(self._shape_hint(payload, expected, "module revise payload shape is invalid"))
            )
        body = self._validated_body({k: v for k, v in payload.items() if k != "expected_head_version"})
        head = self.store.get_head(OBJECT_TYPE, body["module_id"], "current")
        if head is None:
            raise KernelError(reference_not_found("module identity does not exist"))
        actual_version = str(head["head_version"])
        if actual_version != str(payload["expected_head_version"]):
            raise KernelError(
                stale_revision(
                    f"expected module head {payload['expected_head_version']}, actual {actual_version}"
                )
            )
        return self._commit_revision(
            ctx,
            command="module.revise",
            audit_event="module.identity_revised",
            body=body,
            expected_version=actual_version,
        )

    # -- reads (used by the v1.1 query surface) ----------------------------
    def describe(self, module_id: str, *, as_of_seq: int | None = None) -> dict[str, Any]:
        if not isinstance(module_id, str) or not MODULE_ID.match(module_id):
            raise KernelError(invalid_input("module_id must match K-[A-Z0-9-]+"))
        head = self.store.get_head(OBJECT_TYPE, module_id, "current", as_of_seq=as_of_seq)
        if head is None:
            raise KernelError(reference_not_found(f"module identity {module_id} is not registered"))
        row = self.store.get_revision(
            ObjectRef(self.store.project_id, OBJECT_TYPE, module_id, head["revision_id"]),
            as_of_seq=as_of_seq,
        )
        if row is None:
            raise KernelError(reference_not_found(f"module identity {module_id} is not registered"))
        return {
            "module_id": module_id,
            "head": {"revision_id": head["revision_id"], "head_version": str(head["head_version"])},
            "identity": row["payload"],
            "identity_digest": row["digest"],
        }

    def baseline_as_of(self, module_id: str, as_of_seq: int) -> dict[str, Any]:
        """Read the module identity as it was at ``as_of_seq`` (history read)."""
        from ..data.store.records import Records

        records = Records(self.store.conn, self.store.project_id, 0, "read", "read")
        row = records.read(OBJECT_TYPE, module_id, as_of_seq=as_of_seq, pointer_name="current")
        return {"module_id": module_id, "as_of_seq": as_of_seq, "identity": row["payload"], "identity_digest": row["digest"]}

    # -- scope validation (declaration-only; nothing enforces this yet) ----
    @staticmethod
    def assert_within_scope(identity: Mapping[str, Any], path: str, object_type: str | None = None) -> True:
        """Raise ``permission_denied`` unless path/object_type is in the declared scope.

        Declaration-only check per fix-plan R1 ("先只做声明与校验，不做强制隔离"):
        no write path calls this yet; enforcement is a separate decision.
        """
        return ModuleScope.from_mapping(identity.get("scope_root")).enforce(path, object_type)


def baseline_digest(identity: Mapping[str, Any]) -> str:
    """The pinned L0 digest recorded at register/revise time (not recomputed)."""
    return str((identity.get("baseline_ref") or {}).get("digest", ""))


__all__ = [
    "MODULE_ID",
    "ModuleIdentityService",
    "ModuleScope",
    "OBJECT_TYPE",
    "SCHEMA",
    "baseline_digest",
    "sha256_digest",
]
