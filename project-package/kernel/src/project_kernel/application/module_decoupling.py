""""已去耦确认"最小判据（fix-plan R4）——纯只读评估，不裁决、不打分。

四条可机械验证的判据，对应修复方案 R4 的边界（照此执行，不扩大）：

1. ``declaration_consistency``：module 对象注册时声明的 ``declared_depends_on``
   与 registry 当前 ``depends_on`` 是否一致（漂移 = fail）。
2. ``acyclic``：复用 ``dependency_evolution`` 既有的环检测（含自环）。
3. ``forbidden_direction``：按已转正规则 ``FD-1``
   （[forbidden-directions.md]，2026-10-26 拍板选项 B 后生效）
   实现"被依赖方必须是 module 节点"，产出**正式 pass/fail**；
   （历史注记：转正前该判据曾按草案恒报 ``pending_rule``）。
4. ``undeclared_dependency_probe``：从 module 对象的 ``source_entries`` 文件
   解析 project 内部 import，按文件归属反查其他模块；出现"声明里没有的引用"
   只输出为 ``pending_human_confirmation`` 项，**不自动判失败**（fix-plan：
   "作为待人工确认项输出"）。无法归属的 import 与不可读文件输出 ``unknown``。

需要模型解释的"高聚合/职责集中"不在这里——保留为人工确认项，符合
``coupling-metric-boundary.md`` 的"度量进内核，裁决进模型"。本模块不产出
单一耦合分数，不用指标自动裁决。

评估结果含证据 digest（registry 文件 + module 对象 head），供 R3 的收敛
链路把判定绑定到 adopt 时的 snapshot 上。
"""

from __future__ import annotations

import ast
import hashlib
import re
from dataclasses import dataclass
from pathlib import Path, PurePosixPath
from typing import Any, Iterator, Mapping

from ..contracts import sha256_digest
from ..contracts.dto import ObjectRef
from .execution_flow.architecture_dependency import (
    FAIL,
    PASS,
    UNKNOWN,
    RegistryNode,
    check_hard_dependency_graph,
    project_hard_dependencies,
    read_registry_nodes,
)
from .semantic_records.dependency_evolution import HardDependency

SCHEMA = "module.decoupling.v0.1.0"
RULE_ID = "FD-1"
RULE_DOC = "project-package/docs/modules/forbidden-directions.md"
RULE_STATUS = "active"  # 2026-10-26 拍板选项 B 执行后转正；转正前该判据曾恒 pending_rule
PENDING_RULE = "pending_rule"
PENDING_HUMAN = "pending_human_confirmation"
_KERNEL_SRC_PREFIX = PurePosixPath("project-package/kernel/src")
_IMPORT = re.compile(r"^\s*(?:from|import)\s+(project_kernel(?:\.[A-Za-z0-9_.]+)?)", re.M)


def _digest_file(root: Path, relative: PurePosixPath) -> dict[str, str]:
    raw = root.joinpath(*relative.parts).read_bytes()
    return {"path": relative.as_posix(), "sha256": hashlib.sha256(raw).hexdigest()}


def draft_forbidden_direction_violations(
    nodes: tuple[RegistryNode, ...], kinds: dict[str, str]
) -> list[dict[str, str]]:
    """FD-1 (active since 2026-10-26): a ``depends_on`` provider must be a ``module`` node.

    Kept name for continuity with the draft-era tests; under the activated rule
    the returned pairs are formal violations, not pending suggestions.
    """
    violations = []
    for node in sorted(nodes, key=lambda item: item.node_id):
        for target in node.depends_on:
            if kinds.get(target) != "module":
                violations.append(
                    {
                        "consumer": node.node_id,
                        "provider": target,
                        "provider_kind": kinds.get(target, "absent"),
                        "reason": f"forbidden direction ({RULE_ID}): "
                        f"provider kind {kinds.get(target, 'absent')!r} is not 'module'",
                    }
                )
    return violations


def _read_identity(store, module_id: str) -> dict[str, Any] | None:
    if store is None:
        return None
    from .module_identity import OBJECT_TYPE

    head = store.get_head(OBJECT_TYPE, module_id, "current")
    if head is None:
        return None
    row = store.get_revision(ObjectRef(store.project_id, OBJECT_TYPE, module_id, head["revision_id"]))
    return {"payload": row["payload"], "digest": row["digest"], "head_version": str(head["head_version"])}


def _package_coordinates_for_file(source_path: PurePosixPath) -> tuple[str, ...]:
    """Derive Python package coordinates (e.g. ('project_kernel', 'alpha')) from a source file path."""
    parts = source_path.parts
    src_parts = _KERNEL_SRC_PREFIX.parts
    if len(parts) > len(src_parts) and parts[: len(src_parts)] == src_parts:
        rel = parts[len(src_parts) :]
        return rel[:-1]
    return ()


