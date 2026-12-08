"""context.sync: bounded index + delta + bodies + manifest in one read transaction.

Protocol 1.1.0 query. The caller (bootstrap ``_query_handler``) already opened
the short read transaction, resolved the trusted scope and fixed ``as_of``; this
module only issues set-based SELECTs against that connection — it never opens a
transaction, never writes and never loops one query per object (no N+1 reads).

Semantics (design §2.5):

* ``as_of_seq`` is the snapshot watermark: every read is bounded by
  ``commit_seq <= as_of``; a caller-supplied ``as_of_seq`` is honoured as-is, so
  later writes stay invisible for that snapshot (A5);
* ``index`` is the active ``current`` head rows at ``as_of`` (type filtered,
  ``max_rows`` truncated with explicit ``gaps``/``excluded``);
* ``changed`` is the delta ``commit_seq ∈ (watermark, as_of]`` with
  old/new revision IDs and ``change_kind``; on row-budget truncation only a
  contiguous commit prefix is returned and ``next_watermark`` continues there —
  entries are never duplicated and never skipped;
* ``bodies`` returns only content whose revision+digest is not in
  ``known_digests`` (``unchanged: true, bytes: 0`` otherwise), only
  ``mandatory_refs`` when ``inline="mandatory"``; the byte budget is explicit
  (``gaps``/``excluded``), never a silent truncation;
* ``manifest`` carries the query watermark, ``index_digest`` (JCS SHA-256 of the
  index rows), budget counters and ``projection_version``.
"""

from __future__ import annotations

import json
from typing import Any, Iterable, Mapping

from ...contracts.digest import canonicalize, sha256_digest
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input, scope_mismatch
from ..store.privacy import WORKBENCH_PRIVATE_TYPES

DEFAULT_MAX_ROWS = 200
MAX_ROWS_LIMIT = 1000
DEFAULT_MAX_BODY_BYTES = 65536
MAX_BODY_BYTES_LIMIT = 1048576
PROJECTION_VERSION = "p06-context-sync-1.1.0"

INLINE_CHANGED = "changed"
INLINE_MANDATORY = "mandatory"
INLINE_NONE = "none"
INLINE_MODES = frozenset({INLINE_CHANGED, INLINE_MANDATORY, INLINE_NONE})

DECISIVE_OBJECT_TYPES = frozenset({"requirement", "acceptance", "approval", "decision"})

#: Reasons reported in ``excluded[]``.
EXCLUDED_BUDGET = "budget"
EXCLUDED_KNOWN_DIGEST = "known_digest"
EXCLUDED_NOT_VISIBLE = "not_visible"


def _int_arg(value: Any, name: str, minimum: int, maximum: int, default: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, int):
        raise KernelError(invalid_input(f"context.sync {name} must be an integer"))
    if not minimum <= value <= maximum:
        raise KernelError(
            invalid_input(f"context.sync {name} must be between {minimum} and {maximum}")
        )
    return value


def _watermark_seq(payload: Mapping[str, Any]) -> int:
    raw = payload.get("watermark")
    if raw is None:
        return 0
    if not isinstance(raw, Mapping):
        raise KernelError(invalid_input("context.sync watermark must be an object"))
    seq = raw.get("commit_seq", "0")
    if not isinstance(seq, str) or not seq.isdigit():
        raise KernelError(invalid_input("context.sync watermark.commit_seq must be a decimal string"))
    return int(seq)


def _known_digests(payload: Mapping[str, Any]) -> dict[tuple[str, str, str], str]:
    raw = payload.get("known_digests", ())
    if not isinstance(raw, (list, tuple)):
        raise KernelError(invalid_input("context.sync known_digests must be an array"))
    known: dict[tuple[str, str, str], str] = {}
    for entry in raw:
        if not isinstance(entry, Mapping):
            raise KernelError(invalid_input("context.sync known_digests entries must be objects"))
        try:
            key = (entry["object_type"], entry["object_id"], entry["revision_id"])
            digest = entry["digest"]
        except KeyError as exc:
            raise KernelError(invalid_input("context.sync known_digest is incomplete")) from exc
        if not all(isinstance(part, str) for part in (*key, digest)):
            raise KernelError(invalid_input("context.sync known_digest fields must be strings"))
        known[key] = digest
    return known


def _object_types(payload: Mapping[str, Any]) -> tuple[str, ...]:
    raw = payload.get("object_types")
    if raw is None:
        return ()
    if not isinstance(raw, (list, tuple)):
        raise KernelError(invalid_input("context.sync object_types must be an array"))
    types: list[str] = []
    for entry in raw:
        if not isinstance(entry, str) or not entry:
            raise KernelError(invalid_input("context.sync object_types entries must be strings"))
        types.append(entry)
    return tuple(sorted(set(types)))


