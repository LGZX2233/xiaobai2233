"""Read-only local discovery of evidence for a repository upgrade goal."""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter, defaultdict
from collections.abc import Sequence
from pathlib import Path, PurePosixPath

from ...application.execution_flow.architecture_dependency import (
    ArchitectureBridgeError,
    RegistryNode,
    parse_registry_nodes,
    project_hard_dependencies,
)
from ...application.execution_flow.architecture_input import (
    ArchitectureInputError,
    read_architecture_source,
)
from .assets import sha256_bytes
from .doc_index import DocIndex, _tokens
from .upgrade_evidence import (
    CONTEXT_SELECTION,
    MODULE_DIRECTORY,
    MODULES,
    document_lines,
    select_candidates,
)

_REGISTRY = MODULES / "registry.json"
_NODE_ID = re.compile(r"K-[A-Z0-9]+(?:-[A-Z0-9]+)*")
_NODE_PATH = re.compile(r'nodes/[^/\\:\x00<>"|?*\r\n]+\.md')
_NODE_METADATA_ROW = re.compile(r"^\|[ \t]*(node_id|document_version)[ \t]*\|[ \t]*([^|]+?)\s*\|")
_DOCUMENT_VERSION = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?")
_NODE_KINDS = {"aggregate", "module", "workflow"}

_CONSTRAINTS = (
    (
        "preserve_frozen_evidence", "AGENTS.md", "Records and boundaries",
        "Preserve pre-existing uncommitted changes and the original meaning of frozen contracts, "
        "signatures, raw evidence, rounds and ZIPs.",
        "保留既有未提交改动，并保持冻结契约、签发和原始证据的原有含义。",
    ),
    (
        "record_and_verify_changes", "AGENTS.md", "Records and boundaries",
        "Before affected design/implementation, save the original input and analysis for requirements, supplements or corrections.",
        "在设计或实施前记录原始要求和分析。",
    ),
    (
        "module_status_readback", "AGENTS.md", "Records and boundaries",
        "Before reporting module work complete or handing it off, locate the affected module's existing status paragraph, "
        "revise its conclusion with evidence and remaining verification, and read the saved paragraph back.",
        "模块工作收尾需更新归属节点的现状和待核验项，并从原入口读回。",
    ),
    (
        "review_exact_sources", CONTEXT_SELECTION.as_posix(), "选取顺序",
        "读取本次改动实际涉及的文件和精确符号；共享文件可同时属于多个节点，",
        "按实际文件和精确符号复核；共享文件可归多个节点。",
    ),
    (
        "depends_on_direction", (MODULES / "relationships.md").as_posix(), "关系方向",
        "| depends_on | 使用方指向依赖方 |", "登记依赖方向是使用方指向依赖方。",
    ),
    (
        "human_adoption", "project-package/docs/requirements/2026-10-12-kernel-boundaries.md", "追加轮需求的来源",
        "人类确认最终纳入项目；确认绑定精确方案包、摘要、验收与度量依据，相关输入变化需重审。",
        "正式采用由人类确认，并绑定精确方案包、摘要、验收与度量依据。",
    ),
    (
        "unknown_delivery_effect", "project-package/docs/requirements/2026-10-12-kernel-boundaries.md",
        "上下文工厂、执行编排与数据处理需求", "unknown 不自动重放", "外部交付效果为 unknown 时停止自动重放。",
    ),
    (
        "release_qualification", "project-package/docs/architecture/current-state.md", "一眼看清使用范围",
        "**发布与隔离门槛**：全仓目前 `release_approved=false`。冻结核心早年的 G2 验证限当时测试条件；"
        "真正用于生产宿主、完整 OS 沙箱、多人签发和灾难恢复前，仍需按目标环境逐项验收。",
        "当前 release_approved=false；生产宿主、完整 OS 沙箱、多人签发和灾难恢复需独立验收。",
    ),
)


def _unknown(report: dict, code: str, message: str, **context: str) -> None:
    report["unknowns"].append({"code": code, "message": message, **context})