def iter_internal_imports_ast(
    source_text: str,
    source_path: PurePosixPath,
) -> Iterator[tuple[str, tuple[str, ...]]]:
    """Yield (declared_import_module, candidate_module_targets) from Python AST in source order.

    Eliminates docstring/comment false positives and resolves both absolute
    ``project_kernel.*`` imports and relative ``from ..pkg import sym`` imports.
    """
    try:
        tree = ast.parse(source_text, filename=source_path.as_posix())
    except SyntaxError:
        for match in _IMPORT.finditer(source_text):
            mod = match.group(1)
            yield mod, (mod,)
        return

    pkg_coords = _package_coordinates_for_file(source_path)
    nodes = sorted(
        (n for n in ast.walk(tree) if isinstance(n, (ast.Import, ast.ImportFrom))),
        key=lambda n: (getattr(n, "lineno", 0), getattr(n, "col_offset", 0)),
    )
    for node in nodes:
        if isinstance(node, ast.Import):
            for alias in node.names:
                if alias.name == "project_kernel" or alias.name.startswith("project_kernel."):
                    yield alias.name, (alias.name,)
        elif isinstance(node, ast.ImportFrom):
            base_module: str | None = None
            if node.level == 0:
                if node.module and (
                    node.module == "project_kernel" or node.module.startswith("project_kernel.")
                ):
                    base_module = node.module
            elif pkg_coords and node.level <= len(pkg_coords):
                anchor = pkg_coords[: len(pkg_coords) - node.level + 1]
                suffix = tuple(node.module.split(".")) if node.module else ()
                resolved = anchor + suffix
                if resolved and resolved[0] == "project_kernel":
                    base_module = ".".join(resolved)
            if base_module is None:
                continue
            sub_candidates = tuple(
                f"{base_module}.{alias.name}"
                for alias in node.names
                if alias.name != "*"
            )
            yield base_module, (*sub_candidates, base_module)


@dataclass(frozen=True, slots=True)
class ModuleOwnershipIndex:
    """Immutable lookup index mapping canonical source paths to owning L1 module IDs."""

    owner_by_path: Mapping[str, str]

    @classmethod
    def from_store(
        cls,
        store: Any,
        nodes: tuple[RegistryNode, ...],
        active_module_id: str,
        active_identity: Mapping[str, Any] | None,
    ) -> ModuleOwnershipIndex:
        owners: dict[str, str] = {}
        for node in nodes:
            record = active_identity if (active_identity is not None and node.node_id == active_module_id) else _read_identity(store, node.node_id)
            if record is None:
                continue
            for entry in record["payload"].get("source_entries", ()):
                owners[entry["path"]] = node.node_id
        return cls(owner_by_path=owners)

    def resolve_import_owner(self, candidates: tuple[str, ...]) -> tuple[str | None, str | None]:
        """Return (matched_import_path, owner_module_id) for the first candidate matching an owned file."""
        for mod_name in candidates:
            for hint in _candidate_file_hints(mod_name):
                owner = self.owner_by_path.get(hint)
                if owner is not None:
                    return mod_name, owner
        return None, None


def _module_file_hint(import_path: str) -> str | None:
    """Map ``project_kernel.x.y`` to the primary source-relative ``.py`` file it lives in."""
    parts = import_path.split(".")
    if parts and parts[0] == "project_kernel":
        rest = parts[1:]
        if not rest:
            return "project-package/kernel/src/project_kernel/__init__.py"
        return "project-package/kernel/src/project_kernel/" + "/".join(rest) + ".py"
    return None


def _candidate_file_hints(import_path: str) -> tuple[str, ...]:
    primary = _module_file_hint(import_path)
    if primary is None:
        return ()
    if primary.endswith("/__init__.py"):
        return (primary,)
    pkg_init = primary[:-3] + "/__init__.py"
    return (primary, pkg_init)


def _probe_undeclared(
    root: Path,
    identity_payload: Mapping[str, Any] | None,
    module_id: str,
    owner_of_path: Mapping[str, str],
    related: Mapping[str, set[str]],
) -> dict[str, Any]:
    """Source-import probe: undeclared cross-module references become pending items."""
    if not identity_payload:
        return {
            "result": UNKNOWN,
            "criterion": "module identity is not registered; source_entries are unavailable",
            "pending_human_confirmation": [],
            "unknown": [],
        }
    declared = set(identity_payload.get("declared_depends_on", ())) | set(related.get(module_id, ()))
    index = ModuleOwnershipIndex(owner_by_path=owner_of_path)
    pending: list[dict[str, str]] = []
    unknown: list[dict[str, str]] = []
    for entry in identity_payload.get("source_entries", ()):
        path = PurePosixPath(entry["path"])
        try:
            text = root.joinpath(*path.parts).read_text(encoding="utf-8")
        except (OSError, UnicodeError) as exc:
            unknown.append({"path": entry["path"], "reason": str(exc)})
            continue
        for base_import, candidates in iter_internal_imports_ast(text, path):
            matched_import, owner = index.resolve_import_owner(candidates)
            if owner is None or owner == module_id or owner in declared:
                continue
            reported_import = base_import if _module_file_hint(base_import) in owner_of_path else (matched_import or base_import)
            pending.append(
                {
                    "import": reported_import,
                    "source_file": entry["path"],
                    "referenced_module": owner,
                    "reason": "import reaches another module's source_entries but is absent "
                    "from declared depends_on and related_to; human confirmation required",
                }
            )
    return {
        "result": PENDING_HUMAN if pending else (UNKNOWN if unknown else "no_cross_module_import_observed"),
        "criterion": "undeclared dependencies are reported for human confirmation, never auto-failed",
        "pending_human_confirmation": pending,
        "unknown": unknown,
    }


