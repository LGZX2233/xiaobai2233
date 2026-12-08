"""Declarative module dependency and combination-lock descriptions.

This module is deliberately pure.  It validates caller-owned descriptions and
returns reviewable status; it never installs, migrates, restores, hot-swaps or
adopts a package.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Mapping

from .compatibility import (
    STATUSES,
    _dependency_list,
    _digest,
    _identifier,
    _only,
    _semver,
    _text,
)

CANDIDATE_SCHEMA_VERSION = "module_candidate.v1"
COMBINATION_SCHEMA_VERSION = "module_combination.v1"
_OBSERVATION_STATES = frozenset(
    {"not_required", "verified_success", "verified_failure", "pending", "unknown"}
)
_ADOPTION_STATES = frozenset(
    {"not_proposed", "proposed", "approved", "rejected", "retained", "unknown"}
)


def _state(value: Any, allowed: frozenset[str], label: str) -> None:
    if not isinstance(value, str) or value not in allowed:
        raise ValueError(f"{label} is invalid")


def _pins(value: Any, label: str) -> tuple[tuple[str, str, str, str], ...]:
    if not isinstance(value, tuple) or any(
        not isinstance(item, tuple) or len(item) != 4 for item in value
    ):
        raise ValueError(f"{label} must be a tuple of exact pins")
    return _dependency_list(
        [dict(zip(("module_id", "package_id", "version", "digest"), item)) for item in value],
        label,
    )


@dataclass(frozen=True)
class VersionedReference:
    """An exact description, not verification of the referenced content."""

    object_id: str
    version: str
    digest: str

    def __post_init__(self) -> None:
        _identifier(self.object_id, "reference.object_id")
        _text(self.version, "reference.version")
        _digest(self.digest, "reference.digest")

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> VersionedReference:
        if not isinstance(value, Mapping):
            raise ValueError("reference must be an object")
        _only(value, {"object_id", "version", "digest"}, "reference")
        return cls(value.get("object_id"), value.get("version"), value.get("digest"))

    def to_dict(self) -> dict[str, str]:
        return {"object_id": self.object_id, "version": self.version, "digest": self.digest}


def _reference(value: Any) -> VersionedReference | None:
    if value is None or isinstance(value, VersionedReference):
        return value
    return VersionedReference.from_dict(value)


def _reference_list(value: Any, label: str) -> tuple[VersionedReference, ...]:
    if not isinstance(value, list):
        raise ValueError(f"{label} must be an array")
    references = tuple(VersionedReference.from_dict(item) for item in value)
    return references


def _text_list(value: Any, label: str, *, identifiers: bool = False) -> tuple[str, ...]:
    if not isinstance(value, list):
        raise ValueError(f"{label} must be an array")
    entries = tuple(value)
    for index, entry in enumerate(entries):
        if identifiers:
            _identifier(entry, f"{label}[{index}]")
        else:
            _text(entry, f"{label}[{index}]")
    if len(set(entries)) != len(entries):
        raise ValueError(f"{label} contains duplicates")
    return entries


def _optional_pin(value: Any, label: str) -> tuple[str, str, str, str] | None:
    if value is None:
        return None
    if not isinstance(value, Mapping):
        raise ValueError(f"{label} must be an exact pin object")
    return _dependency_list([value], label)[0]


@dataclass(frozen=True)
class HardDependency:
    module_id: str
    depends_on: str

    def __post_init__(self) -> None:
        _identifier(self.module_id, "dependency.module_id")
        _identifier(self.depends_on, "dependency.depends_on")

    def to_dict(self) -> dict[str, str]:
        return {"module_id": self.module_id, "depends_on": self.depends_on}


@dataclass(frozen=True)
class DependencyGraphAssessment:
    status: str
    cycles: tuple[tuple[str, ...], ...]
    reasons: tuple[str, ...]

    def __post_init__(self) -> None:
        if self.status not in STATUSES:
            raise ValueError("unknown dependency graph status")
        if not self.reasons:
            raise ValueError("dependency graph reasons are required")

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "cycles": [list(cycle) for cycle in self.cycles],
            "reasons": list(self.reasons),
        }


def validate_hard_dependency_graph(
    edges: Iterable[HardDependency | Mapping[str, Any]] | None,
    *,
    complete: bool = True,
    forbidden_directions: Iterable[HardDependency | Mapping[str, Any]] | None = (),
) -> DependencyGraphAssessment:
    """Validate consumer -> provider edges; runtime/build union must be acyclic.

    A caller may declare forbidden directions explicitly. No layer or edge is
    inferred from navigation, method, traceability or documentation relations.
    ``complete=False`` and explicit ``forbidden_directions=None`` keep missing
    evidence unknown without hiding known cycles or conflicts.
    """

    if not isinstance(complete, bool):
        raise ValueError("graph.complete must be boolean")
    if edges is None:
        return DependencyGraphAssessment("unknown", (), ("hard dependency graph is missing",))
    forbidden: set[tuple[str, str]] = set()
    for raw in () if forbidden_directions is None else forbidden_directions:
        if isinstance(raw, Mapping):
            _only(raw, {"module_id", "depends_on"}, "forbidden direction")
            raw = HardDependency(raw.get("module_id"), raw.get("depends_on"))
        if not isinstance(raw, HardDependency):
            raise ValueError("forbidden direction must be a hard dependency")
        forbidden.add((raw.module_id, raw.depends_on))
    adjacency: dict[str, list[str]] = {}
    seen: set[tuple[str, str]] = set()
    conflicts: list[str] = []
    incomplete = not complete
    for index, raw in enumerate(edges):
        if isinstance(raw, HardDependency):
            edge = raw
        elif isinstance(raw, Mapping):
            _only(raw, {"module_id", "depends_on"}, f"hard_dependencies[{index}]")
            if "module_id" not in raw or "depends_on" not in raw:
                # Validate any supplied endpoint, even on an incomplete edge.
                for field in ("module_id", "depends_on"):
                    if field in raw:
                        _identifier(raw[field], field)
                incomplete = True
                continue
            edge = HardDependency(raw["module_id"], raw["depends_on"])
        else:
            raise ValueError(f"hard_dependencies[{index}] must be an object")
        key = (edge.module_id, edge.depends_on)
        if key in seen:
            conflicts.append(f"duplicate hard dependency {edge.module_id!r} -> {edge.depends_on!r}")
            continue
        seen.add(key)
        if key in forbidden:
            conflicts.append(
                f"forbidden hard dependency direction: {edge.module_id} -> {edge.depends_on}"
            )
        adjacency.setdefault(edge.module_id, []).append(edge.depends_on)
        adjacency.setdefault(edge.depends_on, [])

    # Iterative DFS keeps long, valid dependency chains independent of Python's
    # recursion limit. Sorted traversal makes diagnostics independent of input order.
    colors: dict[str, int] = {}
    cycles: list[tuple[str, ...]] = []
    for root in sorted(adjacency):
        if colors.get(root, 0):
            continue
        path = [root]
        positions = {root: 0}
        colors[root] = 1
        stack = [iter(sorted(adjacency[root]))]
        while stack:
            child = next(stack[-1], None)
            if child is None:
                colors[path[-1]] = 2
                positions.pop(path.pop())
                stack.pop()
            elif colors.get(child, 0) == 1:
                cycles.append(tuple(path[positions[child] :] + [child]))
            elif not colors.get(child, 0):
                colors[child] = 1
                positions[child] = len(path)
                path.append(child)
                stack.append(iter(sorted(adjacency[child])))
    conflicts.extend("hard dependency cycle: " + " -> ".join(cycle) for cycle in cycles)
    if conflicts:
        return DependencyGraphAssessment("incompatible", tuple(cycles), tuple(conflicts))
    if incomplete:
        return DependencyGraphAssessment("unknown", (), ("hard dependency graph is incomplete",))
    if forbidden_directions is None:
        return DependencyGraphAssessment("unknown", (), ("prohibited directions are undefined",))
    return DependencyGraphAssessment("compatible", (), ("hard dependency graph is acyclic",))


@dataclass(frozen=True)
class ModulePackageCandidate:
    package_id: str
    module_id: str
    version: str
    digest: str
    interface_digest: str
    dependencies: tuple[tuple[str, str, str, str], ...]
    source_baseline: VersionedReference
    creation_source: VersionedReference
    applicable_hosts: tuple[str, ...]
    required_capabilities: tuple[str, ...]
    compatibility_status: str
    compatibility_evidence: VersionedReference | None
    migration_status: str
    migration_plan: VersionedReference | None
    migration_evidence: VersionedReference | None
    recovery_status: str
    recovery_evidence: VersionedReference | None
    adoption_status: str
    adoption_decision: VersionedReference | None
    data_schema: VersionedReference | None = None
    data_schema_status: str = "unknown"
    data_schema_evidence: VersionedReference | None = None
    deployment_status: str = "unknown"
    deployment_evidence: VersionedReference | None = None
    acceptance_evidence: tuple[VersionedReference, ...] = ()
    security_evidence: tuple[VersionedReference, ...] = ()
    fallback_target: tuple[str, str, str, str] | None = None

    def __post_init__(self) -> None:
        _identifier(self.package_id, "candidate.package_id")
        _identifier(self.module_id, "candidate.module_id")
        _semver(self.version, "candidate.version")
        _digest(self.digest, "candidate.digest")
        _digest(self.interface_digest, "candidate.interface_digest")
        _state(self.compatibility_status, STATUSES, "candidate.compatibility_status")
        _state(self.migration_status, _OBSERVATION_STATES, "candidate.migration_status")
        _state(self.recovery_status, _OBSERVATION_STATES, "candidate.recovery_status")
        _state(self.adoption_status, _ADOPTION_STATES, "candidate.adoption_status")
        _pins(self.dependencies, "candidate.dependencies")
        if not isinstance(self.source_baseline, VersionedReference):
            raise ValueError("candidate.source_baseline must be an exact versioned reference")
        if not isinstance(self.creation_source, VersionedReference):
            raise ValueError("candidate.creation_source must be an exact versioned reference")
        for label, entries in (
            ("applicable_hosts", self.applicable_hosts),
            ("required_capabilities", self.required_capabilities),
        ):
            if not isinstance(entries, tuple) or any(
                not isinstance(value, str) for value in entries
            ):
                raise ValueError(f"candidate.{label} must be a tuple of text values")
            for index, value in enumerate(entries):
                if label == "applicable_hosts":
                    _identifier(value, f"candidate.{label}[{index}]")
                else:
                    _text(value, f"candidate.{label}[{index}]")
            if len(set(entries)) != len(entries):
                raise ValueError(f"candidate.{label} contains duplicates")
        if self.migration_status in {"verified_success", "verified_failure"} and (
            self.migration_plan is None
        ):
            raise ValueError("verified migration status requires a migration plan")
        if self.migration_status == "not_required" and self.migration_plan is not None:
            raise ValueError(
                "candidate.migration_plan must be absent when migration is not_required"
            )
        if self.migration_plan is not None and not isinstance(
            self.migration_plan, VersionedReference
        ):
            raise ValueError("candidate.migration_plan must be an exact versioned reference")
        for status, evidence, label in (
            (self.compatibility_status, self.compatibility_evidence, "compatibility"),
            (self.migration_status, self.migration_evidence, "migration"),
            (self.recovery_status, self.recovery_evidence, "recovery"),
        ):
            if evidence is not None and not isinstance(evidence, VersionedReference):
                raise ValueError(f"candidate.{label}_evidence must be an exact versioned reference")
            verified = status not in {"unknown", "pending", "not_required"}
            if verified != (evidence is not None):
                raise ValueError(f"candidate.{label}_evidence must match its verified status")
        if self.adoption_decision is not None and not isinstance(
            self.adoption_decision, VersionedReference
        ):
            raise ValueError("candidate.adoption_decision must be an exact versioned reference")
        if (self.adoption_status in {"approved", "rejected"}) != (
            self.adoption_decision is not None
        ):
            raise ValueError("candidate.adoption_decision must match its decided adoption state")
        if self.data_schema is not None and not isinstance(self.data_schema, VersionedReference):
            raise ValueError("candidate.data_schema must be an exact versioned reference")
        _state(self.data_schema_status, _OBSERVATION_STATES, "candidate.data_schema_status")
        if self.data_schema_status == "verified_success" and self.data_schema is None:
            raise ValueError("candidate.data_schema is required when schema status is verified")
        if self.data_schema_status == "not_required" and self.data_schema is not None:
            raise ValueError("candidate.data_schema must be absent when schema is not_required")
        for evidence, label in (
            (self.data_schema_evidence, "data_schema"),
            (self.deployment_evidence, "deployment"),
        ):
            if evidence is not None and not isinstance(evidence, VersionedReference):
                raise ValueError(f"candidate.{label}_evidence must be an exact versioned reference")
        for field, label in (
            (self.acceptance_evidence, "acceptance_evidence"),
            (self.security_evidence, "security_evidence"),
        ):
            if not isinstance(field, tuple) or any(
                not isinstance(item, VersionedReference) for item in field
            ):
                raise ValueError(f"candidate.{label} must contain exact versioned references")
        if self.fallback_target is not None:
            _pins((self.fallback_target,), "candidate.fallback_target")
        if self.data_schema_status in {"verified_success", "verified_failure"} and (
            self.data_schema is None or self.data_schema_evidence is None
        ):
            raise ValueError("verified data schema status requires schema and evidence references")
        if self.data_schema_status == "not_required" and self.data_schema_evidence is not None:
            raise ValueError("data schema evidence must be absent when schema is not_required")
        _state(self.deployment_status, _OBSERVATION_STATES, "candidate.deployment_status")
        if self.deployment_status in {"verified_success", "verified_failure"} and (
            self.deployment_evidence is None
        ):
            raise ValueError("verified deployment status requires evidence")
        if self.deployment_status == "not_required" and self.deployment_evidence is not None:
            raise ValueError("deployment evidence must be absent when deployment is not_required")

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "ModulePackageCandidate":
        if not isinstance(value, Mapping):
            raise ValueError("candidate must be an object")
        _only(
            value,
            {
                "schema_version",
                "package_id",
                "module_id",
                "version",
                "digest",
                "interface_digest",
                "dependencies",
                "source_baseline",
                "creation_source",
                "applicable_hosts",
                "required_capabilities",
                "compatibility_status",
                "compatibility_evidence",
                "migration_status",
                "migration_plan",
                "migration_evidence",
                "recovery_status",
                "recovery_evidence",
                "adoption_status",
                "adoption_decision",
                "data_schema",
                "data_schema_status",
                "data_schema_evidence",
                "deployment_status",
                "deployment_evidence",
                "acceptance_evidence",
                "security_evidence",
                "fallback_target",
            },
            "candidate",
        )
        if value.get("schema_version") != CANDIDATE_SCHEMA_VERSION:
            raise ValueError("unsupported candidate schema_version")
        return cls(
            _identifier(value.get("package_id"), "candidate.package_id"),
            _identifier(value.get("module_id"), "candidate.module_id"),
            _semver(value.get("version"), "candidate.version"),
            _digest(value.get("digest"), "candidate.digest"),
            _digest(value.get("interface_digest"), "candidate.interface_digest"),
            _dependency_list(value.get("dependencies"), "candidate.dependencies"),
            _reference(value.get("source_baseline")),
            _reference(value.get("creation_source")),
            _text_list(
                value.get("applicable_hosts", []), "candidate.applicable_hosts", identifiers=True
            ),
            _text_list(value.get("required_capabilities", []), "candidate.required_capabilities"),
            value.get("compatibility_status"),
            _reference(value.get("compatibility_evidence")),
            value.get("migration_status"),
            _reference(value.get("migration_plan")),
            _reference(value.get("migration_evidence")),
            value.get("recovery_status"),
            _reference(value.get("recovery_evidence")),
            value.get("adoption_status"),
            _reference(value.get("adoption_decision")),
            _reference(value.get("data_schema")),
            value.get("data_schema_status", "unknown"),
            _reference(value.get("data_schema_evidence")),
            value.get("deployment_status", "unknown"),
            _reference(value.get("deployment_evidence")),
            _reference_list(value.get("acceptance_evidence", []), "candidate.acceptance_evidence"),
            _reference_list(value.get("security_evidence", []), "candidate.security_evidence"),
            _optional_pin(value.get("fallback_target"), "candidate.fallback_target"),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": CANDIDATE_SCHEMA_VERSION,
            "package_id": self.package_id,
            "module_id": self.module_id,
            "version": self.version,
            "digest": self.digest,
            "interface_digest": self.interface_digest,
            "dependencies": [
                {"module_id": m, "package_id": p, "version": v, "digest": d}
                for m, p, v, d in self.dependencies
            ],
            "source_baseline": self.source_baseline.to_dict(),
            "creation_source": self.creation_source.to_dict(),
            "applicable_hosts": list(self.applicable_hosts),
            "required_capabilities": list(self.required_capabilities),
            "compatibility_status": self.compatibility_status,
            "compatibility_evidence": (
                self.compatibility_evidence.to_dict()
                if self.compatibility_evidence is not None
                else None
            ),
            "migration_status": self.migration_status,
            "migration_plan": self.migration_plan.to_dict()
            if self.migration_plan is not None
            else None,
            "migration_evidence": (
                self.migration_evidence.to_dict() if self.migration_evidence is not None else None
            ),
            "recovery_status": self.recovery_status,
            "recovery_evidence": (
                self.recovery_evidence.to_dict() if self.recovery_evidence is not None else None
            ),
            "adoption_status": self.adoption_status,
            "adoption_decision": (
                self.adoption_decision.to_dict() if self.adoption_decision is not None else None
            ),
            "data_schema": self.data_schema.to_dict() if self.data_schema is not None else None,
            "data_schema_status": self.data_schema_status,
            "data_schema_evidence": (
                self.data_schema_evidence.to_dict()
                if self.data_schema_evidence is not None
                else None
            ),
            "deployment_status": self.deployment_status,
            "deployment_evidence": (
                self.deployment_evidence.to_dict() if self.deployment_evidence is not None else None
            ),
            "acceptance_evidence": [item.to_dict() for item in self.acceptance_evidence],
            "security_evidence": [item.to_dict() for item in self.security_evidence],
            "fallback_target": (
                {
                    "module_id": self.fallback_target[0],
                    "package_id": self.fallback_target[1],
                    "version": self.fallback_target[2],
                    "digest": self.fallback_target[3],
                }
                if self.fallback_target is not None
                else None
            ),
        }


@dataclass(frozen=True)
class ProjectCombinationLock:
    project_id: str
    architecture_ref: VersionedReference
    requirements_ref: VersionedReference
    modules: tuple[tuple[str, str, str, str], ...]
    previous_combination: str | None = None
    integration_status: str = "unknown"
    integration_evidence: VersionedReference | None = None
    previous_modules: tuple[tuple[str, str, str, str], ...] = ()
    adoption_status: str = "not_proposed"
    adoption_decision: VersionedReference | None = None

    def __post_init__(self) -> None:
        _identifier(self.project_id, "lock.project_id")
        if not isinstance(self.architecture_ref, VersionedReference):
            raise ValueError("lock.architecture_ref must be an exact versioned reference")
        if not isinstance(self.requirements_ref, VersionedReference):
            raise ValueError("lock.requirements_ref must be an exact versioned reference")
        if not self.modules:
            raise ValueError("lock.modules must not be empty")
        _pins(self.modules, "lock.modules")
        _pins(self.previous_modules, "lock.previous_modules")
        if self.previous_combination is not None:
            _digest(self.previous_combination, "lock.previous_combination")
            if not self.previous_modules:
                raise ValueError(
                    "lock.previous_modules are required when preserving a prior combination"
                )
        elif self.previous_modules:
            raise ValueError(
                "lock.previous_combination is required when prior modules are supplied"
            )
        _state(self.integration_status, _OBSERVATION_STATES, "lock.integration_status")
        if self.integration_evidence is not None and not isinstance(
            self.integration_evidence, VersionedReference
        ):
            raise ValueError("lock.integration_evidence must be an exact versioned reference")
        verified_integration = self.integration_status in {"verified_success", "verified_failure"}
        if verified_integration != (self.integration_evidence is not None):
            raise ValueError("lock.integration_evidence must match its verified status")
        _state(self.adoption_status, _ADOPTION_STATES, "lock.adoption_status")
        if self.adoption_decision is not None and not isinstance(
            self.adoption_decision, VersionedReference
        ):
            raise ValueError("lock.adoption_decision must be an exact versioned reference")
        if (self.adoption_status in {"approved", "rejected"}) != (
            self.adoption_decision is not None
        ):
            raise ValueError("lock.adoption_decision must match its decided adoption state")

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "ProjectCombinationLock":
        if not isinstance(value, Mapping):
            raise ValueError("combination lock must be an object")
        _only(
            value,
            {
                "schema_version",
                "project_id",
                "architecture_ref",
                "requirements_ref",
                "modules",
                "previous_combination",
                "integration_status",
                "integration_evidence",
                "previous_modules",
                "adoption_status",
                "adoption_decision",
            },
            "combination lock",
        )
        if value.get("schema_version") != COMBINATION_SCHEMA_VERSION:
            raise ValueError("unsupported combination lock schema_version")
        modules = _dependency_list(value.get("modules"), "lock.modules")
        if not modules:
            raise ValueError("lock.modules must not be empty")
        return cls(
            _identifier(value.get("project_id"), "lock.project_id"),
            _reference(value.get("architecture_ref")),
            _reference(value.get("requirements_ref")),
            modules,
            value.get("previous_combination"),
            value.get("integration_status", "unknown"),
            _reference(value.get("integration_evidence")),
            _dependency_list(value.get("previous_modules", []), "lock.previous_modules"),
            value.get("adoption_status", "not_proposed"),
            _reference(value.get("adoption_decision")),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": COMBINATION_SCHEMA_VERSION,
            "project_id": self.project_id,
            "architecture_ref": self.architecture_ref.to_dict(),
            "requirements_ref": self.requirements_ref.to_dict(),
            "modules": [
                {"module_id": m, "package_id": p, "version": v, "digest": d}
                for m, p, v, d in self.modules
            ],
            "previous_combination": self.previous_combination,
            "integration_status": self.integration_status,
            "integration_evidence": (
                self.integration_evidence.to_dict()
                if self.integration_evidence is not None
                else None
            ),
            "previous_modules": [
                {"module_id": m, "package_id": p, "version": v, "digest": d}
                for m, p, v, d in self.previous_modules
            ],
            "adoption_status": self.adoption_status,
            "adoption_decision": (
                self.adoption_decision.to_dict() if self.adoption_decision is not None else None
            ),
        }


@dataclass(frozen=True)
class ProjectCombinationAssessment:
    status: str
    retain_previous: bool
    retained_combination: str | None
    retained_modules: tuple[tuple[str, str, str, str], ...]
    reasons: tuple[str, ...]
    graph: DependencyGraphAssessment

    def __post_init__(self) -> None:
        if self.status not in STATUSES:
            raise ValueError("unknown combination status")
        if not self.reasons:
            raise ValueError("combination reasons are required")
        if self.retain_previous != (self.retained_combination is not None):
            raise ValueError("retained combination state is inconsistent")
        _pins(self.retained_modules, "assessment.retained_modules")
        if self.retain_previous and not self.retained_modules:
            raise ValueError("retained module pins are required")

    def to_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "retain_previous": self.retain_previous,
            "retained_combination": self.retained_combination,
            "retained_modules": [
                {"module_id": m, "package_id": p, "version": v, "digest": d}
                for m, p, v, d in self.retained_modules
            ],
            "reasons": list(self.reasons),
            "graph": self.graph.to_dict(),
        }


def assess_project_combination(
    candidates: Iterable[ModulePackageCandidate | Mapping[str, Any]],
    lock: ProjectCombinationLock | Mapping[str, Any],
    hard_dependencies: Iterable[HardDependency | Mapping[str, Any]] | None = None,
    *,
    graph_complete: bool = True,
    forbidden_directions: Iterable[HardDependency | Mapping[str, Any]] = (),
) -> ProjectCombinationAssessment:
    candidate_list = [
        item if isinstance(item, ModulePackageCandidate) else ModulePackageCandidate.from_dict(item)
        for item in candidates
    ]
    lock_value = (
        lock if isinstance(lock, ProjectCombinationLock) else ProjectCombinationLock.from_dict(lock)
    )
    if not candidate_list:
        raise ValueError("at least one candidate is required")
    by_module = {candidate.module_id: candidate for candidate in candidate_list}
    reasons: list[str] = []
    if len(by_module) != len(candidate_list):
        reasons.append("combination contains duplicate module candidates")
    lock_modules = {item[0]: item for item in lock_value.modules}
    if set(lock_modules) != set(by_module):
        reasons.append("combination lock modules do not match candidate modules")
    for module_id, candidate in by_module.items():
        locked = lock_modules.get(module_id)
        if locked is not None and locked[1:] != (
            candidate.package_id,
            candidate.version,
            candidate.digest,
        ):
            reasons.append(f"combination lock pin mismatch for {module_id!r}")
        for dependency in candidate.dependencies:
            dependency_pin = lock_modules.get(dependency[0])
            if dependency_pin is None or dependency_pin != dependency:
                reasons.append(
                    f"combination dependency pin mismatch for {module_id!r} -> {dependency[0]!r}"
                )
        if candidate.compatibility_status == "incompatible":
            reasons.append(f"candidate {module_id!r} is incompatible")
        elif candidate.compatibility_status == "unknown":
            reasons.append(f"candidate {module_id!r} compatibility is unknown")
        if candidate.migration_status == "verified_failure":
            reasons.append(f"candidate {module_id!r} migration failed")
        elif candidate.migration_status in {"pending", "unknown"}:
            reasons.append(f"candidate {module_id!r} migration is {candidate.migration_status}")
        if candidate.recovery_status == "verified_failure":
            reasons.append(f"candidate {module_id!r} recovery failed")
        elif candidate.recovery_status in {"pending", "unknown"}:
            reasons.append(f"candidate {module_id!r} recovery is {candidate.recovery_status}")
        if candidate.data_schema_status == "verified_failure":
            reasons.append(f"candidate {module_id!r} data schema check failed")
        elif candidate.data_schema_status in {"pending", "unknown"}:
            reasons.append(
                f"candidate {module_id!r} data schema status is {candidate.data_schema_status}"
            )
        if candidate.deployment_status == "verified_failure":
            reasons.append(f"candidate {module_id!r} deployment failed")
        elif candidate.deployment_status in {"pending", "unknown"}:
            reasons.append(f"candidate {module_id!r} deployment is {candidate.deployment_status}")
        if candidate.data_schema_status == "verified_failure":
            reasons.append(f"candidate {module_id!r} data schema check failed")
        elif candidate.data_schema_status in {"pending", "unknown"}:
            reasons.append(
                f"candidate {module_id!r} data schema status is {candidate.data_schema_status}"
            )
    if lock_value.integration_status == "verified_failure":
        reasons.append("project combination integration failed")
    elif lock_value.integration_status in {"pending", "unknown"}:
        reasons.append(f"project combination integration is {lock_value.integration_status}")
    candidate_edges = [
        HardDependency(candidate.module_id, dependency[0])
        for candidate in candidate_list
        for dependency in candidate.dependencies
    ]
    explicit_edges = list(hard_dependencies) if hard_dependencies is not None else []
    explicit_assessment = (
        validate_hard_dependency_graph(
            explicit_edges,
            complete=graph_complete,
            forbidden_directions=forbidden_directions,
        )
        if hard_dependencies is not None
        else None
    )
    for index, edge in enumerate(explicit_edges):
        if isinstance(edge, HardDependency):
            candidate_edges.append(edge)
        elif isinstance(edge, Mapping):
            _only(edge, {"module_id", "depends_on"}, f"hard_dependencies[{index}]")
            if "module_id" in edge and "depends_on" in edge:
                candidate_edges.append(HardDependency(edge["module_id"], edge["depends_on"]))
        else:
            raise ValueError(f"hard_dependencies[{index}] must be an object")
    # A candidate pin and the graph projection may describe the same edge;
    # deduplicate their union while the standalone graph API still reports
    # duplicate declarations as a conflict.
    unique_edges = list(
        {(edge.module_id, edge.depends_on): edge for edge in candidate_edges}.values()
    )
    graph = validate_hard_dependency_graph(
        unique_edges,
        complete=graph_complete,
        forbidden_directions=forbidden_directions,
    )
    if explicit_assessment is not None:
        if explicit_assessment.status == "incompatible" and graph.status != "incompatible":
            graph = DependencyGraphAssessment(
                "incompatible", graph.cycles, explicit_assessment.reasons
            )
        elif explicit_assessment.status == "unknown" and graph.status == "compatible":
            graph = explicit_assessment
    reasons.extend(graph.reasons if graph.status != "compatible" else ())
    if reasons:
        status = (
            "incompatible"
            if any(
                term in reason
                for reason in reasons
                for term in (
                    "failed",
                    "incompatible",
                    "mismatch",
                    "cycle",
                    "duplicate",
                    "forbidden",
                )
            )
            else "unknown"
        )
        return ProjectCombinationAssessment(
            status,
            bool(lock_value.previous_combination),
            lock_value.previous_combination,
            lock_value.previous_modules,
            tuple(reasons),
            graph,
        )
    return ProjectCombinationAssessment(
        "compatible",
        bool(lock_value.previous_combination),
        lock_value.previous_combination,
        lock_value.previous_modules,
        (
            "technical evidence is compatible; adoption remains a separate recorded state",
            "previous combination pin remains unchanged pending explicit adoption",
        )
        if lock_value.previous_combination
        else (
            "technical evidence is compatible; adoption remains a separate recorded state",
            "no previous combination was supplied",
        ),
        graph,
    )


__all__ = [
    "DependencyGraphAssessment",
    "HardDependency",
    "ModulePackageCandidate",
    "ProjectCombinationAssessment",
    "ProjectCombinationLock",
    "VersionedReference",
    "assess_project_combination",
    "validate_hard_dependency_graph",
]
