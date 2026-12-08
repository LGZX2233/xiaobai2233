"""Scoped skill catalogs with exact source identities and installed framework defaults."""

from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .safe_io import SkillGrowthError, checked_root, path_in, read_bytes, read_json

ID = re.compile(r"[a-z][a-z0-9-]{0,63}\Z")
VERSION = re.compile(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\Z")


def require_id(value: Any) -> str:
    if not isinstance(value, str) or not ID.fullmatch(value):
        raise SkillGrowthError("invalid skill id")
    return value


def require_version(value: Any) -> str:
    if not isinstance(value, str) or not VERSION.fullmatch(value):
        raise SkillGrowthError("version must be an exact major.minor.patch label")
    return value


def body_metadata(body: str) -> tuple[str, str]:
    if not isinstance(body, str) or "\0" in body or len(body.encode("utf-8")) > 524288:
        raise SkillGrowthError("invalid or oversized skill body")
    match = re.match(r"\A---\r?\n(.*?)\r?\n---(?:\r?\n|$)", body, re.S)
    if not match:
        raise SkillGrowthError("SKILL.md requires front matter")
    header = match.group(1)
    names = re.findall(r"^name:\s*[\"']?([a-z][a-z0-9-]*)[\"']?\s*$", header, re.M)
    versions = re.findall(r"^\s+skill-version:\s*[\"']?([0-9]+\.[0-9]+\.[0-9]+)[\"']?\s*$", header, re.M)
    descriptions = re.findall(r"^description:\s*(\S.*?)\s*$", header, re.M)
    if len(names) != 1 or len(versions) != 1 or len(descriptions) != 1:
        raise SkillGrowthError("front matter requires unique name, description and metadata skill-version")
    return require_id(names[0]), require_version(versions[0])


@dataclass(frozen=True)
class ExactSkill:
    skill_id: str
    version: str
    source: str
    body: str
    body_digest: str
    scope: str

    @property
    def digest(self) -> str:
        return self.body_digest

    def as_dict(self, *, include_body: bool = False) -> dict[str, Any]:
        result = {"skill_id": self.skill_id, "version": self.version, "source": self.source, "body_digest": self.body_digest, "scope": self.scope}
        if include_body:
            result["body"] = self.body
        return result


LAYOUT_MANIFEST = ".kernel-layout.json"
_LEGACY_BASE = "kernel-management/skills/{scope}"
FRAMEWORK_BASE = "project-package/skills"
_BUNDLED_BASE = "_resources/skills"
SCOPES = ("project", "shared", "framework")


def _resolve_skills_base(root: Path, scope: str) -> str:
    """Resolve the scoped skill base for *root*.

    New workspaces initialized by ``project_kernel.workspace_layout`` register
    their skill libraries in ``.kernel-layout.json`` (e.g. ``skills/shared``);
    the historical repository layout keeps ``kernel-management/skills/<scope>``.
    Resolving through the layout manifest makes the two toolchains interop-
    erable instead of leaving a fresh workspace with a catalog that can never
    read its own skills.
    """
    if path_in(root, LAYOUT_MANIFEST).exists():
        manifest = read_json(root, LAYOUT_MANIFEST)
        if not isinstance(manifest, dict):
            raise SkillGrowthError("invalid layout manifest")
        paths = manifest.get("skill_library_paths")
        if isinstance(paths, dict) and scope in paths:
            base = paths[scope]
            if not isinstance(base, str) or not base.rstrip("/") or "." in base.split("/"):
                raise SkillGrowthError("invalid skill library path in layout manifest")
            path_in(root, base)
            return base.rstrip("/")
    return FRAMEWORK_BASE if scope == "framework" else _LEGACY_BASE.format(scope=scope)


class Catalog:
    def __init__(self, root: str | Path, scope: str = "project"):
        self.root = checked_root(root)
        if scope not in SCOPES:
            raise SkillGrowthError("scope must explicitly be project, shared or framework")
        self.scope = scope
        self.base = _resolve_skills_base(self.root, scope)
        self.registry_path = f"{self.base}/registry.json"
        self._read_root = self.root
        self._read_base = self.base
        self.bundled_fallback = False
        if scope == "framework" and not path_in(self.root, self.registry_path).exists():
            package = checked_root(Path(__file__).parents[1])
            if path_in(package, f"{_BUNDLED_BASE}/registry.json").exists():
                self._read_root = package
                self._read_base = _BUNDLED_BASE
                self.bundled_fallback = True

    def available(self) -> bool:
        """A pending local adoption is observable even if its registry is missing."""
        return (path_in(self.root, f"{self.base}/.skill-growth-pending.json").exists()
                or path_in(self._read_root, f"{self._read_base}/registry.json").exists())

    def _source_path(self, source: str) -> str:
        # A relocated framework registry may retain the canonical portable source IDs.
        bases = (self.base, FRAMEWORK_BASE) if self.scope == "framework" else (self.base,)
        for base in sorted(bases, key=len, reverse=True):
            if source.startswith(base + "/"):
                return f"{self._read_base}/{source[len(base) + 1:]}"
        raise SkillGrowthError("skill source outside its scoped owner")

    def source_path(self, source: str) -> Path:
        return path_in(self._read_root, self._source_path(source))

    def registry(self, *, _allow_pending: bool = False) -> dict[str, Any]:
        if not _allow_pending and path_in(self.root, f"{self.base}/.skill-growth-pending.json").exists():
            raise SkillGrowthError("catalog has pending adoption synchronization; retry the exact adoption")
        value = read_json(self._read_root, f"{self._read_base}/registry.json")
        self.validate_registry(value)
        return value

    def validate_registry(self, value: dict[str, Any]) -> None:
        """Check registered owners and their callable names within this library."""
        if not isinstance(value, dict) or value.get("schema_version") != 1 or value.get("scope") != self.scope or not isinstance(value.get("skills"), list):
            raise SkillGrowthError("invalid scoped skill registry")
        owners: dict[str, str] = {}
        destinations: dict[Path, str] = {}
        for item in value["skills"]:
            if not isinstance(item, dict):
                raise SkillGrowthError("invalid registry entry")
            skill_id = require_id(item.get("skill_id"))
            alias = require_id(item.get("discovery_name", skill_id))
            for name in {skill_id, alias}:
                if name in owners:
                    raise SkillGrowthError(
                        f"duplicate catalog name {name!r} in {self.scope}: {owners[name]} and {skill_id}"
                    )
                owners[name] = skill_id
            entry = item.get("discovery_entry")
            if entry is not None:
                if not isinstance(entry, str):
                    raise SkillGrowthError("invalid discovery destination")
                path_in(self.root, entry)
                destination = Path(entry)
                if destination in destinations:
                    raise SkillGrowthError(
                        f"duplicate discovery destination {entry!r} in {self.scope}: "
                        f"{destinations[destination]} and {skill_id}"
                    )
                destinations[destination] = skill_id
            require_version(item.get("version"))
            source = item.get("source")
            if not isinstance(source, str) or not source.endswith("/SKILL.md"):
                raise SkillGrowthError("skill source outside its scoped owner")
            relative = self._source_path(source)
            if not relative.startswith(f"{self._read_base}/{skill_id}/"):
                raise SkillGrowthError("skill source outside its scoped owner")
            path_in(self._read_root, relative)

    def check_discovery_destination(self, relative: str) -> None:
        """Protect local management ownership and higher-priority framework overrides."""
        destination = Path(relative)
        managed = destination.is_relative_to("kernel-management/.agents/skills")
        if not managed and not (self.scope == "framework" and destination.is_relative_to(".agents/skills")):
            return
        for other_scope in ("project", "shared"):
            if other_scope == self.scope:
                continue
            other = Catalog(self.root, other_scope)
            if other.available():
                for item in other.registry()["skills"]:
                    entry = item.get("discovery_entry")
                    if isinstance(entry, str) and Path(entry) == destination:
                        raise SkillGrowthError(
                            f"discovery destination {relative!r} is registered to {other_scope}/{item['skill_id']}"
                        )

    def get(self, skill_id: str, *, _allow_pending: bool = False) -> ExactSkill:
        require_id(skill_id)
        for item in self.registry(_allow_pending=_allow_pending)["skills"]:
            if item["skill_id"] == skill_id:
                data = read_bytes(self._read_root, self._source_path(item["source"]))
                try:
                    body = data.decode("utf-8")
                except UnicodeError as exc:
                    raise SkillGrowthError("skill body must be UTF-8") from exc
                if body_metadata(body) != (skill_id, item["version"]):
                    raise SkillGrowthError("registry and exact body metadata differ")
                digest = hashlib.sha256(data).hexdigest()
                if item.get("body_digest", None if self.scope == "framework" else digest) != digest:
                    raise SkillGrowthError("registry body digest differs")
                return ExactSkill(skill_id, item["version"], item["source"], body, digest, self.scope)
        raise KeyError(skill_id)

    def list(self) -> list[ExactSkill]:
        return [self.get(item["skill_id"]) for item in self.registry()["skills"]]