def assess_module_decoupling(
    store,
    repo_root: str | Path,
    module_id: str,
) -> dict[str, Any]:
    """Read-only four-criterion assessment for one module; no Store writes."""
    root = Path(repo_root).resolve(strict=True)
    registry_relative = PurePosixPath("project-package/docs/modules/registry.json")
    nodes = read_registry_nodes(root)
    kinds = {node.node_id: node.node_kind for node in nodes}
    by_id = {node.node_id: node for node in nodes}
    if module_id not in by_id:
        raise ValueError(f"module {module_id} is absent from the registry")

    identity = _read_identity(store, module_id)
    related = {node.node_id: set(node.related_to) for node in nodes}
    ownership = ModuleOwnershipIndex.from_store(store, nodes, module_id, identity)
    owner_of_path = dict(ownership.owner_by_path)
    # Project FD-1 onto the observed edges, including those with an absent provider.
    forbidden_directions = [
        HardDependency(violation["consumer"], violation["provider"])
        for violation in draft_forbidden_direction_violations(nodes, kinds)
    ]
    graph = check_hard_dependency_graph(
        project_hard_dependencies(nodes), complete=True, forbidden_directions=forbidden_directions
    )
    forbidden = {
        **graph["checks"]["forbidden_direction"],
        "rule_id": RULE_ID,
        "rule_doc": RULE_DOC,
        "rule_status": RULE_STATUS,
    }
    if forbidden["result"] == PASS:
        forbidden["criterion"] = "every depends_on provider is a module-kind node (FD-1, active)"

    # Criterion 1: declared vs registry depends_on for this module.
    if identity is None:
        declaration = {
            "result": UNKNOWN,
            "criterion": "module identity is not registered; nothing declared to compare",
        }
    else:
        declared = sorted(identity["payload"].get("declared_depends_on", ()))
        current = sorted(by_id[module_id].depends_on)
        declaration = {
            "result": PASS if declared == current else FAIL,
            "criterion": "declared_depends_on matches the current registry depends_on",
            "declared": declared,
            "registry": current,
        }

    probe = _probe_undeclared(root, identity["payload"] if identity else None, module_id, owner_of_path, related)

    results = [declaration["result"], graph["status"], probe["result"]]
    if FAIL in results or graph["status"] == "incompatible":
        overall = "incompatible"
    elif any(item in {PENDING_RULE, UNKNOWN, PENDING_HUMAN} for item in results):
        overall = PENDING_RULE if PENDING_RULE in results else UNKNOWN
    else:
        overall = "consistent"
    evidence = {
        "registry": _digest_file(root, registry_relative),
        "module_identity": None if identity is None else {"digest": identity["digest"], "head_version": identity["head_version"]},
    }
    return {
        "schema_version": SCHEMA,
        "module_id": module_id,
        "status": overall,
        "rule": {"id": RULE_ID, "status": RULE_STATUS, "doc": RULE_DOC},
        "checks": {
            "declaration_consistency": declaration,
            "acyclic": {
                "result": FAIL if graph["cycles"] else PASS,
                "cycles": graph["cycles"],
                "self_loops": graph["self_loops"],
            },
            "forbidden_direction": forbidden,
            "undeclared_dependency_probe": probe,
        },
        "evidence": evidence,
        "note": "no single coupling score is produced and no metric auto-adjudicates; "
        "human confirmation owns aggregation/cohesion judgement",
    }


def assessment_digest(assessment: Mapping[str, Any]) -> str:
    return sha256_digest(assessment)


__all__ = [
    "FAIL",
    "ModuleOwnershipIndex",
    "PASS",
    "PENDING_HUMAN",
    "PENDING_RULE",
    "RULE_DOC",
    "RULE_ID",
    "UNKNOWN",
    "assess_module_decoupling",
    "assessment_digest",
    "draft_forbidden_direction_violations",
    "iter_internal_imports_ast",
]