def _type_filter(column: str, object_types: Iterable[str], args: list[Any]) -> str:
    types = list(object_types)
    if not types:
        return ""
    placeholders = ",".join("?" for _ in types)
    args.extend(types)
    return f" AND {column} IN ({placeholders})"


def _visible_semantic_record_filter(
    alias: str, as_of: int, session_id: str | None, args: list[Any]
) -> str:
    """Constrain conversation scope and enforce lifecycle at the read watermark.

    Deletion hides every watermark. Withdrawal hides reads at or after its
    effective commit, while explicitly requested earlier snapshots remain
    readable. ``alias`` is an internal SQL alias, never caller input.
    """
    placeholders = ",".join("?" for _ in WORKBENCH_PRIVATE_TYPES)
    args.extend((*sorted(WORKBENCH_PRIVATE_TYPES), session_id, as_of))
    return (
        f" AND {alias}.type NOT IN ({placeholders})"
        f" AND CASE WHEN {alias}.type <> 'semantic_record' THEN 1"
        f" WHEN json_valid({alias}.payload_json) THEN ("
        f" (json_extract({alias}.payload_json, '$.scope') = 'project' OR ("
        f" json_extract({alias}.payload_json, '$.scope') = 'conversation' AND"
        f" json_extract({alias}.payload_json, '$.conversation_id') = ?))"
        " AND NOT EXISTS ("
        "SELECT 1 FROM semantic_record_lifecycle lifecycle"
        f" WHERE lifecycle.project_id={alias}.project_id"
        f" AND lifecycle.object_id={alias}.object_id"
        " AND (lifecycle.action='deleted' OR lifecycle.effective_seq<=?)))"
        " ELSE 0 END"
    )


def _index_rows(
    conn, project_id: str, as_of: int, object_types: tuple[str, ...], session_id: str | None
) -> list[dict[str, Any]]:
    args: list[Any] = [project_id, as_of, project_id]
    type_sql = _type_filter("h.type", object_types, args)
    visibility_sql = _visible_semantic_record_filter("r", as_of, session_id, args)
    sql = (
        "SELECT h.type, h.object_id, h.revision_id, r.digest, h.commit_seq, h.head_version,"
        " h.pointer_name"
        " FROM head_history h"
        " JOIN (SELECT type, object_id, MAX(commit_seq) AS max_seq FROM head_history"
        "       WHERE project_id=? AND pointer_name='current' AND commit_seq<=?"
        "       GROUP BY type, object_id) latest"
        "   ON latest.type=h.type AND latest.object_id=h.object_id AND latest.max_seq=h.commit_seq"
        " JOIN revision r ON r.project_id=h.project_id AND r.type=h.type"
        "   AND r.object_id=h.object_id AND r.revision_id=h.revision_id"
        " WHERE h.project_id=? AND h.pointer_name='current'"
        + type_sql
        + visibility_sql
        + " ORDER BY h.type, h.object_id"
    )
    rows = conn.execute(sql, args).fetchall()
    return [
        {
            "object_type": row[0],
            "object_id": row[1],
            "revision_id": row[2],
            "digest": row[3],
            "commit_seq": str(int(row[4])),
            "head_version": str(int(row[5])),
            "pointer_name": row[6],
        }
        for row in rows
    ]


def _changed_rows(
    conn, project_id: str, watermark: int, as_of: int, object_types: tuple[str, ...],
    session_id: str | None,
) -> list[dict[str, Any]]:
    args: list[Any] = [project_id, as_of]
    visibility_sql = _visible_semantic_record_filter("source", as_of, session_id, args)
    args.append(watermark)
    type_sql = _type_filter("r.type", object_types, args)
    sql = (
        "SELECT r.type, r.object_id, r.revision_id, r.ordinal, r.digest, r.commit_seq, r.prev"
        " FROM (SELECT project_id, type, object_id, revision_id, ordinal, digest, commit_seq,"
        "   LAG(revision_id) OVER (PARTITION BY type, object_id ORDER BY ordinal) AS prev"
        "   FROM revision source WHERE project_id=? AND commit_seq<=?"
        + visibility_sql
        + ") r WHERE r.commit_seq > ?"
        + type_sql
        + " ORDER BY r.commit_seq, r.type, r.object_id, r.ordinal"
    )
    rows = conn.execute(sql, args).fetchall()
    changed: list[dict[str, Any]] = []
    for row in rows:
        object_type, object_id, revision_id, ordinal, digest, commit_seq, previous = row
        created = int(ordinal) <= 1 or previous is None
        changed.append(
            {
                "object_type": object_type,
                "object_id": object_id,
                "revision_id": revision_id,
                "old_revision_id": None if created else previous,
                "new_revision_id": revision_id,
                "digest": digest,
                "commit_seq": str(int(commit_seq)),
                "change_kind": "created" if created else "revised",
            }
        )
    return changed


