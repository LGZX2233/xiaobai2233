"""Read-only bridge from architecture records to hard dependency checks.

The bridge wires two existing implementation-only libraries together and adds
no new capability of its own:

    modules/registry.json -> architecture_input.build_architecture_input()
        -> dependency_evolution.validate_hard_dependency_graph()

Topology is taken from ``depends_on`` only. ``related_to``, navigation parents
and prose never enter the graph, because the dependency validator documents
that no layer or edge is inferred from navigation, traceability or document
relations. The module reads repository records and never writes them; it does
not install, migrate, restore, hot-swap or adopt anything.

Two honesty rules shape the return value:

* A check whose evidence is absent reports ``unknown`` instead of passing.
* The forbidden-direction check reports ``undefined`` until the project defines
  the rule set; calling the validator with an empty rule set would return
  ``compatible``, which must never be read as "no forbidden edge exists".
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from ..semantic_records.dependency_evolution import (
    HardDependency,
    validate_hard_dependency_graph,
)
from .architecture_input import ArchitectureInputError, build_architecture_input

_MODULES_ROOT = PurePosixPath("project-package/docs/modules")
_REGISTRY_PATH = _MODULES_ROOT / "registry.json"
_MODULE_KIND = "module"
_CYCLE_PREFIX = "hard dependency cycle: "
_DUPLICATE_PREFIX = "duplicate hard dependency "
_FORBIDDEN_PREFIX = "forbidden hard dependency direction: "
_INCOMPLETE_REASON = "hard dependency graph is incomplete"
_ACYCLIC_REASON = "hard dependency graph is acyclic"

PASS = "pass"
FAIL = "fail"
UNKNOWN = "unknown"
UNDEFINED = "undefined"


class ArchitectureBridgeError(ValueError):
    """Repository architecture records cannot be read for the bridge."""


@dataclass(frozen=True)
class RegistryNode:
    """One node row of the module registry, read for evidence only."""

    node_id: str
    node_kind: str
    document: str
    depends_on: tuple[str, ...]
    related_to: tuple[str, ...]
    document_version: str | None = field(default=None, compare=False, repr=False)


def _read_bytes(root: Path, relative: PurePosixPath) -> bytes:
    target = root.joinpath(*relative.parts)
    try:
        return target.read_bytes()
    except OSError as exc:
        raise ArchitectureBridgeError(f"record file cannot be read: {relative.as_posix()}") from exc


def _id_list(value: Any, *, label: str) -> tuple[str, ...]:
    if not isinstance(value, list) or any(not isinstance(item, str) or not item for item in value):
        raise ArchitectureBridgeError(f"{label} must be an array of node identities")
    return tuple(value)


def read_registry_nodes(repo_root: str | Path) -> tuple[RegistryNode, ...]:
    """Return every node declared by the module registry, without writing."""

    root = Path(repo_root).resolve(strict=True)
    return parse_registry_nodes(_read_bytes(root, _REGISTRY_PATH))


def parse_registry_nodes(raw: bytes, *, require_dependencies: bool = False) -> tuple[RegistryNode, ...]:
    """Parse an existing registry snapshot, optionally requiring explicit edges."""
    try:
        registry = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ArchitectureBridgeError("module registry is not valid UTF-8 JSON") from exc
    if not isinstance(registry, Mapping) or not isinstance(registry.get("nodes"), list):
        raise ArchitectureBridgeError("module registry nodes are missing")
    nodes: list[RegistryNode] = []
    seen: set[str] = set()
    for index, entry in enumerate(registry["nodes"]):
        if not isinstance(entry, Mapping) or not isinstance(entry.get("node_id"), str):
            raise ArchitectureBridgeError(f"nodes[{index}] is not a node object")
        node_id = entry["node_id"]
        label = f"nodes[{index}] ({node_id})"
        if not isinstance(entry.get("node_kind"), str) or not isinstance(entry.get("document"), str):
            raise ArchitectureBridgeError(f"{label} lacks kind or document")
        if node_id in seen:
            raise ArchitectureBridgeError(f"{label} repeats a node identity")
        seen.add(node_id)
        document_version = entry.get("document_version")
        nodes.append(
            RegistryNode(
                node_id=node_id,
                node_kind=entry["node_kind"],
                document=entry["document"],
                depends_on=_id_list(
                    entry.get("depends_on", None if require_dependencies else []),
                    label=f"{label}.depends_on",
                ),
                related_to=_id_list(entry.get("related_to", []), label=f"{label}.related_to"),
                document_version=document_version if isinstance(document_version, str) else None,
            )
        )
    return tuple(nodes)


def project_hard_dependencies(
    nodes: Iterable[RegistryNode],
) -> tuple[HardDependency, ...]:
    """Project consumer -> provider ``depends_on`` statements onto graph edges."""

    edges = [
        HardDependency(node.node_id, target)
        for node in sorted(nodes, key=lambda item: item.node_id)
        for target in node.depends_on
    ]
    return tuple(edges)


def duplicate_dependency_targets(nodes: Iterable[RegistryNode]) -> tuple[tuple[str, str], ...]:
    """Return (node_id, target) pairs repeated inside one ``depends_on`` list."""

    repeats: list[tuple[str, str]] = []
    for node in sorted(nodes, key=lambda item: item.node_id):
        seen: set[str] = set()
        for target in node.depends_on:
            if target in seen:
                repeats.append((node.node_id, target))
            seen.add(target)
    return tuple(repeats)


def _input_gate(
    root: Path, node_ids: Sequence[str]
) -> tuple[dict[str, Any] | None, str | None]:
    """Ask architecture_input for a candidate; report refusal instead of skipping it."""

    if not node_ids:
        return None, "no node reaches the architecture input gate"
    try:
        candidate = build_architecture_input(root, list(node_ids))
    except ArchitectureInputError as exc:
        return None, str(exc)
    return candidate, None


def check_hard_dependency_graph(
    edges: Sequence[HardDependency | Mapping[str, Any]],
    *,
    complete: bool = True,
    forbidden_directions: Sequence[HardDependency | Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Validate edges and report each check separately.

    ``forbidden_directions=None`` means the project has not defined the rule
    set; that check reports ``undefined`` and never passes.
    """

    forbidden_defined = forbidden_directions is not None
    declared = tuple(forbidden_directions) if forbidden_defined else ()
    assessment = validate_hard_dependency_graph(
        list(edges), complete=complete, forbidden_directions=declared
    )
    reasons = list(assessment.reasons)
    cycles = [list(cycle) for cycle in assessment.cycles]
    self_loops = [cycle for cycle in cycles if len(cycle) == 2 and cycle[0] == cycle[1]]
    loops = [cycle for cycle in cycles if cycle not in self_loops]
    cycle_conflicts = [reason for reason in reasons if reason.startswith(_CYCLE_PREFIX)]
    duplicate_conflicts = [reason for reason in reasons if reason.startswith(_DUPLICATE_PREFIX)]
    forbidden_conflicts = [reason for reason in reasons if reason.startswith(_FORBIDDEN_PREFIX)]
    acyclic_known = _ACYCLIC_REASON in reasons
    missing_evidence = (
        _ACYCLIC_REASON
        if acyclic_known
        else (_INCOMPLETE_REASON if _INCOMPLETE_REASON in reasons else "no acyclicity evidence was returned")
    )

    def conflict_check(conflicts: list[str]) -> dict[str, Any]:
        if conflicts:
            return {"result": FAIL, "count": len(conflicts), "conflicts": list(conflicts)}
        if acyclic_known:
            return {"result": PASS, "count": 0, "criterion": _ACYCLIC_REASON}
        return {"result": UNKNOWN, "count": 0, "criterion": missing_evidence}

    cycle_check = conflict_check(cycle_conflicts)
    duplicate_check = (
        {
            "result": PASS,
            "count": 0,
            "criterion": "every consumer -> provider pair appears once in the projected edges",
        }
        if not duplicate_conflicts
        else {
            "result": FAIL,
            "count": len(duplicate_conflicts),
            "conflicts": duplicate_conflicts,
        }
    )
    self_loop_check: dict[str, Any]
    if self_loops:
        self_loop_check = {
            "result": FAIL,
            "count": len(self_loops),
            "conflicts": [" -> ".join(cycle) for cycle in self_loops],
        }
    elif acyclic_known:
        self_loop_check = {"result": PASS, "count": 0, "criterion": _ACYCLIC_REASON}
    else:
        self_loop_check = {"result": UNKNOWN, "count": 0, "criterion": missing_evidence}

    if not forbidden_defined:
        forbidden_check: dict[str, Any] = {
            "result": UNDEFINED,
            "count": 0,
            "criterion": (
                "no forbidden-direction rule set was supplied; the check is not judged. "
                "Calling dependency_evolution with an empty rule set returns compatible, "
                "which is not evidence that no forbidden edge exists"
            ),
        }
    elif forbidden_conflicts:
        forbidden_check = {
            "result": FAIL,
            "count": len(forbidden_conflicts),
            "conflicts": list(forbidden_conflicts),
        }
    else:
        forbidden_check = {
            "result": PASS,
            "count": 0,
            "criterion": (
                f"{len(declared)} declared forbidden direction(s) matched none of "
                f"{len(edges)} projected edges"
            ),
        }

    results = [
        cycle_check["result"],
        self_loop_check["result"],
        duplicate_check["result"],
        forbidden_check["result"],
    ]
    if FAIL in results:
        overall = "incompatible"
    elif UNDEFINED in results or UNKNOWN in results:
        overall = UNKNOWN
    else:
        overall = "compatible"

    return {
        "status": overall,
        "edge_count": len(edges),
        "complete": bool(complete),
        "forbidden_rules_defined": forbidden_defined,
        "checks": {
            "cycle": cycle_check,
            "self_loop": self_loop_check,
            "duplicate_edge": duplicate_check,
            "forbidden_direction": forbidden_check,
        },
        "cycles": cycles,
        "self_loops": self_loops,
        "proper_cycles": loops,
        "graph": assessment.to_dict(),
    }


