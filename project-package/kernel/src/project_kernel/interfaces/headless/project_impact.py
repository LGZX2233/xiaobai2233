"""Bounded project handoff projection over committed module and design facts."""

from __future__ import annotations

import json
import re

from ...application.security import require_scope
from ...contracts import sha256_digest
from ...contracts.dto import CommandContext, ObjectRef, ResolvedScope
from ...contracts.errors import KernelError, invalid_input, stale_revision
from ...data.queries.service import QueryService
from ...data.store.uow import UnitOfWork

MAX_BYTES = 7168
MAX_ITEMS = 16
_MAX_MODULES = 256
_MAX_AFFECTED = 4
_CURSOR = re.compile(r"(?:since:[0-9]{1,19}|page:[0-9]{1,19}:[0-9]{1,19}:[0-9]{1,9})")
_MODULE_FIELDS = {
    "baseline_ref": "项目基线",
    "requirement_refs": "需求",
    "acceptance_refs": "验收",
    "declared_depends_on": "依赖",
    "scope_root": "执行范围",
    "source_entries": "源码归属",
}
_LABELS = {"requirement": "需求", "design": "设计", "acceptance": "验收"}
DECISION_CAPABILITY = "host.project-impact.decide"
_DECISION = "project_impact_decision"
_DISPOSITIONS = {"continue_pinned", "revise_plan", "monitor"}


def _page_position(after, requested):
    if after is None:
        return 0, requested, 0
    if not isinstance(after, str) or not _CURSOR.fullmatch(after):
        raise KernelError(invalid_input("project impact cursor is invalid"))
    mode, *values = after.split(":")
    if mode == "since":
        return int(values[0]), requested, 0
    floor, upper, offset = map(int, values)
    if floor > upper or (requested is not None and str(upper) != str(requested)):
        raise KernelError(invalid_input("project impact continuation changed its watermark"))
    return floor, upper, offset


def _head_rows(store, as_of, *, modules=False, floor=0, limit, offset=0, exact_source=None):
    types = "('module')" if modules else "('module','requirement','acceptance','design')"
    source_filter = " AND h.type = ? AND h.object_id = ?" if exact_source else ""
    return store.conn.execute(
        f"""WITH ranked AS (
            SELECT h.type,h.object_id,h.revision_id,h.commit_seq,h.pointer_name,
                   ROW_NUMBER() OVER (
                       PARTITION BY h.type,h.object_id
                       ORDER BY h.commit_seq DESC, h.pointer_name = 'current' DESC
                   ) AS rank
            FROM head_history h
            WHERE h.project_id = ? AND h.type IN {types}
              AND h.pointer_name IN ('current','draft') AND h.commit_seq > ? AND h.commit_seq <= ?
              {source_filter}
        )
        SELECT h.type,h.object_id,h.revision_id,h.commit_seq,h.pointer_name,
               r.ordinal,r.digest,
               CASE WHEN h.type = 'module' THEN r.payload_json ELSE
                   json_object('title', json_extract(r.payload_json, '$.title'),
                               'requirement_ref', json_extract(r.payload_json, '$.requirement_ref'),
                               'requirement_refs', json_extract(r.payload_json, '$.requirement_refs'),
                               'interface_refs', json_extract(r.payload_json, '$.interface_refs'),
                               'source_refs', json_extract(r.payload_json, '$.source_refs')) END
        FROM ranked h JOIN revision r ON r.project_id = ? AND r.type = h.type
                   AND r.object_id = h.object_id AND r.revision_id = h.revision_id
        WHERE h.rank = 1 AND (? OR h.type <> 'module' OR r.ordinal > 1)
        ORDER BY h.commit_seq DESC, h.type, h.object_id LIMIT ? OFFSET ?""",
        (store.project_id, floor, as_of, *(exact_source or ()), store.project_id, modules, limit, offset),
    ).fetchall()


def _exact_ref(store, row):
    return {**ObjectRef(store.project_id, row[0], row[1], row[2]).to_dict(), "digest": row[6]}


def _identity(ref):
    return ref.get("object_type"), ref.get("object_id")


