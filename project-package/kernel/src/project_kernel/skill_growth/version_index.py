"""Version index (assessment registry): exact bytes, staleness and coverage.

The index is a projection of the assessment files, not a second source. It may
carry a digest, a coverage snapshot and a decision reference, but it never
becomes the place where a score is decided.
"""
from __future__ import annotations

import datetime
import hashlib
import json
from pathlib import Path
from typing import Any, Mapping

from .catalog import Catalog
from .safe_io import SkillGrowthError, read_bytes, read_json

STATUSES = ("candidate", "trial", "active", "review_required", "suspended", "retired")
VALIDATION = ("not_validated", "limited_evidence", "scope_supported")


def index_path(root: str | Path, scope: str = "project") -> str:
    return f"{Catalog(root, scope).base}/assessments/registry.json"


def load(root: str | Path, scope: str = "project") -> dict[str, Any]:
    data = read_json(Path(root), index_path(root, scope))
    return validate(data)


def validate(data: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(data, dict) or not isinstance(data.get("skills"), list):
        raise SkillGrowthError("invalid assessment registry")
    seen_skills: set[str] = set()
    for skill in data["skills"]:
        if not isinstance(skill, dict) or not isinstance(skill.get("skill_id"), str):
            raise SkillGrowthError("invalid skill entry in assessment registry")
        if skill["skill_id"] in seen_skills:
            raise SkillGrowthError("duplicate skill id in assessment registry")
        seen_skills.add(skill["skill_id"])
        versions = skill.get("versions")
        if not isinstance(versions, list) or not versions:
            raise SkillGrowthError("skill entry requires versions")
        seen_versions: set[str] = set()
        for entry in versions:
            if not isinstance(entry, dict) or not isinstance(entry.get("version"), str):
                raise SkillGrowthError("invalid version entry")
            if entry["version"] in seen_versions:
                raise SkillGrowthError("duplicate version entry")
            seen_versions.add(entry["version"])
            if entry.get("status") not in STATUSES:
                raise SkillGrowthError(f"unknown status in {entry['version']}")
            if entry.get("validation_status") not in VALIDATION:
                raise SkillGrowthError(f"unknown validation_status in {entry['version']}")
            digest = entry.get("body_digest")
            if digest is not None and (not isinstance(digest, str) or len(digest) != 64):
                raise SkillGrowthError("body_digest must be a sha256")
        if skill.get("current_version") not in seen_versions:
            raise SkillGrowthError("current_version is not one of the listed versions")
    return dict(data)


def file_digest(root: str | Path, relative: str) -> str:
    return hashlib.sha256(read_bytes(Path(root), relative)).hexdigest()


def stale_reasons(
    root: str | Path,
    entry: Mapping[str, Any],
    *,
    today: str | None = None,
    current_rubric: Mapping[str, str] | None = None,
) -> list[str]:
    reasons: list[str] = []
    source = entry.get("source")
    digest = entry.get("body_digest")
    if isinstance(source, str) and isinstance(digest, str):
        try:
            if file_digest(root, source) != digest:
                reasons.append("body_drift")
        except (OSError, SkillGrowthError):
            reasons.append("body_missing")
    rubric = entry.get("rubric_ref")
    if isinstance(rubric, Mapping) and current_rubric is not None:
        if rubric.get("version") != current_rubric.get("version") or rubric.get("digest") != current_rubric.get("digest"):
            reasons.append("rubric_changed")
    review_after = entry.get("review_after")
    if isinstance(review_after, str):
        now = today or datetime.date.today().isoformat()
        if review_after < now:
            reasons.append("review_due")
    coverage = entry.get("coverage")
    if isinstance(coverage, Mapping) and any(
        isinstance(item, Mapping) and int(item.get("counterexamples", 0)) > 0
        for item in coverage.values()
    ):
        if entry.get("status") != "suspended":
            reasons.append("open_counterexample")
    return sorted(set(reasons))


def backfill(data: Mapping[str, Any], root: str | Path) -> dict[str, Any]:
    """Add exact-byte and staleness fields without touching past statuses."""
    result = json.loads(json.dumps(data))
    for skill in result["skills"]:
        source = skill.get("path")
        versions = skill["versions"]
        for index, entry in enumerate(versions):
            if not isinstance(source, str):
                continue
            entry.setdefault("source", source)
            if "body_digest" not in entry:
                entry["body_digest"] = file_digest(root, source)
                entry["digest_scope"] = "current_file_only"
            if index > 0 and "supersedes" not in entry:
                entry["supersedes"] = versions[index - 1]["version"]
            entry.setdefault("rubric_status", "legacy_unknown")
            entry.setdefault("coverage_status", "not_recorded")
            entry.setdefault("decision_ref", None)
            entry["stale"] = {
                "reasons": stale_reasons(root, entry),
                "checked_at": datetime.date.today().isoformat(),
            }
    return result


def check(data: Mapping[str, Any], root: str | Path, *, current_rubric: Mapping[str, str]) -> dict[str, Any]:
    problems: list[str] = []
    for skill in data["skills"]:
        for entry in skill["versions"]:
            reasons = stale_reasons(root, entry, current_rubric=current_rubric)
            if entry.get("status") == "active" and reasons:
                problems.append(f"{skill['skill_id']} {entry['version']}: active but stale {reasons}")
            if entry.get("status") == "active" and not entry.get("decision_ref"):
                problems.append(f"{skill['skill_id']} {entry['version']}: active without a decision")
            if entry.get("body_digest") is None:
                problems.append(f"{skill['skill_id']} {entry['version']}: missing body_digest")
    return {"skills": len(data["skills"]), "versions": sum(len(s["versions"]) for s in data["skills"]), "problems": problems}
