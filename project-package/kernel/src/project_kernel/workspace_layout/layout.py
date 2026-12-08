"""Filesystem layout manager for execution records and their documents."""

from __future__ import annotations

import json
import os
import shutil
from copy import deepcopy
from pathlib import Path
from typing import Any, Mapping

from .templates import (
    MANAGEMENT_ROLES,
    PACKAGE_ROLES,
    LayoutError,
    LayoutTemplate,
    builtin_template,
    path_key,
    relative_path,
    validate_roles,
    validate_skill_scopes,
)

LAYOUT_MANIFEST = ".kernel-layout.json"
PACKAGE_MANIFEST = ".kernel-package.json"
_PACKAGE_PARENT = {"design": "execution", "flow": "design", "attempt": "flow"}
_PACKAGE_PARENT_ROLE = {"design": "designs", "flow": "flows", "attempt": "attempts"}


def _json_file(path: Path) -> dict[str, Any]:
    if _is_link(path):
        raise LayoutError(f"Manifest must not be a symlink or junction: {path}")
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Cannot read layout manifest: {path}") from exc
    if not isinstance(value, dict):
        raise LayoutError(f"Invalid layout manifest: {path}")
    return value


def _write_json_exclusive(path: Path, value: Mapping[str, Any]) -> None:
    data = json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
    with path.open("x", encoding="utf-8", newline="\n") as stream:
        stream.write(data)