def _contiguous_changed_prefix(
    changed: list[dict[str, Any]], max_rows: int, gaps: list[dict[str, Any]]
) -> bool:
    """Truncate *changed* to a contiguous commit prefix in place; return truncated?"""
    total = len(changed)
    if total <= max_rows:
        return False
    cut = 0
    count = 0
    index = 0
    while index < total:
        commit_seq = changed[index]["commit_seq"]
        end = index
        while end < total and changed[end]["commit_seq"] == commit_seq:
            end += 1
        group = end - index
        if count + group > max_rows:
            break
        count += group
        cut = end
        index = end
    if cut == 0:
        # A single commit already exceeds the row budget. Include that commit
        # entirely: the watermark is commit-granular, so a partial commit would
        # either duplicate or skip rows on the next sync. The gap is explicit.
        commit_seq = changed[0]["commit_seq"]
        end = 0
        while end < total and changed[end]["commit_seq"] == commit_seq:
            end += 1
        del changed[end:]
        gaps.append(
            {
                "reason": "budget",
                "detail": (
                    f"commit {commit_seq} alone has {end} revisions; row budget "
                    f"{max_rows} exceeded once to keep the delta contiguous"
                ),
                "object_type": changed[0]["object_type"],
            }
        )
        return True
    del changed[cut:]
    gaps.append(
        {
            "reason": "budget",
            "detail": (
                f"changed truncated at {cut} of {total} revisions; next_watermark resumes "
                f"at commit {changed[-1]['commit_seq']}"
            ),
        }
    )
    return True


def _fetch_revision_bodies(
    conn, project_id: str, refs: list[ObjectRef], *, as_of: int, session_id: str | None
) -> dict[tuple[str, str, str], dict[str, Any]]:
    """One set-based SELECT for every body candidate (no per-object N+1 reads)."""
    if not refs:
        return {}
    placeholders = ",".join(["(?,?,?)"] * len(refs))
    args: list[Any] = [project_id]
    for ref in refs:
        args.extend([ref.object_type, ref.object_id, ref.revision_id])
    visibility_sql = _visible_semantic_record_filter("r", as_of, session_id, args)
    rows = conn.execute(
        "SELECT type, object_id, revision_id, payload_json, digest, commit_seq"
        f" FROM revision r WHERE r.project_id=? AND (r.type,r.object_id,r.revision_id) IN ({placeholders})"
        + visibility_sql,
        args,
    ).fetchall()
    fetched: dict[tuple[str, str, str], dict[str, Any]] = {}
    for row in rows:
        fetched[(row[0], row[1], row[2])] = {
            "payload": json.loads(row[3]),
            "digest": row[4],
            "commit_seq": int(row[5]),
        }
    return fetched


def _body_candidates(
    inline: str,
    changed: list[dict[str, Any]],
    mandatory_refs: list[ObjectRef],
) -> list[dict[str, Any]]:
    candidates: list[dict[str, Any]] = []
    if inline == INLINE_CHANGED:
        for entry in changed:
            candidates.append(
                {
                    "object_type": entry["object_type"],
                    "object_id": entry["object_id"],
                    "revision_id": entry["new_revision_id"],
                    "digest": entry["digest"],
                    "mandatory": False,
                }
            )
    elif inline == INLINE_MANDATORY:
        for ref in mandatory_refs:
            candidates.append(
                {
                    "object_type": ref.object_type,
                    "object_id": ref.object_id,
                    "revision_id": ref.revision_id,
                    "digest": None,
                    "mandatory": True,
                }
            )
    return candidates


