"""Build an untrusted architecture-input candidate from repository records."""

from __future__ import annotations

import hashlib
import json
import re
import stat
from collections.abc import Mapping
from pathlib import Path, PurePosixPath

_MODULES_ROOT = PurePosixPath("project-package/docs/modules")
_REGISTRY_PATH = _MODULES_ROOT / "registry.json"
_RELATION_IDS = re.compile(r"K-[A-Z0-9-]+")
_DOC_ROW = re.compile(r"^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|(?:.*)$")
_ASSIGNMENT = re.compile(r"^\s*`(depends_on|related_to)\s*=\s*\[([^]]*)\]`\s*\.?\s*$")
_INLINE_ASSIGNMENT = re.compile(r"(depends_on|related_to)\s*=\s*\[([^]]*)\]")
_LINK = re.compile(r"\[([A-Z][A-Z0-9-]+)\]\([^)]+\)")
_CODE_ID = re.compile(r"`([A-Z][A-Z0-9-]+)`")
_DIGEST = re.compile(r"[0-9a-f]{64}")
_REF_FIELDS = {"project_id", "object_type", "object_id", "revision_id", "digest"}


class ArchitectureInputError(ValueError):
    """Repository architecture records are ambiguous or inconsistent."""


def _safe_relative_path(value: object, *, label: str) -> PurePosixPath:
    if not isinstance(value, str) or not value or "\\" in value or ":" in value:
        raise ArchitectureInputError(f"{label} must be a relative POSIX path")
    path = PurePosixPath(value)
    if (path.is_absolute() or path.as_posix() != value
            or any(part in {"", ".", ".."} for part in path.parts)):
        raise ArchitectureInputError(f"{label} must be a canonical relative path")
    return path


