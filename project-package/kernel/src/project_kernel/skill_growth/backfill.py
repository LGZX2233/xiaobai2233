"""Backfill historical assessment records into a machine-readable view.

Historical Markdown is evidence and is not rewritten. This module parses what it
can prove (skill, version, four scores) and marks the rest as unknown instead of
inventing reasons or re-scoring old work.
"""
from __future__ import annotations

import datetime
import json
import re
from pathlib import Path
from typing import Any, Iterable, Mapping

from .rubric import DIMENSIONS
from .safe_io import SkillGrowthError, path_in, read_json

SCHEMA = "skill_assessment_backfill.v1"
_DIM_ROW = re.compile(
    r"^\|\s*`?(correctness|applicability|reuse_benefit|maintainability)`?\s*\|\s*(0|1|2|null)\s*\|\s*(.*?)\s*\|\s*$",
    re.M,
)
_INLINE_DIM = re.compile(
    r"(correctness|applicability|reuse_benefit|maintainability)\s*[:：]\s*(0|1|2|null)"
)
_SKIP = {"assessment-template.md", "registry.json"}


def _field(header: str, name: str) -> str | None:
    match = re.search(rf"^{name}:\s*(.+?)\s*$", header, re.M)
    if not match:
        return None
    # Some records pack several fields into one line: `skill_id: x；version: y`.
    return match.group(1).split("；")[0].strip().strip('"').strip("`") or None


def _inline(text: str, name: str) -> str | None:
    match = re.search(rf"{name}：\s*([^；\n]+)", text)
    return match.group(1).strip() if match else None


def _token(text: str, name: str, pattern: str) -> str | None:
    match = re.search(rf"{name}\s*[:：]\s*`?({pattern})`?", text)
    return match.group(1) if match else None


def _identity(text: str) -> dict[str, str | None]:
    # Metadata may be fenced front matter or plain leading lines; both match
    # the same line-anchored pattern. Packed and inline fields fall back to a
    # token match so one long line cannot swallow the next field.
    return {
        "record_id": _field(text, "record_id") or _inline(text, "record_id"),
        "skill_id": _field(text, "skill_id") or _token(text, "skill_id", r"[a-z][a-z0-9-]{0,63}"),
        "skill_version": _field(text, "skill_version")
        or _token(text, "skill_version", r"[0-9]+\.[0-9]+\.[0-9]+"),
        "status": _field(text, "status"),
        "validation_status": _field(text, "validation_status"),
        "updated_at": _field(text, "updated_at"),
    }


def _dimension_rows(text: str) -> list[tuple[str, str, str]]:
    rows = _DIM_ROW.findall(text)
    if rows:
        return rows
    inline = _INLINE_DIM.findall(text)
    seen: dict[str, tuple[str, str, str]] = {}
    for name, score in inline:
        seen.setdefault(name, (name, score, ""))
    return list(seen.values())


def _reason(evidence: str) -> str:
    if "对照" in evidence or "control" in evidence.lower():
        return "no_control"
    if any(word in evidence for word in ("未观察", "暂无", "尚无", "未记录")):
        return "not_observed"
    return "not_recorded"


def parse_record(path: Path, relative: str) -> dict[str, Any] | None:
    text = path.read_text(encoding="utf-8", errors="replace")
    identity = _identity(text)
    rows = _dimension_rows(text)
    if not rows:
        return None
    units = len(rows) // len(DIMENSIONS)
    record: dict[str, Any] = {
        "record_id": identity["record_id"],
        "skill_id": identity["skill_id"],
        "skill_version": identity["skill_version"],
        "status": identity["status"],
        "validation_status": identity["validation_status"],
        "updated_at": identity["updated_at"],
        "units": units,
        "rubric": {"id": "skill-reuse-rubric", "version": "legacy", "digest": None},
        "assessor": {"kind": "unknown", "principal": None},
        "source": relative,
    }
    if units != 1 or not identity["skill_id"] or not identity["skill_version"]:
        # Multiple evaluation units in one file cannot be attributed to one
        # version without guessing, so the scores stay out of coverage.
        record["dimensions"] = None
        record["note"] = "not attributable to a single skill version"
        return record
    dimensions = {}
    for name, score, evidence in rows:
        value = None if score == "null" else int(score)
        dimensions[name] = {
            "score": value,
            "null_reason": None if value is not None else _reason(evidence),
        }
    record["dimensions"] = dimensions
    return record