def _report(goal: str = "", modules: Sequence[str] = ()) -> dict:
    return {
        "schema": "kernel-upgrade-tuning/1",
        "scope": {
            "audience": "repository_maintainer",
            "access": "read_only",
            "purpose": "供维护模型核对 xiaobai 源码仓库的约束与候选模块。修改范围由源码和验收条件确定。",
        },
        "status": "no_match",
        "goal": goal,
        "requested_modules": list(modules),
        "candidates": [],
        "review_hints": [],
        "constraints": [],
        "unknowns": [],
        "next_steps": [
            "从模块目录核对候选，必要时用精确节点 ID 收窄。追到实际调用入口和符号，说明哪个行为需要改变、用什么样例验收。",
            "复用读取器时，对照真实调用点核对输入、版本和返回值，把需改函数与仅需回归的依赖分别列出。",
        ],
        "registry_source": None,
        "module_directory": None,
        "dependencies_status": "unknown",
    }


def _project_constraints(root: Path, report: dict) -> tuple[list[tuple[int, str, str]], str] | None:
    sources: dict[str, tuple[list[tuple[int, str, str]], str] | None] = {}
    for constraint_id, path, expected_heading, excerpt, summary in _CONSTRAINTS:
        if path not in sources:
            try:
                raw = read_architecture_source(root, PurePosixPath(path))
                sources[path] = (list(document_lines(raw.decode("utf-8"))), sha256_bytes(raw))
            except (ArchitectureInputError, UnicodeDecodeError):
                _unknown(report, "constraint_source_unavailable", "无法读取约束来源。", path=path)
                sources[path] = None
        source = sources[path]
        if source is None:
            continue
        lines, digest = source
        matches = [number for number, heading, line in lines if heading == expected_heading and excerpt in line]
        if len(matches) != 1:
            _unknown(report, "constraint_text_unverified", "约束原文已变化或无法唯一定位。", path=path,
                     constraint_id=constraint_id)
            continue
        report["constraints"].append({
            "id": constraint_id,
            "summary": summary,
            "source": {"path": path, "sha256": digest, "heading": expected_heading, "line": matches[0], "snippet": excerpt},
        })
    return sources.get(CONTEXT_SELECTION.as_posix())


def _node_document_metadata(text: str) -> dict[str, list[str]]:
    metadata: defaultdict[str, list[str]] = defaultdict(list)
    for _, _, line in document_lines(text):
        if match := _NODE_METADATA_ROW.match(line):
            metadata[match[1]].append(match[2].strip().removeprefix("`").removesuffix("`"))
    return metadata


def _candidate_documents(
    root: Path, nodes: Sequence[RegistryNode], selected_ids: set[str], report: dict
) -> tuple[dict[str, bytes], dict[str, tuple[RegistryNode, str | None]]]:
    path_counts = Counter(node.document.casefold() for node in nodes if _NODE_PATH.fullmatch(node.document))
    documents: dict[str, bytes] = {}
    owners: dict[str, tuple[RegistryNode, str | None]] = {}
    for node in nodes:
        if node.node_id not in selected_ids:
            continue
        context = {"module_id": node.node_id}
        if not _NODE_PATH.fullmatch(node.document):
            _unknown(report, "unapproved_node_path", "登记文档路径不在公开节点目录内。", **context)
            continue
        relative = MODULES / node.document
        path = relative.as_posix()
        if path_counts[node.document.casefold()] != 1:
            _unknown(report, "conflicting_node_path", "多个节点登记了同一文档路径。", path=path, **context)
            continue
        try:
            raw = read_architecture_source(root, relative)
            text = raw.decode("utf-8")
        except ArchitectureInputError as exc:
            _unknown(report, "node_source_unavailable", str(exc), path=path, **context)
            continue
        except UnicodeDecodeError:
            _unknown(report, "node_source_unavailable", "节点文档不是 UTF-8。", path=path, **context)
            continue
        metadata = _node_document_metadata(text)
        if metadata["node_id"] != [node.node_id]:
            _unknown(report, "node_identity_unverified", "无法从文档唯一确认登记的节点 ID。", path=path, **context)
            continue
        documents[path] = raw
        versions = metadata["document_version"]
        version = versions[0] if len(versions) == 1 and _DOCUMENT_VERSION.fullmatch(versions[0]) else None
        owners[path] = (node, version)
    return documents, owners