def read_architecture_source(root: Path, relative: PurePosixPath) -> bytes:
    """Read a canonical repository path without following links within the root."""
    relative = _safe_relative_path(relative.as_posix(), label="source path")
    current = root
    for index, part in enumerate(relative.parts):
        current = current / part
        try:
            info = current.lstat()
        except OSError as exc:
            raise ArchitectureInputError(f"source file is unavailable: {relative.as_posix()}") from exc
        attributes = getattr(info, "st_file_attributes", 0)
        reparse = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0)
        if stat.S_ISLNK(info.st_mode) or (reparse and attributes & reparse):
            raise ArchitectureInputError(f"source path contains a link or reparse point: {relative.as_posix()}")
        if index < len(relative.parts) - 1 and not stat.S_ISDIR(info.st_mode):
            raise ArchitectureInputError(f"source parent is not a directory: {relative.as_posix()}")
    if not stat.S_ISREG(info.st_mode):
        raise ArchitectureInputError(f"source is not a regular file: {relative.as_posix()}")
    try:
        return current.read_bytes()
    except OSError as exc:
        raise ArchitectureInputError(f"source file cannot be read: {relative.as_posix()}") from exc


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _display_value(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == "`" and value[-1] == "`":
        value = value[1:-1].strip()
    return value


def _relation_value(raw: str, *, source: str, field: str) -> list[str]:
    normalized = _LINK.sub(r"\1", raw)
    normalized = _CODE_ID.sub(r"\1", normalized)
    ids = _RELATION_IDS.findall(normalized)
    residue = _RELATION_IDS.sub("", normalized)
    if residue.strip(" \t,[]`"):
        raise ArchitectureInputError(f"{source} has an unstructured {field} value")
    if len(ids) != len(set(ids)):
        raise ArchitectureInputError(f"{source} repeats an identity in {field}")
    return ids


def _node_document(raw: bytes, *, source: str) -> dict[str, object]:
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise ArchitectureInputError(f"{source} is not UTF-8") from exc

    fields: dict[str, str] = {}
    relations: dict[str, list[list[str]]] = {"depends_on": [], "related_to": []}
    for line in text.splitlines():
        row = _DOC_ROW.match(line)
        if row:
            key, value = row.group(1).strip(), row.group(2).strip()
            if key in {"node_id", "node_kind", "navigation_parent"}:
                if key in fields:
                    raise ArchitectureInputError(f"{source} repeats {key}")
                fields[key] = _display_value(value)
            if key in relations:
                relations[key].append(_relation_value(value, source=source, field=key))
            continue
        assignment = _ASSIGNMENT.match(line)
        if assignment:
            key, value = assignment.groups()
            relations[key].append(_relation_value(value, source=source, field=key))
        else:
            for assignment_match in _INLINE_ASSIGNMENT.finditer(line):
                key, value = assignment_match.group(1), assignment_match.group(2)
                relations[key].append(_relation_value(value, source=source, field=key))

    if not {"node_id", "node_kind", "navigation_parent"} <= fields.keys():
        raise ArchitectureInputError(f"{source} lacks structured node identity fields")
    if any(len(values) != 1 for values in relations.values()):
        raise ArchitectureInputError(f"{source} must declare each structured relation exactly once")
    parent = fields["navigation_parent"]
    if parent.lower() in {"null", "none"}:
        parent = ""
    elif not _RELATION_IDS.fullmatch(parent):
        raise ArchitectureInputError(f"{source} has an invalid navigation_parent")
    return {
        "node_id": fields["node_id"],
        "node_kind": fields["node_kind"],
        "navigation_parent": parent or None,
        "depends_on": relations["depends_on"][0],
        "related_to": relations["related_to"][0],
    }


def _exact_ref(value: object, *, label: str) -> dict[str, str]:
    if not isinstance(value, Mapping) or set(value) != _REF_FIELDS:
        raise ArchitectureInputError(f"{label} must be an exact revision reference")
    result = dict(value)
    for key in _REF_FIELDS - {"digest"}:
        if not isinstance(result[key], str) or not result[key]:
            raise ArchitectureInputError(f"{label}.{key} must be a nonempty string")
    if not isinstance(result["digest"], str) or not _DIGEST.fullmatch(result["digest"]):
        raise ArchitectureInputError(f"{label}.digest must be a lowercase SHA-256 digest")
    return result


def _validate_mapping(mapping: object, module_ids: list[str]) -> tuple[dict[str, dict[str, object]], list[dict[str, object]]]:
    if not isinstance(mapping, Mapping) or set(mapping) != {"modules", "requirements"}:
        raise ArchitectureInputError("explicit mapping must contain exactly modules and requirements")
    modules = mapping["modules"]
    requirements = mapping["requirements"]
    if not isinstance(modules, Mapping) or not isinstance(requirements, list):
        raise ArchitectureInputError("explicit mapping modules/requirements have invalid types")
    if set(modules) - set(module_ids):
        raise ArchitectureInputError("explicit mapping contains an unselected module")

    clean_modules: dict[str, dict[str, object]] = {}
    for module_id, entry in modules.items():
        if not isinstance(module_id, str) or not isinstance(entry, Mapping):
            raise ArchitectureInputError("explicit module mappings must be objects keyed by module id")
        if set(entry) - {"python_prefix", "metadata_path"}:
            raise ArchitectureInputError(f"explicit module mapping has unknown fields: {module_id}")
        prefix = entry.get("python_prefix")
        if prefix is not None and (
            not isinstance(prefix, str)
            or not prefix
            or any(not part.isidentifier() for part in prefix.split("."))
        ):
            raise ArchitectureInputError(f"explicit python_prefix is invalid: {module_id}")
        metadata_path = entry.get("metadata_path")
        if metadata_path is not None:
            metadata_path = _safe_relative_path(metadata_path, label=f"{module_id}.metadata_path").as_posix()
        clean_modules[module_id] = {"python_prefix": prefix, "metadata_path": metadata_path}

    clean_requirements: list[dict[str, object]] = []
    seen = set()
    required_fields = {"requirement_ref", "task_ref", "module_id", "interfaces", "acceptance_item_ids"}
    for index, entry in enumerate(requirements):
        if not isinstance(entry, Mapping) or set(entry) != required_fields:
            raise ArchitectureInputError(f"requirements[{index}] has an invalid exact shape")
        module_id = entry["module_id"]
        if module_id not in module_ids:
            raise ArchitectureInputError(f"requirements[{index}] refers to an unselected module")
        interfaces = entry["interfaces"]
        item_ids = entry["acceptance_item_ids"]
        if (not isinstance(interfaces, list) or not interfaces or
                any(not isinstance(item, str) or not item for item in interfaces) or
                len(interfaces) != len(set(interfaces))):
            raise ArchitectureInputError(f"requirements[{index}].interfaces must be unique nonempty strings")
        if (not isinstance(item_ids, list) or not item_ids or
                any(not isinstance(item, str) or not item for item in item_ids) or
                len(item_ids) != len(set(item_ids))):
            raise ArchitectureInputError(f"requirements[{index}].acceptance_item_ids must be unique nonempty strings")
        requirement_ref = _exact_ref(entry["requirement_ref"], label=f"requirements[{index}].requirement_ref")
        task_ref = _exact_ref(entry["task_ref"], label=f"requirements[{index}].task_ref")
        if requirement_ref["object_type"] != "requirement":
            raise ArchitectureInputError(f"requirements[{index}].requirement_ref must reference a requirement")
        if task_ref["object_type"] != "task":
            raise ArchitectureInputError(f"requirements[{index}].task_ref must reference a task")
        identity = (requirement_ref["project_id"], requirement_ref["object_type"],
                    requirement_ref["object_id"], requirement_ref["revision_id"], module_id)
        if identity in seen:
            raise ArchitectureInputError(f"requirements[{index}] duplicates a module mapping")
        seen.add(identity)
        clean_requirements.append({
            "requirement_ref": requirement_ref,
            "task_ref": task_ref,
            "module_id": module_id,
            "interfaces": list(interfaces),
            "acceptance_item_ids": list(item_ids),
        })
    return clean_modules, clean_requirements


def build_architecture_input(
    repo_root: str | Path,
    module_ids: list[str] | tuple[str, ...],
    *,
    explicit_mapping: Mapping[str, object] | None = None,
) -> dict[str, object]:
    """Return an untrusted candidate; no Store revision or trust claim is created."""
    root = Path(repo_root).resolve(strict=True)
    if not isinstance(module_ids, (list, tuple)) or not module_ids:
        raise ArchitectureInputError("module_ids must be a nonempty list of selected modules")
    if any(not isinstance(item, str) or not item for item in module_ids) or len(set(module_ids)) != len(module_ids):
        raise ArchitectureInputError("module_ids must be unique nonempty strings")
    selected = sorted(module_ids)

    registry_raw = read_architecture_source(root, _REGISTRY_PATH)
    try:
        registry = json.loads(registry_raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ArchitectureInputError("module registry must be valid UTF-8 JSON") from exc
    if not isinstance(registry, dict) or not isinstance(registry.get("nodes"), list):
        raise ArchitectureInputError("module registry has an invalid shape")
    registry_nodes = registry["nodes"]
    by_id: dict[str, dict[str, object]] = {}
    for node in registry_nodes:
        if not isinstance(node, dict) or not isinstance(node.get("node_id"), str):
            raise ArchitectureInputError("module registry contains an invalid node")
        if node["node_id"] in by_id:
            raise ArchitectureInputError("module registry contains duplicate node ids")
        by_id[node["node_id"]] = node
    if set(selected) - by_id.keys():
        raise ArchitectureInputError("selected module id is absent from the registry")

    modules = []
    source_files = [{"path": _REGISTRY_PATH.as_posix(), "sha256": _digest(registry_raw)}]
    unknowns: list[str] = []
    registry_docs: set[str] = set()
    for module_id in selected:
        node = by_id[module_id]
        if node.get("node_kind") != "module":
            raise ArchitectureInputError(f"selected node is not a module: {module_id}")
        document = _safe_relative_path(node.get("document"), label=f"{module_id}.document")
        document_path = _MODULES_ROOT / document
        if document_path.as_posix() in registry_docs:
            raise ArchitectureInputError("selected registry nodes share one document path")
        registry_docs.add(document_path.as_posix())
        document_raw = read_architecture_source(root, document_path)
        source = document_path.as_posix()
        parsed = _node_document(document_raw, source=source)
        for key in ("node_id", "node_kind", "navigation_parent", "depends_on", "related_to"):
            expected = node.get(key)
            parsed_value = parsed[key]
            if isinstance(parsed_value, list) and isinstance(expected, list):
                # depends_on / related_to are unordered associations; compare as sets.
                if sorted(parsed_value) != sorted(expected):
                    raise ArchitectureInputError(f"{source} {key} differs from registry")
            elif parsed_value != expected:
                raise ArchitectureInputError(f"{source} {key} differs from registry")
        source_files.append({"path": source, "sha256": _digest(document_raw)})
        modules.append({"module_id": module_id, "python_prefix": None, "metadata_path": None})

    mapping_digest = None
    clean_mapping_modules: dict[str, dict[str, object]] = {}
    clean_requirements: list[dict[str, object]] = []
    if explicit_mapping is not None:
        try:
            mapping_bytes = json.dumps(
                explicit_mapping, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
            ).encode("utf-8")
        except (TypeError, ValueError) as exc:
            raise ArchitectureInputError("explicit mapping must be finite JSON data") from exc
        mapping_digest = _digest(mapping_bytes)
        clean_mapping_modules, clean_requirements = _validate_mapping(explicit_mapping, selected)

    complete_modules = all(
        module_id in clean_mapping_modules
        and clean_mapping_modules[module_id]["python_prefix"]
        and clean_mapping_modules[module_id]["metadata_path"]
        for module_id in selected
    )
    covered_modules = {entry["module_id"] for entry in clean_requirements}
    complete_requirements = bool(clean_requirements) and set(selected) <= covered_modules
    if complete_modules and complete_requirements:
        for module in modules:
            declaration = clean_mapping_modules[module["module_id"]]
            module["python_prefix"] = declaration["python_prefix"]
            module["metadata_path"] = declaration["metadata_path"]
        requirements_out = clean_requirements
        sync_status = "complete"
    else:
        requirements_out = []
        sync_status = "incomplete"
        if not complete_modules:
            unknowns.append("explicit python_prefix and metadata_path mapping is incomplete")
        if not complete_requirements:
            unknowns.append("exact requirement/task/module/interface/acceptance mapping is incomplete")

    return {
        "candidate": True,
        "modules": modules,
        "requirements": requirements_out,
        "sync_status": sync_status,
        "unknowns": unknowns,
        "source_files": source_files,
        "explicit_mapping_digest": mapping_digest,
    }