def collect(root: str | Path, scope: str = "project") -> dict[str, Any]:
    from .catalog import Catalog

    base = f"{Catalog(root, scope).base}/assessments"
    directory = path_in(Path(root), base)
    records, skipped = [], []
    for path in sorted(directory.glob("*.md")):
        if path.name in _SKIP:
            continue
        relative = f"{base}/{path.name}"
        try:
            record = parse_record(path, relative)
        except (OSError, UnicodeError) as exc:
            skipped.append({"source": relative, "reason": str(exc)})
            continue
        if record is None:
            skipped.append({"source": relative, "reason": "no dimension table"})
        else:
            records.append(record)
    return {
        "schema": SCHEMA,
        "generated_at": datetime.date.today().isoformat(),
        "records": records,
        "skipped": skipped,
    }


def coverage_by_version(backfill: Mapping[str, Any]) -> dict[tuple[str, str], Any]:
    from .coverage import aggregate

    units: dict[tuple[str, str], list[dict[str, Any]]] = {}
    for record in backfill.get("records", []):
        if not record.get("dimensions"):
            continue
        skill, version = record.get("skill_id"), record.get("skill_version")
        if not isinstance(skill, str) or not isinstance(version, str):
            continue
        unit = {
            "unit": {"request_id": record.get("record_id")},
            "rubric": record.get("rubric", {}),
            "dimensions": record["dimensions"],
        }
        units.setdefault((skill, version), []).append(unit)
    return {key: aggregate(value) for key, value in units.items()}


def write(root: str | Path, data: Mapping[str, Any], relative: str) -> None:
    target = path_in(Path(root), relative)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def load_backfill(root: str | Path, scope: str = "project") -> dict[str, Any] | None:
    from .catalog import Catalog

    relative = f"{Catalog(root, scope).base}/assessments/backfill.json"
    path = Path(root) / relative
    if not path.is_file():
        return None
    value = read_json(Path(root), relative)
    if not isinstance(value, dict) or value.get("schema") != SCHEMA:
        raise SkillGrowthError("invalid assessment backfill file")
    return value


def apply_to_index(
    index: Mapping[str, Any],
    backfill: Mapping[str, Any],
    *,
    cap_by_version: Mapping[tuple[str, str], str] | None = None,
) -> dict[str, Any]:
    """Attach computed coverage and the invariant cap; never invent a decision."""
    coverage = coverage_by_version(backfill)
    result = dict(index)
    for skill in result["skills"]:
        for entry in skill["versions"]:
            key = (skill["skill_id"], entry["version"])
            if key in coverage:
                entry["coverage"] = coverage[key]
                entry["coverage_status"] = "computed"
            else:
                entry.setdefault("coverage", None)
                entry.setdefault("coverage_status", "not_recorded")
            if cap_by_version and key in cap_by_version:
                entry["invariant_cap"] = cap_by_version[key]
    return result


def digest_summary(records: Iterable[Mapping[str, Any]]) -> dict[str, int]:
    rows = list(records)
    return {
        "records": len(rows),
        "attributable": sum(1 for item in rows if item.get("dimensions")),
        "multi_unit": sum(1 for item in rows if item.get("dimensions") is None),
        "scored": sum(
            1
            for item in rows
            if item.get("dimensions")
            and any(value["score"] is not None for value in item["dimensions"].values())
        ),
    }


__all__ = [
    "SCHEMA",
    "apply_to_index",
    "collect",
    "coverage_by_version",
    "digest_summary",
    "load_backfill",
    "parse_record",
    "write",
]