def _dependency_neighborhood(
    nodes: dict[str, RegistryNode], report: dict
) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    outward: defaultdict[str, set[str]] = defaultdict(set)
    inward: defaultdict[str, set[str]] = defaultdict(set)
    try:
        edges = project_hard_dependencies(nodes.values())
    except ValueError:
        _unknown(report, "dependency_graph_unavailable", "登记表依赖边包含无效的节点标识。",
                 path=_REGISTRY.as_posix())
        return outward, inward
    report["dependencies_status"] = "declared_in_registry"
    for edge in edges:
        consumer, provider = edge.module_id, edge.depends_on
        if (provider not in nodes or nodes[provider].node_kind != "module"
                or provider == consumer or provider in outward[consumer]):
            report["dependencies_status"] = "partial"
            _unknown(report, "invalid_dependency_edge", "登记中的依赖边无法作为一跳关系使用。",
                     module_id=consumer, depends_on=provider)
            continue
        outward[consumer].add(provider)
        inward[provider].add(consumer)
    return outward, inward


def build_upgrade_tuning(repo_root: Path, goal: str, module_ids: Sequence[str] = ()) -> dict:
    """Read repository records and return candidate nodes with source-bound constraints."""
    goal = goal.strip()
    report = _report(goal, tuple(dict.fromkeys(module_ids)))
    terms = set(_tokens(goal))
    if not goal or (not terms and not module_ids):
        report["status"] = "invalid_input"
        _unknown(report, "invalid_goal", "请给出可检索的升级目标。")
        return report
    if any(not _NODE_ID.fullmatch(module_id) for module_id in module_ids):
        report["status"] = "invalid_input"
        _unknown(report, "invalid_module_id", "节点 ID 必须使用登记的 K-… 格式。")
        return report
    try:
        root = Path(repo_root).resolve(strict=True)
        if not root.is_dir():
            raise OSError("not a directory")
    except (OSError, RuntimeError, ValueError):
        report["status"] = "invalid_input"
        _unknown(report, "invalid_repo_root", "仓库根目录不可用。")
        return report

    navigation = _project_constraints(root, report)
    directory_title = ""
    try:
        directory = read_architecture_source(root, MODULE_DIRECTORY)
        directory_title = next(
            (heading for _, heading, line in document_lines(directory.decode("utf-8")) if line.startswith("# ")),
            "",
        )
        report["module_directory"] = {"path": MODULE_DIRECTORY.as_posix(), "sha256": sha256_bytes(directory)}
    except (ArchitectureInputError, UnicodeDecodeError):
        _unknown(report, "module_directory_unavailable", "无法读取模块目录。", path=MODULE_DIRECTORY.as_posix())

    try:
        raw = read_architecture_source(root, _REGISTRY)
        nodes = parse_registry_nodes(raw, require_dependencies=True)
        if not nodes or any(not _NODE_ID.fullmatch(node.node_id) or node.node_kind not in _NODE_KINDS for node in nodes):
            raise ArchitectureBridgeError("module registry has no nodes or contains an invalid node identity or kind")
    except (ArchitectureInputError, ArchitectureBridgeError) as exc:
        report["status"] = "insufficient_evidence"
        _unknown(report, "registry_unavailable", str(exc), path=_REGISTRY.as_posix())
        return report

    report["registry_source"] = {"path": _REGISTRY.as_posix(), "sha256": sha256_bytes(raw)}
    by_id = {node.node_id: node for node in nodes}
    for module_id in sorted(set(module_ids).difference(by_id)):
        _unknown(report, "unknown_module", "登记表没有该节点 ID。", module_id=module_id)
    if module_ids:
        selected_ids = set(module_ids).intersection(by_id)
    else:
        selected_ids = {node.node_id for node in nodes if node.node_kind in {"module", "workflow"}}

    documents, owners = _candidate_documents(root, nodes, selected_ids, report)
    outward, inward = _dependency_neighborhood(by_id, report)
    index = DocIndex(root, documents=documents)
    selection = select_candidates(index, documents, goal, terms, navigation, directory_title, explicit=bool(module_ids))

    results = report["review_hints" if selection.hints_only else "candidates"]
    for entry, selection_reason, evidence in selection.rows:
        path = entry["path"]
        node, document_version = owners[path]
        if not evidence[0]["snippet"]:
            _unknown(report, "node_summary_unavailable", "节点文档没有可引用的摘要或标题。", module_id=node.node_id,
                     path=path)
            continue
        if selection.hints_only:
            _unknown(report, "weak_candidate_evidence",
                     "词面线索只供查阅，尚无足够的职责及入口证据。",
                     module_id=node.node_id, path=path)
        registry_version = node.document_version
        dependencies_status = report["dependencies_status"]
        if not document_version or not _DOCUMENT_VERSION.fullmatch(registry_version or ""):
            version_status = "unknown"
            _unknown(report, "node_version_unavailable", "登记表或正文缺少可复核的文档版本。",
                     module_id=node.node_id, path=path)
        elif document_version != registry_version:
            version_status = "conflict"
            dependencies_status = "unknown"
            _unknown(report, "node_version_conflict", "正文与登记表版本不同，需复核该节点的依赖。",
                     module_id=node.node_id, path=path)
        else:
            version_status = "matched"
        results.append({
            "module_id": node.node_id,
            "node_kind": node.node_kind,
            "status": "lookup_only" if selection.hints_only else "needs_review",
            "selection_reason": selection_reason,
            "title": entry["title"],
            "summary": entry["summary"] or evidence[0]["snippet"],
            "document_version": document_version,
            "registry_document_version": registry_version,
            "version_status": version_status,
            "evidence": evidence,
            "excerpt_matched_terms": evidence[0]["matched_terms"],
            "direct_dependencies": sorted(outward.get(node.node_id, ()))
            if dependencies_status != "unknown" else None,
            "consumers_to_review": sorted(inward.get(node.node_id, ()))
            if dependencies_status != "unknown" else None,
            "dependencies_status": dependencies_status,
        })

    if report["candidates"]:
        report["status"] = "candidates_found"
    elif len(documents) != len(selected_ids) or (selection.rows and not selection.hints_only):
        report["status"] = "insufficient_evidence"
    elif not module_ids and not selection.hints_only:
        if selection.text_matched:
            _unknown(report, "no_supported_candidate", "检索词命中公开文档，缺少足以定位改动入口的职责证据。")
        else:
            _unknown(report, "no_lexical_match", "公开节点文档中没有检索命中。")
    return report


class _ArgumentError(ValueError):
    pass


class _Parser(argparse.ArgumentParser):
    def error(self, message: str) -> None:
        raise _ArgumentError(message)


def main(argv: Sequence[str] | None = None) -> int:
    parser = _Parser(description="Find repository evidence for a proposed xiaobai upgrade", allow_abbrev=False)
    parser.add_argument("--goal", required=True)
    parser.add_argument("--module", action="append", default=[], dest="module_ids")
    parser.add_argument("--repo-root", type=Path, default=Path.cwd())
    try:
        args = parser.parse_args(argv)
    except _ArgumentError as exc:
        report = _report()
        report["status"] = "invalid_input"
        _unknown(report, "invalid_arguments", str(exc))
    else:
        report = build_upgrade_tuning(args.repo_root, args.goal, args.module_ids)
    output = json.dumps(report, ensure_ascii=False) + "\n"
    if hasattr(sys.stdout, "buffer"):
        sys.stdout.buffer.write(output.encode("utf-8", errors="backslashreplace"))
    else:
        sys.stdout.write(output)

    if report["status"] == "invalid_input" or any(item["code"] == "unknown_module" for item in report["unknowns"]):
        return 2
    if report["registry_source"] is None:
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
