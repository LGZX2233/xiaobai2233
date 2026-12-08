"""Claim ledger: the single source of truth for the user profile.

A claim is one corrigible description. Markdown is a projection of the current
claims, not a second source. Conflicts are graph edges, not a status field that
someone must remember to set.
"""
from __future__ import annotations

import datetime as _dt
import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping

CLAIM_SCHEMA = "user_claim.v1"
CLAIM_FIELDS = frozenset(
    {
        "schema", "claim_id", "key", "topic", "kind", "statement", "application",
        "confirmation", "scope", "source", "validity", "relations", "notes",
    }
)
KINDS = frozenset({"preference", "knowledge_state", "constraint", "learning_need"})
CONFIRMATIONS = frozenset({"confirmed", "inferred", "unknown"})
SCOPES = frozenset({"project", "conversation", "task_type"})
SOURCE_KINDS = frozenset({"user_statement", "user_correction", "task_record", "model_inference"})
RELATIONS = frozenset({"supersedes", "corrects", "contradicts"})
_CLAIM_ID = re.compile(r"^UPC-[0-9]{4,}$")
_KEY = re.compile(r"^UP-[0-9]{3,}$")
_TOPIC = re.compile(r"^[a-z0-9][a-z0-9-]{1,63}$")
_DIGEST = re.compile(r"^[a-f0-9]{64}$")


class LedgerError(ValueError):
    """The ledger or a claim violates the closed claim contract."""


def _text(value: Any, label: str, *, limit: int = 2000) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > limit or "\0" in value:
        raise LedgerError(f"{label} must be bounded nonempty text")
    return value


def _date(value: Any, label: str) -> str:
    if not isinstance(value, str):
        raise LedgerError(f"{label} must be an ISO date")
    try:
        _dt.date.fromisoformat(value)
    except ValueError as exc:
        raise LedgerError(f"{label} must be an ISO date") from exc
    return value


def _exact_refs(value: Any, label: str) -> list[dict[str, str]]:
    if not isinstance(value, list) or len(value) > 20:
        raise LedgerError(f"{label} must be a bounded list")
    result = []
    for item in value:
        if not isinstance(item, Mapping) or set(item) != {"ref", "digest"}:
            raise LedgerError(f"{label} items require exactly ref and digest")
        ref = _text(item["ref"], f"{label}.ref", limit=240)
        if not isinstance(item["digest"], str) or not _DIGEST.fullmatch(item["digest"]):
            raise LedgerError(f"{label}.digest must be a lowercase sha256")
        result.append({"ref": ref, "digest": item["digest"]})
    return result


def validate_claim(payload: Mapping[str, Any]) -> dict[str, Any]:
    """Return a detached, validated claim. Rejects anything outside the schema."""
    if not isinstance(payload, Mapping):
        raise LedgerError("claim must be an object")
    body = json.loads(json.dumps(dict(payload), ensure_ascii=False, allow_nan=False))
    extra = set(body) - CLAIM_FIELDS
    if extra:
        raise LedgerError("unknown claim fields")
    missing = {"schema", "claim_id", "key", "topic", "kind", "statement", "confirmation", "scope", "source", "validity"} - set(body)
    if missing:
        raise LedgerError("claim is missing required fields")
    if body.get("schema") != CLAIM_SCHEMA:
        raise LedgerError("unsupported claim schema")
    if not isinstance(body["claim_id"], str) or not _CLAIM_ID.fullmatch(body["claim_id"]):
        raise LedgerError("claim_id must look like UPC-0001")
    if not isinstance(body["key"], str) or not _KEY.fullmatch(body["key"]):
        raise LedgerError("key must look like UP-001")
    if not isinstance(body["topic"], str) or not _TOPIC.fullmatch(body["topic"]):
        raise LedgerError("topic must be a lowercase topic key")
    if body["kind"] not in KINDS:
        raise LedgerError("unknown claim kind")
    _text(body["statement"], "statement")
    if "application" in body:
        _text(body["application"], "application", limit=500)
    if body["confirmation"] not in CONFIRMATIONS:
        raise LedgerError("unknown confirmation state")

    scope = body["scope"]
    if not isinstance(scope, Mapping) or set(scope) - {"kind", "conversation_id", "task_type", "applies_to"}:
        raise LedgerError("unknown scope fields")
    if scope.get("kind") not in SCOPES:
        raise LedgerError("unknown scope kind")
    if scope["kind"] == "conversation":
        _text(scope.get("conversation_id"), "scope.conversation_id", limit=128)
    elif scope.get("conversation_id") is not None:
        raise LedgerError("project scopes cannot carry conversation_id")
    applies_to = scope.get("applies_to")
    if not isinstance(applies_to, list) or not applies_to or len(applies_to) > 20:
        raise LedgerError("scope.applies_to requires a bounded nonempty list")
    for item in applies_to:
        _text(item, "scope.applies_to item", limit=120)

    source = body["source"]
    if not isinstance(source, Mapping) or set(source) != {"kind", "asserted_at", "refs"}:
        raise LedgerError("source requires exactly kind, asserted_at and refs")
    if source["kind"] not in SOURCE_KINDS:
        raise LedgerError("unknown source kind")
    _date(source["asserted_at"], "source.asserted_at")
    _exact_refs(source["refs"], "source.refs")
    if body["confirmation"] == "confirmed" and source["kind"] not in {"user_statement", "user_correction"}:
        raise LedgerError("only user statements or corrections can confirm a claim")

    validity = body["validity"]
    if not isinstance(validity, Mapping) or set(validity) - {"from", "review_after", "revoked_at", "revoked_reason"}:
        raise LedgerError("unknown validity fields")
    _date(validity.get("from"), "validity.from")
    _date(validity.get("review_after"), "validity.review_after")
    if validity["review_after"] < validity["from"]:
        raise LedgerError("review_after cannot precede from")
    if "revoked_at" in validity:
        _date(validity["revoked_at"], "validity.revoked_at")
        _text(validity.get("revoked_reason"), "validity.revoked_reason", limit=500)

    relations = body.setdefault("relations", [])
    if not isinstance(relations, list) or len(relations) > 50:
        raise LedgerError("relations must be a bounded list")
    for relation in relations:
        if not isinstance(relation, Mapping) or set(relation) - {"type", "target", "opened_at"}:
            raise LedgerError("unknown relation fields")
        if relation.get("type") not in RELATIONS:
            raise LedgerError("unknown relation type")
        if not isinstance(relation.get("target"), str) or not _CLAIM_ID.fullmatch(relation["target"]):
            raise LedgerError("relation target must be a claim id")
        if "opened_at" in relation:
            _date(relation["opened_at"], "relation.opened_at")
    if "notes" in body:
        _text(body["notes"], "notes", limit=4000)
    return body


