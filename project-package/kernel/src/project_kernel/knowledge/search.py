"""Read-only ``knowledge.search`` retrieval (frozen v1 query).

The frozen v1 catalog (``contracts/v1/command-catalog.json``) already declares
``knowledge.search`` with the payload defined in ``query-payloads.schema.json``;
the runtime never wired it, so every call returned ``UNSUPPORTED_COMMAND``.
This module supplies the missing read model without changing any contract:

* only the **current** head of each ``knowledge`` object is a candidate;
* ``scope=project`` records are always visible, ``scope=shared`` records only
  when the caller passes ``allow_shared=true``;
* records invalidated on their own terms are still returned but marked
  ``validity=stale`` — hiding them would make the caller re-discover the same
  dead end;
* literal substring hits keep their original ranking, followed by multi-term
  hits ordered by distinct term coverage, field weight, commit order and object id;
* the candidate scan is bounded; a truncated scan is reported, never silently
  treated as "no more matches".

The module is deliberately split into four small steps — scan, adapt, rank,
assemble — so each rule can be tested and changed on its own.
"""

from __future__ import annotations

import json
import re
from typing import Any, Iterable, Mapping

from ..contracts.dto import ObjectRef

_KNOWLEDGE_TYPE = "knowledge"
#: Upper bound on rows parsed per search. The ledger is append-only; an unbounded
#: scan would turn a read query into a full-table JSON decode.
MAX_SCAN = 2000
_TEXT_FIELDS = ("title", "claim")
_LIST_FIELDS = ("valid_conditions", "invalidated_by")


def _normalise(value: str) -> str:
    return value.casefold()


_HAN_RUN = re.compile(r"([\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f\U00030000-\U000323af]+)")
_WORD = re.compile(r"[^\W_]+")


def _terms(text: str) -> Iterable[str]:
    """Use words outside Han runs and overlapping pairs inside unsegmented Han text."""
    for index, part in enumerate(_HAN_RUN.split(text)):
        if index % 2 == 0:
            yield from _WORD.findall(part)
        elif len(part) == 1:
            yield part
        else:
            yield from (part[i:i + 2] for i in range(len(part) - 1))


def _match_fields(body: Mapping[str, Any], needle: str, terms: set[str]) -> tuple[list[str], int]:
    """Return matched fields and distinct fallback coverage (zero for a literal hit)."""
    fields: dict[str, list[str]] = {}
    for field in _TEXT_FIELDS:
        value = body.get(field)
        if isinstance(value, str):
            fields[field] = [_normalise(value)]
    for field in _LIST_FIELDS:
        values = body.get(field)
        if isinstance(values, list):
            fields[field] = [_normalise(item) for item in values if isinstance(item, str)]
    literal = [field for field, values in fields.items() if any(needle in v for v in values)]
    if literal or len(terms) < 2:
        return literal, 0

    matched = []
    covered: set[str] = set()
    for field, values in fields.items():
        overlap = terms.intersection(term for value in values for term in _terms(value))
        if overlap:
            matched.append(field)
            covered.update(overlap)
    return (matched, len(covered)) if len(covered) >= 2 else ([], 0)


def _validity(body: Mapping[str, Any]) -> str:
    invalidated = body.get("invalidated_by")
    if isinstance(invalidated, list) and invalidated:
        return "stale"
    return "stale" if body.get("status") == "deprecated" else "current"


def _title_rank(title: str, needle: str) -> int:
    """0 exact title, 1 title prefix, 2 title contains, 3 body-only."""
    folded = _normalise(title)
    if folded == needle:
        return 0
    if folded.startswith(needle):
        return 1
    return 2 if needle in folded else 3


def _match_weight(matched: Iterable[str], title: str, needle: str) -> int:
    """Title beats claim beats secondary fields; a prefix title gets a bonus."""
    fields = set(matched)
    weight = (3 if "title" in fields else 0) + (2 if "claim" in fields else 0)
    weight += sum(1 for field in fields if field in _LIST_FIELDS)
    if "title" in fields and _normalise(title).startswith(needle):
        weight += 1
    return weight


