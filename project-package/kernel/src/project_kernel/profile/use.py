"""Profile use records: which claim changed which decision, and how well it fit.

The rating scores the claim's fit in one use. It never scores the user: there is
no field for ability, proficiency or a total, and the envelope is validated by
SemanticRecord so the closed shape is enforced by the store path too.
"""
from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Iterable, Mapping

from ..application.semantic_records.models import SemanticRecord

USE_SCHEMA = "profile_use.v1"
PURPOSES = frozenset({"explanation_depth", "route_choice", "example_choice", "scope_check"})
EFFECTS = frozenset({"unknown", "reported_helpful", "reported_misadapted", "not_applicable"})
DIMENSIONS = ("fit", "benefit", "freshness")
NULL_REASONS = frozenset(
    {"not_observed", "no_control", "unsettled_outcome", "conflicting_evidence", "out_of_scope"}
)
_USE_ID = re.compile(r"^PU-[0-9]{4,}$")
_KEY = re.compile(r"^UP-[0-9]{3,}$")
_DIGEST = re.compile(r"^[a-f0-9]{64}$")


class UseError(ValueError):
    """A profile use record violates the closed contract."""


def _text(value: Any, label: str, *, limit: int = 1200) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit or "\0" in value:
        raise UseError(f"{label} must be bounded nonempty text")
    return value


def _rating(rating: Mapping[str, Any] | None) -> dict[str, Any]:
    if rating is None:
        return {}
    if not isinstance(rating, Mapping):
        raise UseError("rating must be an object")
    allowed = set(DIMENSIONS) | {"null_reasons", "assessor", "evidence_refs"}
    if set(rating) - allowed:
        raise UseError("unknown rating fields")
    result: dict[str, Any] = {}
    nulls = rating.get("null_reasons", {})
    if not isinstance(nulls, Mapping) or set(nulls) - set(DIMENSIONS):
        raise UseError("null_reasons must map rating dimensions")
    for dim in DIMENSIONS:
        if dim not in rating:
            continue
        value = rating[dim]
        if value is not None and (type(value) is not int or value not in (0, 1, 2)):
            raise UseError(f"rating.{dim} must be 0/1/2/null")
        if value is None:
            reason = nulls.get(dim)
            if reason not in NULL_REASONS:
                raise UseError(f"rating.{dim}=null requires a null_reasons entry")
        result[dim] = value
    if nulls:
        result["null_reasons"] = {dim: nulls[dim] for dim in DIMENSIONS if dim in nulls}
    if "assessor" in rating:
        assessor = rating["assessor"]
        if not isinstance(assessor, Mapping) or set(assessor) != {"kind", "principal"}:
            raise UseError("assessor requires exactly kind and principal")
        if assessor["kind"] not in {"human", "model", "mixed"}:
            raise UseError("unknown assessor kind")
        result["assessor"] = {
            "kind": assessor["kind"],
            "principal": _text(assessor["principal"], "assessor.principal", limit=240),
        }
    if "evidence_refs" in rating:
        refs = rating["evidence_refs"]
        if not isinstance(refs, list) or any(not isinstance(item, str) or not item.strip() for item in refs):
            raise UseError("rating.evidence_refs must be a list of text references")
        result["evidence_refs"] = list(refs)
    if any(value not in (None, 0, 1, 2) for value in (result.get(dim) for dim in DIMENSIONS)):
        raise UseError("rating must be 0/1/2/null")
    return result


def build_use(
    *,
    use_id: str,
    claims: Iterable[str],
    purpose: str,
    task_id: str,
    request_digest: str,
    decision: str,
    expected_effect: str,
    effect: str = "unknown",
    evidence_refs: Iterable[str] = (),
    rating: Mapping[str, Any] | None = None,
    resolved_at: str | None = None,
    notes: str | None = None,
) -> dict[str, Any]:
    """Build one envelope-shaped use record and validate it through the store model."""
    if not isinstance(use_id, str) or not _USE_ID.fullmatch(use_id):
        raise UseError("use_id must look like PU-0001")
    keys = list(claims)
    if not keys or len(keys) > 20 or any(not isinstance(key, str) or not _KEY.fullmatch(key) for key in keys):
        raise UseError("claims requires between 1 and 20 claim keys")
    if purpose not in PURPOSES:
        raise UseError("unknown purpose")
    _text(task_id, "task_id", limit=128)
    if not isinstance(request_digest, str) or not _DIGEST.fullmatch(request_digest):
        raise UseError("request_digest must be a lowercase sha256")
    if effect not in EFFECTS:
        raise UseError("unknown effect")
    refs = list(evidence_refs)
    if effect in {"reported_helpful", "reported_misadapted"} and not refs:
        raise UseError("reported effects require evidence references")

    observed: dict[str, Any] = {"effect": effect}
    if refs:
        observed["evidence_refs"] = refs
    if resolved_at is not None:
        observed["settled_at"] = _text(resolved_at, "resolved_at", limit=32)

    sections: dict[str, Any] = {
        "schema": USE_SCHEMA,
        "use_id": use_id,
        "claims": keys,
        "purpose": purpose,
        "context": {"task_id": task_id, "request_digest": request_digest},
        "applied": {
            "decision": _text(decision, "decision"),
            "expected_effect": _text(expected_effect, "expected_effect"),
        },
        "observed": observed,
    }
    rated = _rating(rating)
    if rated:
        sections["rating"] = rated
    if notes is not None:
        sections["notes"] = _text(notes, "notes", limit=2000)

    payload = {
        "schema_version": "semantic_record.v1",
        "record_type": "observation",
        "scope": "project",
        "title": f"Profile use {use_id}",
        "sections": sections,
        "data_class": "personal_derived",
        "unknowns": ["Claim fit is not a user ability judgement"],
    }
    return SemanticRecord.from_payload(payload).to_payload()


def load_uses(path: str | Path) -> list[dict[str, Any]]:
    file = Path(path)
    if not file.exists():
        return []
    uses = []
    for number, line in enumerate(file.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            uses.append(SemanticRecord.from_payload(json.loads(line)).to_payload())
        except (ValueError, TypeError) as exc:
            raise UseError(f"uses line {number}: {exc}") from exc
    return uses


def append_use(path: str | Path, payload: Mapping[str, Any]) -> None:
    validated = SemanticRecord.from_payload(dict(payload)).to_payload()
    file = Path(path)
    file.parent.mkdir(parents=True, exist_ok=True)
    with file.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write(json.dumps(validated, ensure_ascii=False, sort_keys=True) + "\n")


def claims_to_review(uses: Iterable[Mapping[str, Any]]) -> list[str]:
    """Claims whose use rating says the description should be revised."""
    keys: set[str] = set()
    for use in uses:
        rating = use.get("sections", {}).get("rating") or {}
        if rating.get("fit") == 0 or rating.get("freshness") == 0:
            keys.update(use.get("sections", {}).get("claims", []))
    return sorted(keys)