def _projection_item(store, row, modules, modules_truncated):
    kind, object_id, _, commit_seq, pointer, ordinal, _, raw = row
    body = json.loads(raw)
    if kind == "module":
        previous = store.conn.execute(
            "SELECT payload_json FROM revision WHERE project_id=? AND type='module'"
            " AND object_id=? AND ordinal=?",
            (store.project_id, object_id, ordinal - 1),
        ).fetchone()
        prior = json.loads(previous[0]) if previous else {}
        changes = [label for field, label in _MODULE_FIELDS.items() if prior.get(field) != body.get(field)]
        if not changes:
            return None
        affected = {
            module_id for module_id, (_, candidate) in modules.items()
            if object_id in candidate.get("declared_depends_on", ())
        }
        old_deps = set(prior.get("declared_depends_on", ()))
        new_deps = set(body.get("declared_depends_on", ()))
        changed_deps = old_deps ^ new_deps
        affected.update(changed_deps & modules.keys())
        incomplete = modules_truncated or bool(changed_deps - modules.keys())
        title = f"{object_id} 更新了{'、'.join(changes)}"
    else:
        changed_ref = _exact_ref(store, row)
        if ordinal > 1 and pointer == "draft" and store.conn.execute(
            "SELECT 1 FROM revision WHERE project_id=? AND type=? AND object_id=? AND ordinal=? AND digest=?",
            (store.project_id, kind, object_id, ordinal - 1, changed_ref["digest"]),
        ).fetchone():
            return None
        changed_identity = _identity(changed_ref)
        related = set()
        related.update(_identity(ref) for ref in body.get("requirement_refs") or ())
        if body.get("requirement_ref"):
            related.add(_identity(body["requirement_ref"]))
        affected = set()
        for module_id, (_, candidate) in modules.items():
            pins = [candidate["baseline_ref"], *candidate["requirement_refs"], *candidate["acceptance_refs"]]
            own_pins = [pin for pin in pins if _identity(pin) == changed_identity]
            # A module that already pins this exact revision needs no notice
            # based on pin drift alone. Explicit source/impact links still apply.
            if any(pin["revision_id"] == changed_ref["revision_id"] for pin in own_pins):
                continue
            if own_pins or related.intersection(map(_identity, pins)):
                affected.add(module_id)
        affected.update(
            ref["object_id"] for ref in (body.get("interface_refs") or []) + (body.get("source_refs") or [])
            if ref.get("object_type") == "module" and ref.get("project_id") == store.project_id
            and ref.get("object_id") in modules
            and store.get_revision(ObjectRef.from_dict(ref), as_of_seq=commit_seq) is not None
        )
        directly_linked = affected.copy()
        affected.update(
            module_id for module_id, (_, candidate) in modules.items()
            if directly_linked.intersection(candidate.get("declared_depends_on", ()))
        )
        incomplete = modules_truncated or not affected
        if not affected and ordinal == 1 and not modules_truncated:
            return None
        prefix = f"{_LABELS[kind]}{'草稿' if pointer == 'draft' else '版本'}更新"
        title = f"{prefix} · {body.get('title') or object_id}"
    if not affected:
        state = "unknown"
        next_step = "核对是否影响项目基线和其他模块。"
    else:
        state = "review_needed"
        next_step = "核对关联模块的需求、设计与验收，保存项目层决定。"
    ordered = sorted(affected)
    linked = [_exact_ref(store, modules[mod][0]) for mod in ordered]
    source = _exact_ref(store, row)
    basis = sha256_digest({"source": source, "affected_modules": linked, "incomplete": incomplete})
    return {
        "id": f"{commit_seq}:{kind}:{object_id}",
        "kind": "project-impact",
        "summary": " ".join(title.split())[:160],
        "ref": source,
        "change_state": pointer,
        "affected_modules": linked[:_MAX_AFFECTED],
        "impact_status": state,
        "affected_more": incomplete or len(ordered) > _MAX_AFFECTED,
        "basis": basis,
        "basis_incomplete": incomplete,
        "next_step": next_step,
    }


def _decision_id(source):
    return "impact-" + sha256_digest([source["object_type"], source["object_id"]])


def _decision(store, item, as_of):
    decision_id = _decision_id(item["ref"])
    revision = store.head_as_of(_DECISION, decision_id, "current", as_of)
    if revision is None:
        return {**item, "decision_state": "open"}
    ref = ObjectRef(store.project_id, _DECISION, decision_id, revision)
    row = store.get_revision(ref, as_of_seq=as_of)
    if row is None:
        return {**item, "decision_state": "unknown"}
    decision = row["payload"]
    result = {**item, "decision": {"ref": {**ref.to_dict(), "digest": row["digest"]},
        "source": decision["source"], "disposition": decision["disposition"], "reason": decision["reason"]}}
    if decision["basis"] != item["basis"]:
        return {**result, "decision_state": "reopened", "next_step": "依据已更新，请重新核对影响并保存处理决定。"}
    if item["basis_incomplete"]:
        return {**result, "decision_state": "recorded_partial", "next_step": "已保存现有处置，仍需补齐受影响的范围。"}
    return {**result, "decision_state": "decided", "impact_status": "resolved", "next_step": "本版影响已处理。"}