def _bodies(
    conn,
    project_id: str,
    *,
    as_of: int,
    session_id: str | None,
    inline: str,
    changed: list[dict[str, Any]],
    mandatory_refs: list[ObjectRef],
    known: Mapping[tuple[str, str, str], str],
    max_body_bytes: int,
    gaps: list[dict[str, Any]],
    excluded: list[dict[str, Any]],
    required_missing: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], int, int]:
    if inline == INLINE_NONE:
        return [], 0, 0
    candidates = _body_candidates(inline, changed, mandatory_refs)
    to_fetch: list[ObjectRef] = []
    for candidate in candidates:
        key = (
            candidate["object_type"],
            candidate["object_id"],
            candidate["revision_id"],
        )
        # Non-semantic bodies preserve the zero-read known-digest fast path.
        # Semantic records still go through session and lifecycle filtering
        # before a known digest can match.
        if (
            key in known
            and known[key] == candidate["digest"]
            and candidate["object_type"] != "semantic_record"
            and candidate["object_type"] not in WORKBENCH_PRIVATE_TYPES
        ):
            continue
        to_fetch.append(
            ObjectRef(project_id, candidate["object_type"], candidate["object_id"],
                      candidate["revision_id"])
        )
    fetched = _fetch_revision_bodies(conn, project_id, to_fetch, as_of=as_of, session_id=session_id)
    bodies: list[dict[str, Any]] = []
    used_bytes = 0
    known_matches = 0
    for candidate in candidates:
        object_type = candidate["object_type"]
        object_id = candidate["object_id"]
        revision_id = candidate["revision_id"]
        ref_dict = {
            "project_id": project_id,
            "object_type": object_type,
            "object_id": object_id,
            "revision_id": revision_id,
        }
        key = (object_type, object_id, revision_id)
        if (
            candidate["digest"] is not None
            and key in known
            and known[key] == candidate["digest"]
            and object_type != "semantic_record"
            and object_type not in WORKBENCH_PRIVATE_TYPES
        ):
            # The changed entry carried the ledger digest, so no body read is
            # needed at all: unchanged retransmission is zero bytes (A4).
            known_matches += 1
            bodies.append({"ref": ref_dict, "digest": candidate["digest"], "unchanged": True, "bytes": 0})
            continue
        row = fetched.get(key)
        if row is None or row["commit_seq"] > as_of:
            excluded.append(
                {"object_type": object_type, "object_id": object_id,
                 "reason": EXCLUDED_NOT_VISIBLE}
            )
            gaps.append(
                {
                    "reason": EXCLUDED_NOT_VISIBLE,
                    "detail": f"{object_type}/{object_id}@{revision_id} is not visible at as_of",
                    "object_type": object_type,
                }
            )
            if candidate["mandatory"]:
                required_missing.append(ref_dict)
            continue
        if key in known and known[key] == row["digest"]:
            # Mandatory refs carry no digest of their own; compare the ledger
            # digest only after the single metadata read, never trust the input.
            known_matches += 1
            bodies.append({"ref": ref_dict, "digest": row["digest"], "unchanged": True, "bytes": 0})
            continue
        body_bytes = len(canonicalize(row["payload"]))
        if used_bytes + body_bytes > max_body_bytes:
            excluded.append(
                {"object_type": object_type, "object_id": object_id,
                 "reason": EXCLUDED_BUDGET}
            )
            gaps.append(
                {
                    "reason": "body_bytes",
                    "detail": (
                        f"{object_type}/{object_id} body needs {body_bytes} canonical bytes; "
                        f"{max_body_bytes - used_bytes} of the body budget remains"
                    ),
                    "object_type": object_type,
                }
            )
            continue
        used_bytes += body_bytes
        bodies.append(
            {
                "ref": ref_dict,
                "digest": row["digest"],
                "body": row["payload"],
                "bytes": body_bytes,
            }
        )
    return bodies, used_bytes, known_matches


def _excluded_counts(excluded: Iterable[dict[str, Any]]) -> dict[str, int]:
    counts: dict[str, int] = {}
    for entry in excluded:
        reason = entry["reason"]
        counts[reason] = counts.get(reason, 0) + 1
    return counts


