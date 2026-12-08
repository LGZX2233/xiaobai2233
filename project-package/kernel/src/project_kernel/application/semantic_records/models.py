"""Small, versioned semantic envelopes over the existing project ledger.

The envelope identifies ownership and provenance. ``sections`` remains ordinary
JSON so a short observation does not have to pretend to be a complete case.
Personal descriptions are distinct from domain knowledge and never score users.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from typing import Any, Mapping

from ...contracts import ObjectRef

OBJECT_TYPE = "semantic_record"
SCHEMA_VERSION = "semantic_record.v1"
RECORD_TYPES = frozenset(
    {
        "execution", "skill", "requirement", "architecture", "error", "knowledge",
        "user_knowledge", "semantic_case", "solution_package", "solution_comparison",
        "task_form", "process", "version", "completion", "decision", "observation",
    }
)
RELATION_TYPES = frozenset(
    {"corrects", "supersedes", "derived_from", "evidence", "supports", "contradicts"}
)
DATA_CLASSES = frozenset({"project_fact", "personal_description", "personal_derived"})
_DERIVED_SECTIONS = frozenset(
    {"schema", "use_id", "claims", "purpose", "context", "applied", "observed", "rating", "notes"}
)
_DERIVED_RATING_DIMS = ("fit", "benefit", "freshness")
_DERIVED_RATING_FIELDS = frozenset(_DERIVED_RATING_DIMS) | {"null_reasons", "assessor", "evidence_refs"}
_CLAIM_KEY = re.compile(r"^UP-[0-9]{3,}$")
_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_DIGEST = re.compile(r"^[a-f0-9]{64}$")
_FIELDS = frozenset(
    {
        "schema_version", "project_id", "record_type", "scope", "conversation_id",
        "task_id", "title", "summary", "status", "sections", "source_refs",
        "relations", "unknowns", "metadata", "data_class",
    }
)


def valid_id(value: Any, label: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ValueError(f"{label} must be a Kernel identifier")
    return value


def json_copy(value: Any) -> Any:
    """Reject non-JSON/NaN and detach caller-owned mutable containers."""
    encoded = json.dumps(value, ensure_ascii=False, allow_nan=False)
    if len(encoded.encode("utf-8")) > 262144:
        raise ValueError("semantic payload exceeds 262144 bytes")
    return json.loads(encoded)


@dataclass(frozen=True)
class ExactSource:
    ref: ObjectRef
    digest: str

    def __post_init__(self) -> None:
        if not isinstance(self.ref, ObjectRef):
            raise ValueError("source ref must be an ObjectRef")
        if not isinstance(self.digest, str) or not _DIGEST.fullmatch(self.digest):
            raise ValueError("source digest must be a lowercase sha256")

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "ExactSource":
        if not isinstance(value, Mapping) or set(value) != {"ref", "digest"}:
            raise ValueError("source requires exactly ref and digest")
        return cls(ObjectRef.from_dict(dict(value["ref"])), value["digest"])

    def to_dict(self) -> dict[str, Any]:
        return {"ref": self.ref.to_dict(), "digest": self.digest}


@dataclass(frozen=True)
class RecordRelation:
    relation: str
    source: ExactSource

    def __post_init__(self) -> None:
        if self.relation not in RELATION_TYPES:
            raise ValueError("unknown semantic relation")
        if not isinstance(self.source, ExactSource):
            raise ValueError("relation source must be an ExactSource")

    @classmethod
    def from_dict(cls, value: Mapping[str, Any]) -> "RecordRelation":
        if not isinstance(value, Mapping) or set(value) != {"relation", "ref", "digest"}:
            raise ValueError("relation requires exactly relation, ref and digest")
        if value["relation"] not in RELATION_TYPES:
            raise ValueError("unknown semantic relation")
        return cls(value["relation"], ExactSource.from_dict(
            {"ref": value["ref"], "digest": value["digest"]}
        ))

    def to_dict(self) -> dict[str, Any]:
        return {"relation": self.relation, **self.source.to_dict()}


def _has_user_score(value: Any) -> bool:
    if isinstance(value, dict):
        return any(
            key.lower() in {"score", "scores", "user_score", "ability_score", "reward", "rating"}
            or _has_user_score(item)
            for key, item in value.items()
        )
    return isinstance(value, list) and any(_has_user_score(item) for item in value)


def _has_number(value: Any) -> bool:
    """Any numeric leaf, excluding booleans, anywhere in the value."""
    if isinstance(value, bool):
        return False
    if isinstance(value, (int, float)):
        return True
    if isinstance(value, dict):
        return any(_has_number(item) for item in value.values())
    return isinstance(value, list) and any(_has_number(item) for item in value)


def _derived_violation(sections: Mapping[str, Any], metadata: Mapping[str, Any]) -> str | None:
    """Closed shape for personal-derived use records.

    The only numbers allowed are the three claim-fit dimensions. This keeps the
    approved "records may be scored" boundary from sliding into user scoring:
    there is no field that could carry proficiency, level or a total.
    """
    unknown = set(sections) - _DERIVED_SECTIONS
    if unknown:
        return "unexpected personal_derived section fields"
    claims = sections.get("claims")
    if (
        not isinstance(claims, list)
        or not claims
        or len(claims) > 20
        or any(not isinstance(item, str) or not _CLAIM_KEY.fullmatch(item) for item in claims)
    ):
        return "personal_derived requires claim keys"
    rating = sections.get("rating")
    if rating is not None:
        if not isinstance(rating, dict):
            return "rating must be an object"
        if set(rating) - _DERIVED_RATING_FIELDS:
            return "unknown rating fields"
        for dim in _DERIVED_RATING_DIMS:
            if dim in rating:
                value = rating[dim]
                if value is not None and (type(value) is not int or value not in (0, 1, 2)):
                    return "rating must be 0/1/2/null"
        nulls = rating.get("null_reasons", {})
        if not isinstance(nulls, dict) or set(nulls) - set(_DERIVED_RATING_DIMS):
            return "null_reasons must map rating dimensions"
        for dim in _DERIVED_RATING_DIMS:
            if dim in rating and rating[dim] is None and dim not in nulls:
                return "null rating requires a reason"
    outside_rating = {key: value for key, value in sections.items() if key != "rating"}
    if _has_number(outside_rating) or _has_number(metadata):
        return "personal_derived allows numbers only in rating"
    if _has_user_score(outside_rating) or _has_user_score(metadata):
        return "personal_derived cannot carry scores outside rating"
    return None


@dataclass(frozen=True)
class SemanticRecord:
    """An immutable validated JSON snapshot, independent of ledger revision ids."""

    _json: str

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> "SemanticRecord":
        if not isinstance(payload, Mapping):
            raise ValueError("semantic payload must be an object")
        body = json_copy(dict(payload))
        if set(body) - _FIELDS:
            raise ValueError("unknown semantic envelope fields; use sections or metadata")
        if body.get("schema_version", SCHEMA_VERSION) != SCHEMA_VERSION:
            raise ValueError("unsupported semantic schema_version")
        body["schema_version"] = SCHEMA_VERSION
        if body.get("record_type") not in RECORD_TYPES:
            raise ValueError("unsupported record_type")
        if body.get("scope") not in {"project", "conversation"}:
            raise ValueError("scope must be project or conversation")
        if body["scope"] == "conversation":
            valid_id(body.get("conversation_id"), "conversation_id")
        elif body.get("conversation_id") is not None:
            raise ValueError("project records cannot carry conversation_id")
        for field in ("project_id", "task_id"):
            if body.get(field) is not None:
                valid_id(body[field], field)
        if not isinstance(body.get("title"), str) or not body["title"].strip():
            raise ValueError("title is required")
        for field in ("summary", "status"):
            if field in body and not isinstance(body[field], str):
                raise ValueError(f"{field} must be text")
        for field in ("sections", "metadata"):
            body.setdefault(field, {})
            if not isinstance(body[field], dict):
                raise ValueError(f"{field} must be an object")
        body.setdefault("unknowns", [])
        if not isinstance(body["unknowns"], list) or any(
            not isinstance(item, str) or not item.strip() for item in body["unknowns"]
        ):
            raise ValueError("unknowns must be an array of nonempty text")
        for field, model in (("source_refs", ExactSource), ("relations", RecordRelation)):
            body.setdefault(field, [])
            if not isinstance(body[field], list) or len(body[field]) > 100:
                raise ValueError(f"{field} must be an array of at most 100 exact references")
            body[field] = [model.from_dict(item).to_dict() for item in body[field]]
        default_class = "personal_description" if body["record_type"] == "user_knowledge" else "project_fact"
        body.setdefault("data_class", default_class)
        if body["data_class"] not in DATA_CLASSES:
            raise ValueError("unknown data_class")
        if body["record_type"] == "user_knowledge":
            if body["data_class"] != "personal_description":
                raise ValueError("domain facts use knowledge; user_knowledge is personal")
            if _has_user_score(body["sections"]) or _has_user_score(body["metadata"]):
                raise ValueError("personal user knowledge cannot carry scores")
        elif body["data_class"] == "personal_description":
            raise ValueError("personal descriptions must use record_type user_knowledge")
        elif body["data_class"] == "personal_derived":
            if body["record_type"] != "observation":
                raise ValueError("personal_derived is only for use observations")
            problem = _derived_violation(body["sections"], body["metadata"])
            if problem:
                raise ValueError(problem)
        return cls(json.dumps(body, ensure_ascii=False, allow_nan=False, sort_keys=True))

    def to_payload(self) -> dict[str, Any]:
        return json.loads(self._json)


__all__ = [
    "DATA_CLASSES", "ExactSource", "OBJECT_TYPE", "RECORD_TYPES", "RELATION_TYPES",
    "RecordRelation", "SCHEMA_VERSION", "SemanticRecord",
]