def _modules(store, as_of):
    rows = _head_rows(store, as_of, modules=True, limit=_MAX_MODULES + 1)
    return {row[1]: (row, json.loads(row[7])) for row in rows[:_MAX_MODULES]}, len(rows) > _MAX_MODULES


def decide_project_impact(store, scope: ResolvedScope, *, source, basis, disposition, reason):
    """Publish the authenticated operator's decision on the exact displayed basis."""
    require_scope(store, scope, DECISION_CAPABILITY)
    try:
        ref = ObjectRef.from_dict(source)
        valid_source = set(source) == {*ref.to_dict(), "digest"} and ref.project_id == store.project_id
    except (KeyError, TypeError, ValueError):
        valid_source = False
    if (not valid_source or ref.object_type not in {*_LABELS, "module"}
            or not isinstance(basis, str) or not re.fullmatch(r"[a-f0-9]{64}", basis)
            or not isinstance(disposition, str) or disposition not in _DISPOSITIONS
            or not isinstance(reason, str) or not 1 <= len(reason.strip()) <= 256):
        raise KernelError(invalid_input("project impact decision is invalid"))

    body = {"source": source, "basis": basis, "disposition": disposition, "reason": reason.strip()}
    digest = sha256_digest(body)
    key = f"impact-decision-{digest}"
    ctx = CommandContext(scope, key, key, digest)

    def publish(handles):
        as_of = store.next_commit_seq() - 1
        rows = _head_rows(store, as_of, limit=1, exact_source=(ref.object_type, ref.object_id))
        if not rows:
            raise KernelError(stale_revision("project impact source is no longer current"))
        item = _projection_item(store, rows[0], *_modules(store, as_of))
        if item is None or item["ref"] != source or item["basis"] != basis:
            raise KernelError(stale_revision("project impact changed since it was displayed"))
        payload = {**body, "operator": scope.principal_id, "session_id": scope.session_id,
                   "as_of_seq": str(as_of), "basis_incomplete": item["basis_incomplete"]}
        decision_id = _decision_id(source)
        before = store.get_head(_DECISION, decision_id, "current")
        result = handles.records.append_revision(_DECISION, decision_id, payload, "project_impact_decision.v1")
        handles.records.publish_head(result, "current", str(before["head_version"]) if before else "0")
        handles.audit("host.project_impact.decided", payload, object_refs=[result.to_dict(), ref.to_dict()])
        handles.outcome.object_refs = (result,)

    return UnitOfWork(store, ctx, "host.project_impact.decide").execute(publish).to_dict()


def read_project_impact(
    store, scope: ResolvedScope, *, after=None, as_of_seq=None, limit=MAX_ITEMS,
) -> dict:
    """Read project review candidates from versioned facts at one fixed watermark.

    A candidate is evidence of a committed change and declared relationships.
    Review decisions and project adoption retain their existing owners.
    """
    require_scope(store, scope, "project.read")
    if type(limit) is not int or not 1 <= limit <= MAX_ITEMS:
        raise KernelError(invalid_input("project impact limit must be between 1 and 16"))
    floor, requested, offset = _page_position(after, as_of_seq)
    queries = QueryService(store)
    with queries._read_tx():
        as_of = queries._envelope().resolve_as_of(requested)
        if floor > as_of:
            raise KernelError(invalid_input("project impact cursor is ahead of its watermark"))
        scan_limit = min(64, max(16, limit * 4))
        rows = _head_rows(store, as_of, floor=floor, limit=scan_limit + 1, offset=offset)
        modules, incomplete = _modules(store, as_of) if rows else ({}, False)
        page = {
            "project_id": store.project_id,
            "store_id": store.store_id,
            "as_of_seq": str(as_of),
            "next_cursor": f"since:{as_of}",
            "has_more": False,
            "impacts": [],
        }
        consumed = 0
        # Leave space for continuation metadata in the final envelope.
        for row in rows[:scan_limit]:
            if len(page["impacts"]) >= limit:
                break
            item = _projection_item(store, row, modules, incomplete)
            if item is not None:
                page["impacts"].append(_decision(store, item, as_of))
                if len(json.dumps(page, ensure_ascii=False).encode("utf-8")) > MAX_BYTES - 128:
                    page["impacts"].pop()
                    break
            consumed += 1
        if consumed < len(rows):
            page["next_cursor"] = f"page:{floor}:{as_of}:{offset + consumed}"
            page["has_more"] = True
        return page