@dataclass(frozen=True)
class Claim:
    payload: dict[str, Any]

    @property
    def claim_id(self) -> str:
        return self.payload["claim_id"]

    @property
    def key(self) -> str:
        return self.payload["key"]

    @property
    def kind(self) -> str:
        return self.payload["kind"]

    @property
    def revoked(self) -> bool:
        return "revoked_at" in self.payload["validity"]

    @property
    def review_after(self) -> str:
        return self.payload["validity"]["review_after"]

    def relation_targets(self, relation_type: str) -> set[str]:
        return {
            item["target"]
            for item in self.payload.get("relations", [])
            if item["type"] == relation_type
        }


def load_ledger(path: str | Path) -> list[Claim]:
    """Read a JSONL ledger in stable claim-id order; reject duplicates."""
    file = Path(path)
    claims: list[Claim] = []
    seen: set[str] = set()
    for number, line in enumerate(file.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip():
            continue
        try:
            body = validate_claim(json.loads(line))
        except (ValueError, TypeError) as exc:
            raise LedgerError(f"ledger line {number}: {exc}") from exc
        if body["claim_id"] in seen:
            raise LedgerError(f"duplicate claim_id {body['claim_id']}")
        seen.add(body["claim_id"])
        claims.append(Claim(body))
    return sorted(claims, key=lambda claim: claim.claim_id)


def ledger_head(claims: Iterable[Claim]) -> str:
    """Content digest of the whole ledger, independent of file whitespace."""
    lines = [json.dumps(claim.payload, ensure_ascii=False, sort_keys=True) for claim in claims]
    return hashlib.sha256("\n".join(lines).encode("utf-8")).hexdigest()


def claim_states(claims: Iterable[Claim]) -> dict[str, str]:
    """revoked / superseded / contested / current, as a property of the graph."""
    by_id = {claim.claim_id: claim for claim in claims}
    states: dict[str, str] = {}
    superseded = {claim.claim_id: False for claim in claims}
    for claim in claims:
        if claim.revoked:
            continue
        for target in claim.relation_targets("supersedes"):
            if target in superseded:
                superseded[target] = True
    contested: set[str] = set()
    for claim in claims:
        if claim.revoked:
            continue
        for target in claim.relation_targets("contradicts"):
            other = by_id.get(target)
            if other is None or other.revoked:
                continue
            contested.add(claim.claim_id)
            contested.add(target)
    for claim in claims:
        if claim.revoked:
            states[claim.claim_id] = "revoked"
        elif superseded[claim.claim_id]:
            states[claim.claim_id] = "superseded"
        elif claim.claim_id in contested:
            states[claim.claim_id] = "contested"
        else:
            states[claim.claim_id] = "current"
    return states


def current_claims(claims: Iterable[Claim], *, scope: str = "project") -> list[Claim]:
    """Claims that may appear in the current projection.

    Inferred claims never project; conversation claims never reach the project
    projection. Unknown stays unknown and still projects, because "not
    established" is itself a fact worth showing.
    """
    claims = list(claims)
    states = claim_states(claims)
    return [
        claim
        for claim in claims
        if states[claim.claim_id] == "current"
        and claim.payload["scope"]["kind"] == scope
        and claim.payload["confirmation"] in {"confirmed", "unknown"}
    ]


def review_due(claims: Iterable[Claim], today: str) -> list[str]:
    return sorted(
        claim.key for claim in claims if claim.review_after < today and not claim.revoked
    )


def duplicate_keys(claims: Iterable[Claim]) -> list[str]:
    seen: dict[str, int] = {}
    for claim in claims:
        seen[claim.key] = seen.get(claim.key, 0) + 1
    return sorted(key for key, count in seen.items() if count > 1)
