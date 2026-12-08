"""Verify a work correction against exact, formally confirmed requirement history."""

from __future__ import annotations

import re

from project_kernel.application.project_workbench import SOURCE
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.dto import ObjectRef


def _ref(raw, store, kind, object_id):
    try:
        ref = ObjectRef.from_dict(raw)
    except (KeyError, TypeError, ValueError):
        return None
    if (ref.project_id, ref.object_type, ref.object_id) != (store.project_id, kind, object_id):
        return None
    return ref


def _head(store, kind, object_id, as_of):
    head = store.get_head(kind, object_id, "current", as_of_seq=as_of)
    return ObjectRef(store.project_id, kind, object_id, head["revision_id"]) if head else None


def _body(store, ref, as_of):
    row = store.get_revision(ref, as_of_seq=as_of) if ref else None
    return row["payload"] if row else None


def _criteria(store, requirement, confirmed_ref, as_of):
    draft = _ref(requirement.get("confirmed_from_ref"), store, "requirement", confirmed_ref.object_id)
    acceptances = requirement.get("acceptance_refs")
    if draft is None or draft == confirmed_ref or not isinstance(acceptances, list) or len(acceptances) != 1:
        return None
    acceptance_ref = _ref(acceptances[0], store, "acceptance", confirmed_ref.object_id)
    if acceptance_ref is None or _head(store, "acceptance", confirmed_ref.object_id, as_of) != acceptance_ref:
        return None
    acceptance = _body(store, acceptance_ref, as_of)
    if not acceptance or acceptance.get("requirement_ref") != draft.to_dict():
        return None
    items = [item for item in acceptance.get("acceptance_items", ()) if item.get("required") is True]
    if not items or any(item.get("requirement_ref") != draft.to_dict() for item in items):
        return None
    # Rebinding or renaming an acceptance item leaves its criteria unchanged.
    meaning = {sha256_digest({key: value for key, value in item.items() if key not in {"requirement_ref", "item_id"}})
               for item in items}
    return draft, meaning


def _changes_required_criteria(store, source, ref, criteria, as_of):
    while True:
        head = store.get_head("requirement", ref.object_id, "current", as_of_seq=as_of)
        if head is None or head["revision_id"] != ref.revision_id:
            return False
        as_of = head["updated_seq"] - 1
        if as_of < 0:
            return False
        ref = _head(store, "requirement", ref.object_id, as_of)
        if ref is None:
            return True
        body = _body(store, ref, as_of)
        previous = _criteria(store, body, ref, as_of) if body else None
        if previous is None:
            return False
        if previous[1] != criteria:
            return True
        if source not in body.get("source_refs", ()):
            return False


def resolved_work_source_requirement(store, source_ref, requirement_ids, *, as_of=None) -> ObjectRef | None:
    """Return a confirmed requirement covering this shared work source, at one Store snapshot."""
    if source_ref.project_id != store.project_id or source_ref.object_type != SOURCE:
        return None
    if _head(store, SOURCE, source_ref.object_id, as_of) != source_ref:
        return None
    source = _body(store, source_ref, as_of)
    if (not source or source.get("requiresRevision") is not True or not source.get("workId")
            or not re.fullmatch(r"[0-9a-f]{64}", source.get("sharedRequestDigest", ""))):
        return None
    raw_source = source_ref.to_dict()
    for object_id in requirement_ids:
        ref = _head(store, "requirement", object_id, as_of)
        requirement = _body(store, ref, as_of)
        if not requirement or raw_source not in requirement.get("source_refs", ()):
            continue
        confirmed = _criteria(store, requirement, ref, as_of)
        if confirmed is None:
            continue
        draft, signature = confirmed
        original = _body(store, draft, as_of)
        if (original and raw_source in original.get("source_refs", ())
                and _changes_required_criteria(store, raw_source, ref, signature, as_of)):
            return ref
    return None