def build_sync(
    conn,
    project_id: str,
    payload: Mapping[str, Any],
    *,
    as_of: int,
    include_index: bool = True,
    session_id: str | None = None,
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Build the ``context.sync`` data object.

    Returns ``(data, required_missing)``; the caller merges ``required_missing``
    and the internal gaps into the outer ``ReadEnvelope.finalize`` so the
    envelope's completeness/freshness never silently ignores a budget cut.
    """
    if not isinstance(payload, Mapping) or not payload.get("purpose"):
        raise KernelError(invalid_input("context.sync purpose is required"))
    max_rows = _int_arg(
        payload.get("max_rows"), "max_rows", 1, MAX_ROWS_LIMIT, DEFAULT_MAX_ROWS
    )
    max_body_bytes = _int_arg(
        payload.get("max_body_bytes"),
        "max_body_bytes",
        0,
        MAX_BODY_BYTES_LIMIT,
        DEFAULT_MAX_BODY_BYTES,
    )
    watermark = _watermark_seq(payload)
    if watermark > as_of:
        raise KernelError(invalid_input("context.sync watermark is ahead of as_of_seq"))
    inline = payload.get("inline", INLINE_CHANGED)
    if inline not in INLINE_MODES:
        raise KernelError(invalid_input("context.sync inline must be changed/mandatory/none"))
    known = _known_digests(payload)
    object_types = _object_types(payload)
    mandatory_refs: list[ObjectRef] = []
    for raw in payload.get("mandatory_refs", ()):
        try:
            ref = ObjectRef.from_dict(raw)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input("context.sync mandatory_refs are invalid")) from exc
        if ref.project_id != project_id:
            raise KernelError(scope_mismatch("context.sync mandatory ref belongs to another project"))
        mandatory_refs.append(ref)

    gaps: list[dict[str, Any]] = []
    excluded: list[dict[str, Any]] = []
    required_missing: list[dict[str, Any]] = []

    index_all = _index_rows(conn, project_id, as_of, object_types, session_id) if include_index else []
    if len(index_all) > max_rows:
        omitted = index_all[max_rows:]
        index = index_all[:max_rows]
        gaps.append(
            {
                "reason": "budget",
                "detail": f"index truncated at {max_rows} of {len(index_all)} current rows",
            }
        )
        for row in omitted:
            excluded.append(
                {
                    "object_type": row["object_type"],
                    "object_id": row["object_id"],
                    "reason": EXCLUDED_BUDGET,
                }
            )
    else:
        index = index_all

    changed = _changed_rows(conn, project_id, watermark, as_of, object_types, session_id)
    truncated = _contiguous_changed_prefix(changed, max_rows, gaps)
    if truncated and changed:
        next_watermark = {"commit_seq": changed[-1]["commit_seq"], "event_index": 0}
    else:
        next_watermark = {"commit_seq": str(as_of), "event_index": 0}

    bodies, body_bytes_used, known_matches = _bodies(
        conn,
        project_id,
        as_of=as_of,
        session_id=session_id,
        inline=inline,
        changed=changed,
        mandatory_refs=mandatory_refs,
        known=known,
        max_body_bytes=max_body_bytes,
        gaps=gaps,
        excluded=excluded,
        required_missing=required_missing,
    )

    decisive = any(entry["object_type"] in DECISIVE_OBJECT_TYPES for entry in changed)
    index_digest = sha256_digest(index)
    index_unchanged = payload.get("known_index_digest") == index_digest
    index_delta = None
    if include_index and not index_unchanged and payload.get("known_index_digest"):
        previous = _index_rows(conn, project_id, watermark, object_types, session_id)
        if (len(index_all) <= max_rows and len(previous) <= max_rows
                and sha256_digest(previous) == payload["known_index_digest"]):
            old = {(row["object_type"], row["object_id"]): row for row in previous}
            current = {(row["object_type"], row["object_id"]): row for row in index}
            index_delta = {
                "upsert": [row for key, row in current.items() if old.get(key) != row],
                "removed": [{"object_type": key[0], "object_id": key[1]}
                            for key in old.keys() - current.keys()],
            }
    index_mode = "unchanged" if index_unchanged else ("delta" if index_delta is not None else "full")
    manifest = {
        "query": "context.sync",
        "as_of_seq": str(as_of),
        "watermark": {"commit_seq": str(watermark), "event_index": 0},
        "next_watermark": next_watermark,
        "index_digest": index_digest,
        "index_mode": index_mode,
        "budget": {
            "max_rows": max_rows,
            "max_body_bytes": max_body_bytes,
            "index_rows_used": len(index),
            "changed_rows_used": len(changed),
            "body_bytes_used": body_bytes_used,
        },
        "selected": {
            "index": len(index),
            "changed": len(changed),
            "bodies": len(bodies),
        },
        "excluded": _excluded_counts(excluded),
        "known_digest_matches": known_matches,
        "selected_refs": [{"ref": entry["ref"], "digest": entry.get("digest"),
                           "unchanged": entry.get("unchanged", False)} for entry in bodies],
        "excluded_refs": list(excluded),
        "gaps": list(gaps),
        "projection_version": PROJECTION_VERSION,
    }
    data = {
        "as_of_seq": str(as_of),
        "watermark": {"commit_seq": str(watermark), "event_index": 0},
        "index": [] if index_mode != "full" else index,
        "index_unchanged": index_unchanged,
        "index_delta": index_delta,
        "changed": changed,
        "bodies": bodies,
        "decisive": decisive,
        "excluded": excluded,
        "gaps": gaps,
        "manifest": manifest,
    }
    return data, required_missing