def _evidence_digests(root: Path, nodes: Sequence[RegistryNode]) -> dict[str, Any]:
    def digest(relative: PurePosixPath) -> dict[str, str]:
        raw = _read_bytes(root, relative)
        return {"path": relative.as_posix(), "sha256": hashlib.sha256(raw).hexdigest()}

    return {
        "registry": digest(_REGISTRY_PATH),
        "documents": [
            digest(_MODULES_ROOT / PurePosixPath(node.document)) for node in nodes
        ],
    }


def assess_repository_architecture(
    repo_root: str | Path,
    *,
    node_ids: Sequence[str] | None = None,
    forbidden_directions: Sequence[HardDependency | Mapping[str, Any]] | None = None,
    complete: bool = True,
) -> dict[str, Any]:
    """Assess recorded architecture relations for one repository snapshot.

    The function is read-only and returns evidence plus explicit gaps; it makes
    no trust claim, creates no Store revision and approves nothing.
    """

    root = Path(repo_root).resolve(strict=True)
    all_nodes = read_registry_nodes(root)
    wanted = set(node_ids) if node_ids else None
    selected = [node for node in all_nodes if wanted is None or node.node_id in wanted]
    if not selected:
        raise ArchitectureBridgeError("no selected node is present in the registry")
    missing_selection = sorted((wanted or set()) - {node.node_id for node in selected})
    if missing_selection:
        raise ArchitectureBridgeError(f"selected node is absent from the registry: {missing_selection}")

    kinds: dict[str, int] = {}
    for node in selected:
        kinds[node.node_kind] = kinds.get(node.node_kind, 0) + 1
    module_ids = tuple(node.node_id for node in selected if node.node_kind == _MODULE_KIND)
    other_ids = tuple(node.node_id for node in selected if node.node_kind != _MODULE_KIND)

    batch_candidate, batch_error = _input_gate(root, module_ids)
    per_node: list[dict[str, Any]] = []
    for node_id in module_ids:
        candidate, error = _input_gate(root, [node_id])
        per_node.append(
            {
                "node_id": node_id,
                "status": PASS if candidate is not None else FAIL,
                "reason": error or "",
                "sync_status": candidate["sync_status"] if candidate is not None else None,
            }
        )
    gated_ids = tuple(entry["node_id"] for entry in per_node if entry["status"] == PASS)
    rejected_ids = tuple(entry["node_id"] for entry in per_node if entry["status"] == FAIL)

    edges = project_hard_dependencies(selected)
    gated_edges = tuple(edge for edge in edges if edge.module_id in gated_ids)
    known_ids = {node.node_id for node in selected}
    unknown_endpoints = sorted({edge.depends_on for edge in edges} - known_ids)
    self_declared = sorted(
        {edge.module_id for edge in edges if edge.module_id == edge.depends_on}
    )

    def graph_for(subset: Sequence[HardDependency]) -> dict[str, Any] | None:
        if not subset:
            return None
        return check_hard_dependency_graph(
            subset, complete=complete, forbidden_directions=forbidden_directions
        )

    return {
        "repository_root": str(root),
        "inputs": _evidence_digests(root, selected),
        "coverage": {
            "selected_node_count": len(selected),
            "kinds": kinds,
            "selected_ids": [node.node_id for node in selected],
            "non_module_ids": list(other_ids),
            "excluded_related_to_count": sum(len(node.related_to) for node in selected),
        },
        "input_gate": {
            "attempted_module_ids": list(module_ids),
            "batch_candidate": batch_candidate,
            "batch_error": batch_error,
            "per_node": per_node,
            "gated_ids": list(gated_ids),
            "rejected_ids": list(rejected_ids),
        },
        "edges": {
            "projected_count": len(edges),
            "gated_count": len(gated_edges),
            "ungated_count": len(edges) - len(gated_edges),
            "endpoints_outside_selection": unknown_endpoints,
            "self_declared_nodes": self_declared,
            "duplicate_targets": [list(item) for item in duplicate_dependency_targets(selected)],
        },
        "graph_selected": graph_for(edges),
        "graph_gated": graph_for(gated_edges),
        "candidate_v1": {
            "produced": False,
            "reason": (
                "module_candidate.v1 was not produced: repository records carry no package "
                "identity, semantic version, interface digest or dependency pin digest, and "
                "inventing them would fabricate evidence"
            ),
            "missing": [
                "package_id",
                "version",
                "digest",
                "interface_digest",
                "dependencies[].package_id/version/digest",
                "source_baseline",
                "creation_source",
            ],
        },
    }


__all__ = [
    "ArchitectureBridgeError",
    "FAIL",
    "PASS",
    "RegistryNode",
    "UNDEFINED",
    "UNKNOWN",
    "assess_repository_architecture",
    "check_hard_dependency_graph",
    "duplicate_dependency_targets",
    "parse_registry_nodes",
    "project_hard_dependencies",
    "read_registry_nodes",
]
