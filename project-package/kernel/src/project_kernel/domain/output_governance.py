"""Pure output declarations, manifests, and cleanup decisions.

These types describe host-collected output. They do not enforce filesystem
access while a provider is running and are not an OS sandbox.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import PurePosixPath
from typing import Any, Iterable, Mapping

from ..contracts import sha256_digest

_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
_DISPOSITIONS = frozenset({"adopted", "unadopted", "failed", "temporary", "unowned"})


def _nonnegative(value: int, name: str) -> None:
    if type(value) is not int or value < 0:
        raise ValueError(f"{name} must be a non-negative integer")


def validate_output_path(value: str) -> str:
    """Return a canonical relative POSIX path suitable for an output declaration."""
    if not isinstance(value, str) or not value or "\\" in value or "\x00" in value:
        raise ValueError("output path must be a non-empty POSIX relative path")
    path = PurePosixPath(value)
    parts = value.split("/")
    if (
        path.is_absolute()
        or any(":" in part for part in parts)
        or any(part in {"", ".", ".."} for part in parts)
        or parts[0] == ".kernel-quarantine"
        or str(path) != value
    ):
        raise ValueError(f"unsafe or non-canonical output path {value!r}")
    return value


@dataclass(frozen=True)
class OutputDeclaration:
    kind: str
    relative_path: str
    retention_days: int | None = None
    max_bytes: int | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.kind, str) or not self.kind.strip():
            raise ValueError("output kind is required")
        validate_output_path(self.relative_path)
        if self.retention_days is not None:
            _nonnegative(self.retention_days, "retention_days")
        if self.max_bytes is not None:
            _nonnegative(self.max_bytes, "max_bytes")

    def to_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "relative_path": self.relative_path,
            "retention_days": self.retention_days,
            "max_bytes": self.max_bytes,
        }


@dataclass(frozen=True)
class OutputBudget:
    max_files: int
    max_total_bytes: int

    def __post_init__(self) -> None:
        _nonnegative(self.max_files, "max_files")
        _nonnegative(self.max_total_bytes, "max_total_bytes")

    def to_dict(self) -> dict[str, int]:
        return {"max_files": self.max_files, "max_total_bytes": self.max_total_bytes}


@dataclass(frozen=True)
class OutputPolicy:
    declarations: tuple[OutputDeclaration, ...]
    budget: OutputBudget

    def __post_init__(self) -> None:
        paths = [item.relative_path for item in self.declarations]
        if len(paths) != len(set(paths)):
            raise ValueError("output declaration paths must be unique")

    def to_dict(self) -> dict[str, Any]:
        return {
            "declarations": [item.to_dict() for item in self.declarations],
            "budget": self.budget.to_dict(),
        }

    def digest(self) -> str:
        return sha256_digest(self.to_dict())

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "OutputPolicy":
        try:
            if set(value) != {"declarations", "budget"}:
                raise ValueError("output policy requires declarations and budget")
            declarations = value["declarations"]
            if not isinstance(declarations, (list, tuple)):
                raise ValueError("output declarations must be an array")
            return cls(
                tuple(OutputDeclaration(**item) for item in declarations),
                OutputBudget(**value["budget"]),
            )
        except (TypeError, KeyError) as exc:
            raise ValueError("invalid output policy") from exc


@dataclass(frozen=True)
class OutputEntry:
    entry_id: str
    attempt_ref: Mapping[str, Any]
    source_refs: tuple[Mapping[str, Any], ...]
    kind: str | None
    relative_path: str
    storage_path: str | None
    status: str
    size_bytes: int
    sha256: str | None
    reason: str | None
    retention_until: str | None

    def to_dict(self) -> dict[str, Any]:
        return {
            "entry_id": self.entry_id,
            "attempt_ref": dict(self.attempt_ref),
            "source_refs": [dict(ref) for ref in self.source_refs],
            "kind": self.kind,
            "relative_path": self.relative_path,
            "storage_path": self.storage_path,
            "status": self.status,
            "size_bytes": self.size_bytes,
            "sha256": self.sha256,
            "reason": self.reason,
            "retention_until": self.retention_until,
        }


@dataclass(frozen=True)
class OutputManifest:
    attempt_ref: Mapping[str, Any]
    source_refs: tuple[Mapping[str, Any], ...]
    policy: Mapping[str, Any]
    policy_digest: str
    captured_at: str
    entries: tuple[OutputEntry, ...]
    schema_version: str = "kernel.output_manifest.v1"

    def body(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "attempt_ref": dict(self.attempt_ref),
            "source_refs": [dict(ref) for ref in self.source_refs],
            "policy": dict(self.policy),
            "policy_digest": self.policy_digest,
            "captured_at": self.captured_at,
            "entries": [entry.to_dict() for entry in self.entries],
        }

    def digest(self) -> str:
        return sha256_digest(self.body())

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "OutputManifest":
        entries = tuple(
            OutputEntry(**{**item, "source_refs": tuple(item["source_refs"])})
            for item in value["entries"]
        )
        return cls(
            attempt_ref=value["attempt_ref"],
            source_refs=tuple(value["source_refs"]),
            policy=value["policy"],
            policy_digest=value["policy_digest"],
            captured_at=value["captured_at"],
            entries=entries,
        )


@dataclass(frozen=True)
class ReferenceIndex:
    entry_ids: frozenset[str] = frozenset()
    paths: frozenset[str] = frozenset()
    digests: frozenset[str] = frozenset()

    def references(self, entry: OutputEntry) -> bool:
        storage_path = self._path(entry.storage_path) if entry.storage_path is not None else None
        return (
            entry.entry_id in self.entry_ids
            or entry.relative_path in self.paths
            or (storage_path is not None and storage_path in self.paths)
            or (entry.sha256 is not None and entry.sha256 in self.digests)
        )

    def adopts(self, entry: OutputEntry) -> bool:
        """Return whether a record explicitly adopts this output entry.

        A digest or path reference protects bytes from cleanup, but it does not
        establish ownership of the output record. Only the immutable entry id
        is an explicit adoption signal.
        """
        return entry.entry_id in self.entry_ids

    @staticmethod
    def _path(value: str) -> str | None:
        try:
            return validate_output_path(value)
        except ValueError:
            return None

    @classmethod
    def scan(cls, records: Iterable[Any]) -> "ReferenceIndex":
        """Conservatively index explicit output IDs, relative paths, and SHA-256s.

        Callers should pass current task/project records that refer to outputs,
        excluding the output manifests being considered for cleanup.
        """
        entry_ids: set[str] = set()
        paths: set[str] = set()
        digests: set[str] = set()

        def visit(value: Any) -> None:
            if isinstance(value, Mapping):
                for key, child in value.items():
                    if key == "output_entry_ids" and isinstance(child, (list, tuple)):
                        entry_ids.update(item for item in child if isinstance(item, str))
                    elif key in {"entry_id", "output_entry_id"} and isinstance(child, str):
                        entry_ids.add(child)
                    elif key in {"relative_path", "output_path"} and isinstance(child, str):
                        try:
                            paths.add(validate_output_path(child))
                        except ValueError:
                            pass
                    elif key in {"sha256", "artifact_digest", "output_digest", "digest"}:
                        if isinstance(child, str) and _SHA256_RE.fullmatch(child):
                            digests.add(child)
                    visit(child)
            elif isinstance(value, (list, tuple)):
                for child in value:
                    visit(child)

        for record in records:
            visit(record)
        return cls(frozenset(entry_ids), frozenset(paths), frozenset(digests))


@dataclass(frozen=True)
class TaskOutputEntry:
    output: OutputEntry
    disposition: str
    protected: bool
    cleanup_eligible: bool
    reasons: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "output": self.output.to_dict(),
            "disposition": self.disposition,
            "protected": self.protected,
            "cleanup_eligible": self.cleanup_eligible,
            "reasons": list(self.reasons),
        }


@dataclass(frozen=True)
class TaskOutputManifest:
    task_ref: Mapping[str, Any]
    closed_at: str
    attempt_manifest_digests: tuple[str, ...]
    entries: tuple[TaskOutputEntry, ...]
    schema_version: str = "kernel.task_output_manifest.v1"

    def body(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "task_ref": dict(self.task_ref),
            "closed_at": self.closed_at,
            "attempt_manifest_digests": list(self.attempt_manifest_digests),
            "entries": [entry.to_dict() for entry in self.entries],
            "counts": {
                label: sum(item.disposition == label for item in self.entries)
                for label in sorted(_DISPOSITIONS)
            },
        }

    def digest(self) -> str:
        return sha256_digest(self.body())

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "TaskOutputManifest":
        entries = tuple(
            TaskOutputEntry(
                output=OutputEntry(
                    **{**item["output"], "source_refs": tuple(item["output"]["source_refs"])}
                ),
                disposition=item["disposition"],
                protected=item["protected"],
                cleanup_eligible=item["cleanup_eligible"],
                reasons=tuple(item["reasons"]),
            )
            for item in value["entries"]
        )
        return cls(
            value["task_ref"], value["closed_at"], tuple(value["attempt_manifest_digests"]), entries
        )


@dataclass(frozen=True)
class CleanupCandidate:
    attempt_id: str
    entry_id: str
    source_path: str
    quarantine_path: str
    sha256: str
    size_bytes: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "attempt_id": self.attempt_id,
            "entry_id": self.entry_id,
            "source_path": self.source_path,
            "quarantine_path": self.quarantine_path,
            "sha256": self.sha256,
            "size_bytes": self.size_bytes,
        }


@dataclass(frozen=True)
class CleanupPlan:
    task_manifest_digest: str
    planned_at: str
    candidates: tuple[CleanupCandidate, ...]
    schema_version: str = "kernel.output_cleanup_plan.v1"

    def body(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "task_manifest_digest": self.task_manifest_digest,
            "planned_at": self.planned_at,
            "candidates": [candidate.to_dict() for candidate in self.candidates],
            "mode": "dry_run_recoverable_quarantine",
        }

    def digest(self) -> str:
        return sha256_digest(self.body())
