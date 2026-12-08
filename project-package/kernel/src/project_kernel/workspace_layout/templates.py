"""Declarative, portable workspace templates; no template code is executed."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata
from copy import deepcopy
from dataclasses import dataclass
from pathlib import PurePosixPath, PureWindowsPath
from typing import Any, Mapping


class LayoutError(ValueError):
    """An invalid template, package identity, or unsafe layout operation."""


MANAGEMENT_ROLES = frozenset(
    {
        "project_index",
        "executions",
        "errors",
        "skills",
        "knowledge",
        "rules",
        "templates",
        "state",
        "docs",
        "versions",
        "backups",
    }
)
SKILL_SCOPES = frozenset({"shared", "project"})
PACKAGE_ROLES = {
    "execution": frozenset({"designs", "docs"}),
    "design": frozenset({"flows", "docs"}),
    "flow": frozenset({"attempts", "docs"}),
    "attempt": frozenset({"workspace", "tests", "docs"}),
}
RESERVED_NAMES = frozenset(
    {
        "readme.md",
        ".kernel-layout.json",
        ".kernel-package.json",
        ".kernel-layout.lock",
    }
)
_DEVICE = re.compile(r"^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)", re.I)
_TOKEN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def path_key(value: str) -> str:
    return unicodedata.normalize("NFC", value).casefold()


def relative_path(value: Any, *, single: bool = False) -> str:
    """Validate portable relative paths, including Windows rules on Unix."""
    if not isinstance(value, str) or not value or len(value) > 1024:
        raise LayoutError("Paths must be nonempty relative strings")
    value = value.replace("\\", "/")
    if PurePosixPath(value).is_absolute() or PureWindowsPath(value).drive:
        raise LayoutError(f"Absolute or drive-qualified path is forbidden: {value!r}")
    parts = value.split("/")
    if single and len(parts) != 1:
        raise LayoutError("Package IDs must be a single path component")
    for part in parts:
        if (
            part in {"", ".", ".."}
            or part.endswith((".", " "))
            or any(ord(c) < 32 or c in '<>:"|?*' for c in part)
            or _DEVICE.match(part)
            or path_key(part) in RESERVED_NAMES
            or part.startswith(".kernel-")
        ):
            raise LayoutError(f"Unsafe or reserved path component: {part!r}")
    return "/".join(parts)


def validate_roles(value: Any, required: frozenset[str]) -> dict[str, str]:
    if not isinstance(value, dict) or not required.issubset(value):
        raise LayoutError("Role mappings must be an object containing all required roles")
    result: dict[str, str] = {}
    keys: list[str] = []
    for role, path in value.items():
        if not isinstance(role, str) or not _TOKEN.fullmatch(role):
            raise LayoutError(f"Invalid role name: {role!r}")
        result[role] = relative_path(path)
        key = path_key(result[role])
        if any(
            key == old or key.startswith(old + "/") or old.startswith(key + "/") for old in keys
        ):
            raise LayoutError("Role directories overlap or collide ignoring case")
        keys.append(key)
    return result


def canonical_bytes(value: Any) -> bytes:
    try:
        return json.dumps(
            value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
        ).encode("utf-8")
    except (TypeError, ValueError, UnicodeError) as exc:
        raise LayoutError("Template must contain valid JSON values") from exc


def validate_skill_scopes(value: Any) -> dict[str, str]:
    """Each skill scope owns a separate path beneath the skills role."""
    if not isinstance(value, dict) or set(value) != SKILL_SCOPES:
        raise LayoutError("Skill scopes must contain exactly shared and project")
    return validate_roles(value, SKILL_SCOPES)


def default_template() -> dict[str, Any]:
    """Return a fresh editable copy of the built-in template."""
    return {
        "schema_version": 1,
        "template_id": "kernel-management",
        "version": "1.3.0",
        "management": {
            "roles": {
                "project_index": "project-index",
                "executions": "executions",
                "handoffs": "handoffs",
                "errors": "errors",
                "skills": "skills",
                "knowledge": "knowledge",
                "rules": "rules",
                "templates": "templates",
                "state": "state",
                "docs": "docs",
                "versions": "versions",
                "backups": "backups",
            },
            "skill_scopes": {"shared": "shared", "project": "project"},
            "readme": "# kernel-management\n\n本目录管理执行封包、记录和可替换模板。项目正式模块与整体文档由项目包拥有。\n\n技能库下分别保存公用方法和本项目方法。目录作用域只表达归属，不会自动安装技能、跨项目共享或加载执行代码。\n\n目录清单见 `.kernel-layout.json`；版本管理与备份是独立归属目录，初始化不会自动执行版本控制或备份。\n",
        },
        "packages": {
            "execution": {
                "directories": {
                    "designs": "designs",
                    "docs": "docs",
                    "tests": "tests",
                    "checks": "checks",
                },
                "readme": "# 执行封包\n\n一次执行的设计方案和执行级资料归属于本包。每个设计模型单独封包。\n",
            },
            "design": {
                "directories": {"flows": "flows", "docs": "docs"},
                "readme": "# designs\n\n保存本方案的设计文档及其执行流。采用、比较与业务状态由原内核账本或明确记录拥有。\n",
            },
            "flow": {
                "directories": {"attempts": "attempts", "docs": "docs"},
                "readme": "# flows\n\n本流的多次尝试分别留存；失败或结果未知的尝试不覆盖。\n",
            },
            "attempt": {
                "directories": {"workspace": "workspace", "tests": "tests", "docs": "docs"},
                "readme": "# 执行尝试\n\n工作区、测试和过程文档分别保存。目录分离不构成操作系统级沙盒；本清单不宣称任务已执行或已通过测试。\n",
            },
        },
    }


@dataclass(frozen=True, init=False)
class LayoutTemplate:
    """Validated template stored as immutable JSON bytes."""

    _content: bytes

    def __init__(self, value: Mapping[str, Any]):
        if not isinstance(value, Mapping):
            raise LayoutError("Template must be a JSON object")
        document = deepcopy(dict(value))
        if set(document) != {"schema_version", "template_id", "version", "management", "packages"}:
            raise LayoutError("Unknown or missing template fields")
        if type(document["schema_version"]) is not int or document["schema_version"] != 1:
            raise LayoutError("Unsupported template schema_version")
        for field in ("template_id", "version"):
            if not isinstance(document[field], str) or not _TOKEN.fullmatch(document[field]):
                raise LayoutError(f"Invalid template {field}")
        management = document["management"]
        if (
            not isinstance(management, dict)
            or not {"roles", "readme"}.issubset(management)
            or set(management) - {"roles", "readme", "skill_scopes"}
        ):
            raise LayoutError("Management needs roles and readme")
        management["roles"] = validate_roles(management["roles"], MANAGEMENT_ROLES)
        if "skill_scopes" in management:
            management["skill_scopes"] = validate_skill_scopes(management["skill_scopes"])
        packages = document["packages"]
        if not isinstance(packages, dict) or set(packages) != set(PACKAGE_ROLES):
            raise LayoutError("Template must define all four package kinds")
        for kind, required in PACKAGE_ROLES.items():
            definition = packages[kind]
            if not isinstance(definition, dict) or set(definition) != {"directories", "readme"}:
                raise LayoutError(f"Package {kind} needs directories and readme")
            definition["directories"] = validate_roles(definition["directories"], required)
        for definition in [management, *packages.values()]:
            if not isinstance(definition["readme"], str):
                raise LayoutError("README content must be text")
        object.__setattr__(self, "_content", canonical_bytes(document))

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> LayoutTemplate:
        return cls(value)

    def to_dict(self) -> dict[str, Any]:
        return json.loads(self._content)

    @property
    def template_id(self) -> str:
        return self.to_dict()["template_id"]

    @property
    def version(self) -> str:
        return self.to_dict()["version"]

    @property
    def digest(self) -> str:
        return hashlib.sha256(self._content).hexdigest()


def builtin_template() -> LayoutTemplate:
    return LayoutTemplate(default_template())