class WorkspaceLayout:
    """Initialize and create packages within one kernel management root.

    This manages directories and descriptive metadata only. It does not create
    business revisions, execute tests, back up data, or provide an OS sandbox.
    """

    def __init__(self, root: str | os.PathLike[str]):
        self.root = Path(root).expanduser().absolute()

    @classmethod
    def initialize(
        cls,
        root: str | os.PathLike[str],
        template: LayoutTemplate | Mapping[str, Any] | None = None,
    ) -> WorkspaceLayout:
        manager = cls(root)
        selected = _as_template(template) if template is not None else builtin_template()
        manager._assert_no_symlinks(manager.root)
        manager.root.mkdir(parents=True, exist_ok=True)
        manager._assert_no_symlinks(manager.root)
        manifest_path = manager.root / LAYOUT_MANIFEST
        if _is_link(manifest_path):
            raise LayoutError("Management manifest must be a real file")
        if manifest_path.exists():
            manifest = manager._read_layout_manifest()
            if template is not None and manifest["template_digest"] != selected.digest:
                raise LayoutError("Management root is initialized; use set_template explicitly")
            return manager

        if any(manager.root.iterdir()):
            raise LayoutError("Initialization requires an empty management root")

        document = selected.to_dict()
        role_paths = document["management"]["roles"]
        manager._create_role_directories(manager.root, role_paths)
        (manager.root / "README.md").write_text(
            document["management"]["readme"], encoding="utf-8", newline="\n"
        )
        record = manager._template_metadata(selected)
        record.update(
            {
                "schema_version": 1,
                "package_kind": "management",
                "root_path": ".",
                "role_paths": role_paths,
                "management_template_digest": selected.digest,
                "template_history": [manager._template_metadata(selected)],
            }
        )
        scopes = document["management"].get("skill_scopes")
        if scopes is not None:
            skills_root = manager._safe_join(manager.root, role_paths["skills"], create=False)
            manager._create_role_directories(skills_root, scopes)
            manager._register_skill_metadata(record, scopes, source="template")
        _write_json_exclusive(manifest_path, record)
        return manager

    def inspect(self) -> dict[str, Any]:
        manifest = self._read_layout_manifest()
        packages: list[dict[str, Any]] = []
        for directory, dirnames, filenames in os.walk(self.root, followlinks=False):
            base = Path(directory)
            self._assert_no_symlinks(base)
            for name in list(dirnames):
                child = base / name
                if _is_link(child):
                    raise LayoutError(f"Symlink inside management root: {child}")
            for name in filenames:
                if _is_link(base / name):
                    raise LayoutError(f"Symlink inside management root: {base / name}")
            if PACKAGE_MANIFEST in filenames:
                package = _json_file(base / PACKAGE_MANIFEST)
                self._validate_record(package, package=True)
                self._validate_package_location(base, package)
                packages.append(
                    {
                        "package_kind": package["package_kind"],
                        "identity": package["identity"],
                        "package_id": package["identity"],
                        "path": base.relative_to(self.root).as_posix(),
                        "template_id": package["template_id"],
                        "template_version": package["template_version"],
                        "template_digest": package["template_digest"],
                        "parent": package["parent"],
                    }
                )
        packages.sort(key=lambda item: (item["package_kind"], item["path"].casefold()))
        libraries = {
            scope: str(self.skill_library(scope))
            for scope in manifest.get("skill_library_paths", {})
        }
        return {"management": manifest, "packages": packages, "skill_libraries": libraries}

    def skill_library(self, scope: str) -> Path:
        """Return the registered real directory for shared or project skills."""
        if scope not in {"shared", "project"}:
            raise LayoutError("Unknown skill scope; use shared or project")
        manifest = self._read_layout_manifest()
        paths = manifest.get("skill_library_paths", {})
        if not paths:
            raise LayoutError(
                "Skill scopes are not registered; call ensure_skill_scopes explicitly"
            )
        path = self._safe_join(self.root, paths[scope], create=False)
        return self._safe_existing_directory(path)

    def ensure_skill_scopes(self, scopes: Mapping[str, str] | None = None) -> dict[str, Path]:
        """Explicitly register scopes in legacy roots, preserving existing bytes.

        This creates only missing scope directories. Existing registrations are
        immutable here; relocation needs a separately designed migration.
        """
        manifest = self._read_layout_manifest()
        requested = validate_skill_scopes(dict(scopes)) if scopes is not None else None
        if manifest.get("skill_library_paths"):
            saved = manifest["skill_scope_registration"]["scope_paths"]
            if requested is not None and requested != saved:
                raise LayoutError(
                    "Skill scopes are already registered; changing them requires migration"
                )
            return {scope: self.skill_library(scope) for scope in saved}
        if requested is None:
            requested = validate_skill_scopes(
                manifest["template_snapshot"]["management"].get(
                    "skill_scopes", {"shared": "shared", "project": "project"}
                )
            )
        skills_root = self._safe_join(self.root, manifest["role_paths"]["skills"], create=False)
        # Check all proposed paths before creating any directory.
        for relative in requested.values():
            self._safe_join(skills_root, relative, create=False)
        self._create_role_directories(skills_root, requested)
        self._register_skill_metadata(manifest, requested, source="explicit")
        self._atomic_write_layout(manifest)
        return {scope: self.skill_library(scope) for scope in requested}

    @staticmethod
    def _register_skill_metadata(
        manifest: dict[str, Any], scopes: Mapping[str, str], *, source: str
    ) -> None:
        manifest["skill_scope_registration"] = {
            "schema_version": 1,
            "source": source,
            "scope_paths": dict(scopes),
        }
        skills = manifest["role_paths"]["skills"]
        manifest["skill_library_paths"] = {
            scope: f"{skills}/{relative}" for scope, relative in scopes.items()
        }

    def set_template(self, template: LayoutTemplate | Mapping[str, Any]) -> dict[str, Any]:
        selected = _as_template(template)
        manifest = self._read_layout_manifest()
        history = manifest.get(
            "template_history",
            [self._template_metadata(LayoutTemplate.from_dict(manifest["template_snapshot"]))],
        )
        for previous in history:
            if (
                previous["template_id"] == selected.template_id
                and previous["template_version"] == selected.version
                and previous["template_digest"] != selected.digest
            ):
                raise LayoutError("A template ID/version cannot be redefined; use a new version")
        if not any(previous["template_digest"] == selected.digest for previous in history):
            history.append(self._template_metadata(selected))
        manifest.update(self._template_metadata(selected))
        manifest["template_history"] = history
        manifest["active_template_digest"] = selected.digest
        self._atomic_write_layout(manifest)
        return deepcopy(manifest)

    def create_execution(self, execution_id: str) -> Path:
        return self._create_package("execution", execution_id, None)

    def create_design(self, execution_id: str, design_id: str) -> Path:
        return self._create_child("design", design_id, "execution", execution_id)

    def create_flow(self, execution_id: str, design_id: str, flow_id: str) -> Path:
        design = self._find_package("design", design_id, {"execution": execution_id})
        return self._create_package("flow", flow_id, design)

    def create_attempt(
        self,
        execution_id: str,
        design_id: str,
        flow_id: str,
        attempt_id: str,
    ) -> Path:
        flow = self._find_package("flow", flow_id, {"execution": execution_id, "design": design_id})
        return self._create_package("attempt", attempt_id, flow)

    def _create_child(
        self,
        kind: str,
        package_id: str,
        parent_kind: str,
        parent_id: str,
    ) -> Path:
        parent = self._find_package(parent_kind, parent_id)
        return self._create_package(kind, package_id, parent)

    def _create_package(
        self, kind: str, package_id: str, parent: tuple[Path, dict[str, Any]] | None
    ) -> Path:
        if kind not in PACKAGE_ROLES:
            raise LayoutError(f"Unknown package kind: {kind}")
        package_id = relative_path(package_id, single=True)
        layout = self._read_layout_manifest()
        # Every newly created package captures the active template. Its
        # location is still determined by its parent's frozen role mapping.
        template = LayoutTemplate.from_dict(layout["template_snapshot"])
        document = template.to_dict()
        if kind == "execution":
            executions = relative_path(layout["role_paths"]["executions"])
            parent_root = self.root
            parent_path = executions
            parent_record = None
        else:
            if parent is None:
                raise LayoutError(f"{kind} package requires its parent package")
            parent_root, parent_record = parent
            self._assert_inside_root(parent_root)
            role = _PACKAGE_PARENT_ROLE[kind]
            parent_path = relative_path(parent_record["role_paths"][role])

        parent_root = self._safe_existing_directory(parent_root)
        base = self._safe_join(parent_root, parent_path, create=True)
        self._assert_unique_child_name(base, package_id)
        target = self._safe_join(base, package_id, create=False)
        if target.exists():
            raise LayoutError(f"Package already exists: {target}")

        definition = document["packages"][kind]
        role_paths = definition["directories"]
        parent_data = None
        if parent_record is not None:
            parent_data = {
                "package_kind": parent_record["package_kind"],
                "kind": parent_record["package_kind"],
                "identity": parent_record["identity"],
                "package_id": parent_record["identity"],
                "path": parent_root.relative_to(self.root).as_posix(),
            }
        target.mkdir()
        try:
            self._create_role_directories(target, role_paths)
            (target / "README.md").write_text(definition["readme"], encoding="utf-8", newline="\n")
            record = self._template_metadata(template)
            record.update(
                {
                    "schema_version": 1,
                    "package_kind": kind,
                    "identity": package_id,
                    "package_id": package_id,
                    "role_paths": role_paths,
                    "parent": parent_data,
                    "package_path": target.relative_to(self.root).as_posix(),
                }
            )
            _write_json_exclusive(target / PACKAGE_MANIFEST, record)
        except Exception:
            shutil.rmtree(target, ignore_errors=True)
            raise
        return target

    def _find_package(
        self, kind: str, package_id: str, ancestors: Mapping[str, str] | None = None
    ) -> tuple[Path, dict[str, Any]]:
        self._read_layout_manifest()
        package_id = relative_path(package_id, single=True)
        if ancestors:
            ancestors = {key: relative_path(value, single=True) for key, value in ancestors.items()}
        matches: list[tuple[Path, dict[str, Any]]] = []
        for directory, dirnames, filenames in os.walk(self.root, followlinks=False):
            base = Path(directory)
            for name in list(dirnames):
                if _is_link(base / name):
                    raise LayoutError(f"Symlink inside management root: {base / name}")
            for name in filenames:
                if _is_link(base / name):
                    raise LayoutError(f"Symlink inside management root: {base / name}")
            if PACKAGE_MANIFEST not in filenames:
                continue
            path = base / PACKAGE_MANIFEST
            record = _json_file(path)
            self._validate_record(record, package=True)
            self._validate_package_location(base, record)
            if record["package_kind"] != kind or path_key(record["identity"]) != path_key(
                package_id
            ):
                continue
            if ancestors and not self._ancestors_match(record, ancestors):
                continue
            matches.append((base, record))
        if len(matches) != 1:
            reason = "not found" if not matches else "ambiguous"
            raise LayoutError(f"{kind} package {package_id!r} {reason}")
        return matches[0]

    def _ancestors_match(self, record: dict[str, Any], expected: Mapping[str, str]) -> bool:
        found: set[str] = set()
        parent = record.get("parent")
        while parent:
            kind = parent["package_kind"]
            found.add(kind)
            if kind in expected and path_key(parent["identity"]) != path_key(expected[kind]):
                return False
            parent_path = parent["path"]
            base = self._safe_join(self.root, parent_path, create=False)
            parent_record = _json_file(base / PACKAGE_MANIFEST)
            self._validate_record(parent_record, package=True)
            parent = parent_record.get("parent")
        return set(expected).issubset(found)

    def _validate_package_location(self, base: Path, record: dict[str, Any]) -> None:
        """Require the fixed execution→design→flow→attempt owner chain.

        A parent kind always decreases in this finite chain, so malformed
        references cannot create unbounded traversal or point to a sibling.
        """
        self._assert_inside_root(base)
        self._assert_no_symlinks(base)
        relative = base.relative_to(self.root).as_posix()
        if record["package_path"] != relative or record["identity"] != base.name:
            raise LayoutError("Package identity/path does not match its directory")
        kind = record["package_kind"]
        parent = record["parent"]
        if kind == "execution":
            if parent is not None:
                raise LayoutError("Execution packages cannot have a package parent")
            management = self._read_layout_manifest()
            owner_base = self.root
            owner_role = management["role_paths"]["executions"]
        else:
            if not isinstance(parent, dict):
                raise LayoutError("Non-execution packages require a parent reference")
            if parent.get("package_kind") != _PACKAGE_PARENT[kind]:
                raise LayoutError("Package parent kind is invalid")
            parent_path = relative_path(parent.get("path"))
            owner_base = self._safe_join(self.root, parent_path, create=False)
            owner_record = _json_file(owner_base / PACKAGE_MANIFEST)
            self._validate_record(owner_record, package=True)
            if owner_record["package_kind"] != parent["package_kind"] or owner_record[
                "identity"
            ] != parent.get("identity"):
                raise LayoutError("Package parent identity does not match its manifest")
            self._validate_package_location(owner_base, owner_record)
            owner_role = owner_record["role_paths"][_PACKAGE_PARENT_ROLE[kind]]
        expected = owner_base.joinpath(*relative_path(owner_role).split("/"), record["identity"])
        if base != expected:
            raise LayoutError("Package is outside its declared parent role directory")

    def _validate_record(self, record: dict[str, Any], *, package: bool) -> None:
        required = {
            "schema_version",
            "package_kind",
            "template_id",
            "template_version",
            "template_digest",
            "template_snapshot",
            "role_paths",
        }
        if package:
            required |= {"identity", "parent", "package_path"}
        if (
            not required.issubset(record)
            or type(record["schema_version"]) is not int
            or record["schema_version"] != 1
        ):
            raise LayoutError("Malformed layout/package manifest")
        if not isinstance(record["package_kind"], str):
            raise LayoutError("Package kind must be a string")
        if package and record["package_kind"] not in PACKAGE_ROLES:
            raise LayoutError("Unknown package kind in manifest")
        if not package and record["package_kind"] != "management":
            raise LayoutError("Expected management manifest")
        try:
            template = LayoutTemplate.from_dict(record["template_snapshot"])
        except (KeyError, TypeError) as exc:
            raise LayoutError("Invalid template snapshot") from exc
        if (
            template.template_id != record["template_id"]
            or template.version != record["template_version"]
            or template.digest != record["template_digest"]
        ):
            raise LayoutError("Template snapshot metadata or digest does not match")
        required_roles = PACKAGE_ROLES[record["package_kind"]] if package else MANAGEMENT_ROLES
        paths = record["role_paths"]
        if not isinstance(paths, dict) or not required_roles.issubset(paths):
            raise LayoutError("Manifest is missing required role paths")
        validate_roles(paths, required_roles)
        if package:
            identity = relative_path(record["identity"], single=True)
            if record.get("package_id") != identity:
                raise LayoutError("Package identity aliases disagree")
            relative_path(record["package_path"])
            expected_roles = template.to_dict()["packages"][record["package_kind"]]["directories"]
            if paths != expected_roles:
                raise LayoutError("Package role paths do not match its immutable template snapshot")
            parent = record["parent"]
            if parent is not None:
                if not isinstance(parent, dict) or not {
                    "package_kind",
                    "kind",
                    "identity",
                    "package_id",
                    "path",
                }.issubset(parent):
                    raise LayoutError("Malformed parent reference")
                if (
                    parent["kind"] != parent["package_kind"]
                    or parent["package_id"] != parent["identity"]
                ):
                    raise LayoutError("Package parent aliases disagree")
                relative_path(parent["identity"], single=True)
                relative_path(parent["path"])
        else:
            history = record.get("template_history")
            if not isinstance(history, list) or not history:
                raise LayoutError("Management manifest requires template history")
            seen: dict[tuple[str, str], str] = {}
            for previous in history:
                if not isinstance(previous, dict):
                    raise LayoutError("Invalid template history entry")
                try:
                    saved = LayoutTemplate.from_dict(previous["template_snapshot"])
                except (KeyError, TypeError) as exc:
                    raise LayoutError("Invalid template history snapshot") from exc
                if self._template_metadata(saved) != previous:
                    raise LayoutError("Template history metadata does not match its snapshot")
                key = (saved.template_id, saved.version)
                if key in seen and seen[key] != saved.digest:
                    raise LayoutError("Template history contains a redefined version")
                seen[key] = saved.digest
            if seen.get((template.template_id, template.version)) != template.digest:
                raise LayoutError("Active template is missing from template history")
            original = history[0]
            if (
                record.get("management_template_digest") != original["template_digest"]
                or paths != original["template_snapshot"]["management"]["roles"]
            ):
                raise LayoutError("Management paths do not match their initialization snapshot")
            registration = record.get("skill_scope_registration")
            library_paths = record.get("skill_library_paths")
            original_scopes = original["template_snapshot"]["management"].get("skill_scopes")
            if registration is None and library_paths is None:
                if original_scopes is not None:
                    raise LayoutError("Skill scope registration is missing")
                return
            if (
                not isinstance(registration, dict)
                or set(registration) != {"schema_version", "source", "scope_paths"}
                or type(registration["schema_version"]) is not int
                or registration["schema_version"] != 1
                or registration["source"] not in {"template", "explicit"}
            ):
                raise LayoutError("Invalid skill scope registration")
            scope_paths = validate_skill_scopes(registration["scope_paths"])
            if registration["source"] == "template" and scope_paths != original_scopes:
                raise LayoutError("Skill scopes do not match the initialization template")
            expected = {
                scope: f"{paths['skills']}/{relative}" for scope, relative in scope_paths.items()
            }
            if library_paths != expected:
                raise LayoutError("Skill library paths do not match their registered owner")

    def _read_layout_manifest(self) -> dict[str, Any]:
        self._assert_no_symlinks(self.root)
        manifest = _json_file(self.root / LAYOUT_MANIFEST)
        self._validate_record(manifest, package=False)
        return manifest

    def _template_metadata(self, template: LayoutTemplate) -> dict[str, Any]:
        return {
            "template_id": template.template_id,
            "template_version": template.version,
            "template_digest": template.digest,
            "template_snapshot": template.to_dict(),
        }

    def _create_role_directories(self, base: Path, role_paths: Mapping[str, str]) -> None:
        targets: list[Path] = []
        for value in role_paths.values():
            target = self._safe_join(base, value, create=True)
            if target not in targets:
                targets.append(target)

    def _safe_join(self, base: Path, relative: str, *, create: bool) -> Path:
        relative = relative_path(relative)
        base = self._safe_existing_directory(base)
        current = base
        for part in relative.split("/"):
            self._assert_unique_child_name(current, part)
            current = current / part
            if current.exists() or _is_link(current):
                if _is_link(current):
                    raise LayoutError(f"Symlink path component is forbidden: {current}")
                if not current.is_dir():
                    raise LayoutError(f"Expected directory: {current}")
            elif create:
                current.mkdir()
        self._assert_inside_root(current)
        return current

    def _safe_existing_directory(self, path: Path) -> Path:
        path = path.absolute()
        if not path.exists() or _is_link(path) or not path.is_dir():
            raise LayoutError(f"Expected an existing real directory: {path}")
        self._assert_no_symlinks(path)
        self._assert_inside_root(path)
        return path

    def _assert_inside_root(self, path: Path) -> None:
        root = self.root.resolve()
        try:
            resolved = path.resolve(strict=False)
            resolved.relative_to(root)
        except (OSError, ValueError) as exc:
            raise LayoutError(f"Path escapes management root: {path}") from exc

    @staticmethod
    def _assert_no_symlinks(path: Path) -> None:
        current = path
        while True:
            if _is_link(current):
                raise LayoutError(f"Symlink path is forbidden: {current}")
            parent = current.parent
            if parent == current:
                break
            current = parent

    @staticmethod
    def _assert_unique_child_name(parent: Path, child_name: str) -> None:
        if not parent.exists():
            return
        key = path_key(child_name)
        for child in parent.iterdir():
            if path_key(child.name) == key and child.name != child_name:
                raise LayoutError(f"Case/Unicode path collision: {child.name!r} vs {child_name!r}")

    def _atomic_write_layout(self, manifest: Mapping[str, Any]) -> None:
        path = self.root / LAYOUT_MANIFEST
        temporary = self.root / f"{LAYOUT_MANIFEST}.tmp"
        if temporary.exists() or _is_link(temporary):
            raise LayoutError("Refusing to overwrite an existing temporary manifest")
        _write_json_exclusive(temporary, manifest)
        try:
            os.replace(temporary, path)
        except Exception:
            temporary.unlink(missing_ok=True)
            raise


def _as_template(value: LayoutTemplate | Mapping[str, Any]) -> LayoutTemplate:
    return value if isinstance(value, LayoutTemplate) else LayoutTemplate.from_dict(value)


def _is_link(path: Path) -> bool:
    return path.is_symlink() or (hasattr(path, "is_junction") and path.is_junction())
