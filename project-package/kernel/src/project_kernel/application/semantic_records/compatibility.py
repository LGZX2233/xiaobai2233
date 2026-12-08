"""Pure compatibility checks for versioned module-package candidates.

The checker deliberately does not install a package, change a project pin, or
run migration code.  It compares a caller-owned candidate manifest with
caller-observed current-module, dependency, capability, and migration state.
Missing evidence is reported as ``unknown``; only explicit contradictions are
``incompatible``.  The result is descriptive and never an adoption decision.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Mapping

SCHEMA_VERSION = "module_package.v1"
STATUSES = frozenset({"compatible", "incompatible", "unknown"})
_IDENTIFIER = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_SEMVER_IDENTIFIER = r"(?:0|[1-9][0-9]*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
_SEMVER = re.compile(
    r"^(0|[1-9][0-9]*)\."
    r"(0|[1-9][0-9]*)\."
    r"(0|[1-9][0-9]*)"
    rf"(?:-{_SEMVER_IDENTIFIER}(?:\.{_SEMVER_IDENTIFIER})*)?"
    r"(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$"
)
_DIGEST = re.compile(r"^[a-f0-9]{64}$")
_OBSERVATION_STATES = frozenset(
    {"not_required", "verified_success", "verified_failure", "pending", "unknown"}
)


def _identifier(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _IDENTIFIER.fullmatch(value):
        raise ValueError(f"{label} must be a Kernel identifier")
    return value


def _text(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value or "\0" in value or value != value.strip():
        raise ValueError(f"{label} must be non-empty text")
    return value


def _semver(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _SEMVER.fullmatch(value):
        raise ValueError(f"{label} must be a semantic version")
    return value


def _digest(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _DIGEST.fullmatch(value):
        raise ValueError(f"{label} must be a lowercase sha256 digest")
    return value


def _only(value: Mapping[str, Any], allowed: set[str], label: str) -> None:
    if any(not isinstance(key, str) for key in value):
        raise ValueError(f"{label} field names must be text")
    unknown = set(value) - allowed
    if unknown:
        raise ValueError(f"{label} contains unknown fields: {', '.join(sorted(unknown))}")


def _dependency_list(value: Any, label: str) -> tuple[tuple[str, str, str, str], ...]:
    if not isinstance(value, list):
        raise ValueError(f"{label} must be an array")
    seen: set[str] = set()
    result: list[tuple[str, str, str, str]] = []
    for index, item in enumerate(value):
        if not isinstance(item, Mapping):
            raise ValueError(f"{label}[{index}] must be an object")
        _only(item, {"module_id", "package_id", "version", "digest"}, f"{label}[{index}]")
        module_id = _identifier(item.get("module_id"), f"{label}[{index}].module_id")
        package_id = _identifier(item.get("package_id"), f"{label}[{index}].package_id")
        version = _semver(item.get("version"), f"{label}[{index}].version")
        digest = _digest(item.get("digest"), f"{label}[{index}].digest")
        if module_id in seen:
            raise ValueError(f"{label} contains duplicate dependency {module_id!r}")
        seen.add(module_id)
        result.append((module_id, package_id, version, digest))
    return tuple(result)


def _capabilities(value: Any, label: str) -> tuple[str, ...]:
    if not isinstance(value, list):
        raise ValueError(f"{label} must be an array")
    seen: set[str] = set()
    result: list[str] = []
    for index, item in enumerate(value):
        capability = _text(item, f"{label}[{index}]")
        if capability in seen:
            raise ValueError(f"{label} contains duplicate capability {capability!r}")
        seen.add(capability)
        result.append(capability)
    return tuple(result)


def _outcome(value: Any, label: str) -> str:
    if not isinstance(value, str) or value not in _OBSERVATION_STATES:
        raise ValueError(f"{label} must be one of {sorted(_OBSERVATION_STATES)}")
    return value


@dataclass(frozen=True)
class CompatibilityAssessment:
    """A stable, descriptive compatibility result."""

    package_id: str
    module_id: str
    version: str
    digest: str
    status: str
    migration_status: str
    recovery_status: str
    reasons: tuple[str, ...]

    def __post_init__(self) -> None:
        if self.status not in STATUSES:
            raise ValueError("unknown compatibility status")
        if self.migration_status not in _OBSERVATION_STATES:
            raise ValueError("unknown migration status")
        if self.recovery_status not in _OBSERVATION_STATES:
            raise ValueError("unknown recovery status")
        if not self.reasons or any(
            not isinstance(reason, str) or not reason for reason in self.reasons
        ):
            raise ValueError("compatibility reasons are required")

    def to_dict(self) -> dict[str, Any]:
        return {
            "package_id": self.package_id,
            "module_id": self.module_id,
            "version": self.version,
            "digest": self.digest,
            "status": self.status,
            "migration_status": self.migration_status,
            "recovery_status": self.recovery_status,
            "reasons": list(self.reasons),
        }


def _package_manifest(value: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise ValueError("module package manifest must be an object")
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
            "required_capabilities",
            "migration",
        },
        "module package manifest",
    )
    if value.get("schema_version") != SCHEMA_VERSION:
        raise ValueError("unsupported module package schema_version")
    package_id = _identifier(value.get("package_id"), "package_id")
    module_id = _identifier(value.get("module_id"), "module_id")
    version = _semver(value.get("version"), "version")
    package_digest = _digest(value.get("digest"), "digest")
    interface_digest = _digest(value.get("interface_digest"), "interface_digest")
    dependencies = _dependency_list(value.get("dependencies"), "dependencies")
    capabilities = _capabilities(value.get("required_capabilities"), "required_capabilities")
    migration = value.get("migration")
    if not isinstance(migration, Mapping):
        raise ValueError("migration must be an object")
    _only(migration, {"required"}, "migration")
    if not isinstance(migration.get("required"), bool):
        raise ValueError("migration.required must be boolean")
    return {
        "package_id": package_id,
        "module_id": module_id,
        "version": version,
        "digest": package_digest,
        "interface_digest": interface_digest,
        "dependencies": dependencies,
        "required_capabilities": capabilities,
        "migration_required": migration["required"],
    }


def _environment(value: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise ValueError("compatibility environment must be an object")
    _only(value, {"current_module", "dependencies", "capabilities", "migration"}, "environment")

    current = value.get("current_module")
    if current is None:
        current_normalized = None
    else:
        if not isinstance(current, Mapping):
            raise ValueError("current_module must be an object")
        _only(
            current,
            {"module_id", "package_id", "version", "digest", "interface_digest"},
            "current_module",
        )
        current_normalized = {
            "module_id": _identifier(current.get("module_id"), "current_module.module_id"),
            "package_id": _identifier(current.get("package_id"), "current_module.package_id"),
            "version": _semver(current.get("version"), "current_module.version"),
            "digest": _digest(current.get("digest"), "current_module.digest"),
            "interface_digest": _digest(
                current.get("interface_digest"), "current_module.interface_digest"
            ),
        }

    dependencies = value.get("dependencies")
    if dependencies is None:
        dependencies_normalized = None
    else:
        if not isinstance(dependencies, Mapping):
            raise ValueError("dependencies inventory must be an object")
        _only(dependencies, {"complete", "pins"}, "dependencies inventory")
        if not isinstance(dependencies.get("complete"), bool):
            raise ValueError("dependencies.complete must be boolean")
        dependencies_normalized = {
            "complete": dependencies["complete"],
            "pins": _dependency_list(dependencies.get("pins"), "dependencies.pins"),
        }

    capabilities = value.get("capabilities")
    if capabilities is None:
        capabilities_normalized = None
    else:
        if not isinstance(capabilities, Mapping):
            raise ValueError("capability inventory must be an object")
        _only(capabilities, {"complete", "available"}, "capability inventory")
        if not isinstance(capabilities.get("complete"), bool):
            raise ValueError("capabilities.complete must be boolean")
        capabilities_normalized = {
            "complete": capabilities["complete"],
            "available": _capabilities(capabilities.get("available"), "capabilities.available"),
        }

    migration = value.get("migration")
    if migration is None:
        migration_normalized = None
    else:
        if not isinstance(migration, Mapping):
            raise ValueError("migration observation must be an object")
        _only(migration, {"status", "recovery_status"}, "migration observation")
        migration_normalized = {
            "status": (
                _outcome(migration["status"], "migration.status") if "status" in migration else None
            ),
            "recovery_status": (
                _outcome(migration["recovery_status"], "migration.recovery_status")
                if "recovery_status" in migration
                else None
            ),
        }
    return {
        "current_module": current_normalized,
        "dependencies": dependencies_normalized,
        "capabilities": capabilities_normalized,
        "migration": migration_normalized,
    }


def assess_module_package(
    package: Mapping[str, Any], environment: Mapping[str, Any]
) -> CompatibilityAssessment:
    """Assess one candidate package against observed environment state.

    The function is pure: it performs no filesystem, network, Store, host, or
    migration operation.  Known conflicts win over unknown gaps so a caller
    cannot hide a concrete incompatibility behind an incomplete inventory.
    """

    candidate = _package_manifest(package)
    observed = _environment(environment)
    incompatible: list[str] = []
    unknown: list[str] = []

    current = observed["current_module"]
    if current is None:
        unknown.append("current module pin is missing")
    else:
        if current["module_id"] != candidate["module_id"]:
            incompatible.append("module identity does not match current module pin")
        if current["interface_digest"] != candidate["interface_digest"]:
            incompatible.append("public interface digest conflicts with current module")

    dependencies = observed["dependencies"]
    if dependencies is None:
        unknown.append("dependency inventory is incomplete")
    else:
        available = {pin[0]: pin for pin in dependencies["pins"]}
        for module_id, package_id, version, digest in candidate["dependencies"]:
            if module_id not in available:
                if dependencies["complete"]:
                    incompatible.append(f"dependency {module_id!r} is not installed")
            elif available[module_id] != (module_id, package_id, version, digest):
                incompatible.append(f"dependency pin mismatch for {module_id!r}")
        if not dependencies["complete"]:
            unknown.append("dependency inventory is incomplete")

    capabilities = observed["capabilities"]
    if capabilities is None or not capabilities["complete"]:
        unknown.append("host capability inventory is incomplete")
    else:
        available = set(capabilities["available"])
        for required in candidate["required_capabilities"]:
            if required not in available:
                incompatible.append(f"required capability {required!r} is unavailable")

    migration_status = "not_required"
    recovery_status = "not_required"
    migration = observed["migration"]
    if candidate["migration_required"]:
        if migration is None:
            migration_status = recovery_status = "unknown"
            unknown.append("required migration outcome is missing")
        else:
            migration_status = migration["status"] or "unknown"
            recovery_status = migration["recovery_status"] or "unknown"
            if migration["status"] is None:
                unknown.append("required migration status is missing")
            if migration["recovery_status"] is None:
                unknown.append("migration recovery outcome is missing")
        if migration_status == "verified_failure":
            incompatible.append("migration failed")
        elif migration_status == "not_required":
            incompatible.append("required migration was marked not_required")
        elif migration_status != "verified_success" and migration_status != "not_required":
            unknown.append("migration outcome is unknown")
        if recovery_status == "verified_failure":
            incompatible.append("migration recovery failed")
        elif recovery_status == "not_required":
            incompatible.append("required migration recovery was marked not_required")
        elif recovery_status != "verified_success" and not (
            migration is not None and migration["recovery_status"] is None
        ):
            unknown.append("migration recovery outcome is unknown")

    if incompatible:
        status = "incompatible"
        reasons = tuple(incompatible)
    elif unknown:
        status = "unknown"
        reasons = tuple(unknown)
    else:
        status = "compatible"
        reasons = ("all required compatibility evidence is verified",)
    return CompatibilityAssessment(
        package_id=candidate["package_id"],
        module_id=candidate["module_id"],
        version=candidate["version"],
        digest=candidate["digest"],
        status=status,
        migration_status=migration_status,
        recovery_status=recovery_status,
        reasons=reasons,
    )


__all__ = ["CompatibilityAssessment", "SCHEMA_VERSION", "STATUSES", "assess_module_package"]