def _scan_current_heads(store: Any, as_of_seq: int) -> tuple[list[tuple], bool]:
    as_of = int(as_of_seq)
    rows = store.conn.execute(
        "SELECT k.object_id, r.revision_id, r.payload_json, r.digest, r.commit_seq"
        " FROM entity k"
        " JOIN revision r ON r.project_id = k.project_id AND r.type = k.type"
        "  AND r.object_id = k.object_id AND r.revision_id = ("
        "    SELECT h.revision_id FROM head_history h"
        "    WHERE h.project_id = k.project_id AND h.type = k.type AND h.object_id = k.object_id"
        "      AND h.pointer_name = 'current' AND h.commit_seq <= ?"
        "    ORDER BY h.commit_seq DESC LIMIT 1"
        " )"
        " WHERE k.project_id = ? AND k.type = ? AND k.created_seq <= ?"
        " ORDER BY r.commit_seq DESC, k.object_id ASC"
        " LIMIT ?",
        (as_of, store.project_id, _KNOWLEDGE_TYPE, as_of, MAX_SCAN + 1),
    ).fetchall()
    return rows[:MAX_SCAN], len(rows) > MAX_SCAN


def _adapt_row(
    store: Any, row: tuple, needle: str, terms: set[str], allow_shared: bool
) -> tuple[dict[str, Any] | None, str | None]:
    """Turn one ledger row into a hit, or explain why it is dropped."""
    object_id, revision_id, payload_json, digest, commit_seq = row
    try:
        body = json.loads(payload_json)
    except (TypeError, ValueError):
        return None, "unreadable_knowledge_body"
    if not isinstance(body, Mapping):
        return None, "unreadable_knowledge_body"
    scope = body.get("scope")
    if scope not in ("project", "shared"):
        return None, "unknown_knowledge_scope"
    if scope == "shared" and not allow_shared:
        return None, None
    matched, coverage = _match_fields(body, needle, terms)
    if not matched:
        return None, None
    title = str(body.get("title", ""))
    ref = ObjectRef(store.project_id, _KNOWLEDGE_TYPE, object_id, revision_id)
    return {
        "object_ref": ref.to_dict(),
        "digest": digest,
        "title": title,
        "claim": body.get("claim", ""),
        "scope": scope,
        "status": body.get("status", "candidate"),
        "validity": _validity(body),
        "sensitivity": body.get("sensitivity", "internal"),
        "source_refs": [
            dict(ref_dict) if isinstance(ref_dict, Mapping) else ref_dict
            for ref_dict in body.get("source_refs", [])
        ],
        "matched_fields": matched,
        "match_weight": _match_weight(matched, title, needle),
        "commit_seq": str(commit_seq),
        "title_rank": 4 if coverage else _title_rank(title, needle),
        "coverage": coverage,
    }, None


def _rank(hit: Mapping[str, Any]) -> tuple:
    return (
        int(hit["title_rank"]),
        -int(hit["coverage"]),
        -int(hit["match_weight"]),
        -int(hit["commit_seq"]),
        str(hit["object_ref"]["object_id"]),
    )


def search_knowledge(
    store: Any,
    payload: Mapping[str, Any],
    *,
    as_of_seq: str | int,
    shared_configured: bool = False,
) -> dict[str, Any]:
    """Return ranked knowledge hits for an exact read watermark.

    ``payload`` is already schema-validated: ``query`` is a non-empty string,
    ``allow_shared`` a bool and ``limit`` in 1..100.
    """
    query = payload["query"]
    allow_shared = bool(payload["allow_shared"])
    limit = int(payload["limit"])
    needle = _normalise(query)
    terms = set(_terms(needle))

    rows, truncated_scan = _scan_current_heads(store, as_of_seq)
    gaps: set[str] = set()
    if truncated_scan:
        gaps.add("candidate_scan_truncated")
    if allow_shared and not shared_configured:
        gaps.add("shared_scope_not_configured")

    hits: list[dict[str, Any]] = []
    for row in rows:
        hit, gap = _adapt_row(store, row, needle, terms, allow_shared)
        if gap:
            gaps.add(gap)
        if hit is not None:
            hits.append(hit)

    hits.sort(key=_rank)
    returned = hits[:limit]
    for hit in returned:
        del hit["title_rank"], hit["coverage"]
    return {
        "query": query,
        "allow_shared": allow_shared,
        "limit": limit,
        "hits": returned,
        "total": len(hits),
        "truncated": len(hits) > len(returned),
        "gaps": sorted(gaps),
    }
