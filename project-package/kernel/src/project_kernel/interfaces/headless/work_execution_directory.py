"""Fixed-watermark pages for the records owned by a work's formal task."""

from __future__ import annotations

import json
import re

from ...application.execution_flow.checker import RECEIPT_TYPE
from ...application.execution_flow.dispatch import DISPATCH_OBJECT_TYPES
from ...application.execution_flow.task_form import FORM_OBJECT_TYPE
from ...application.execution_flow.workflow_evidence import _TaskEvidence, read_check_items
from ...application.project_combination import CANDIDATE as COMBINATION
from ...application.project_combination import PACKAGE
from ...application.project_workbench import MODULE
from ...contracts import ObjectRef, sha256_digest
from ...contracts.errors import KernelError, invalid_input, reference_not_found
from ...data.queries.service import QueryService
from ...data.queries.watermarks import ReadEnvelope, decode_page_token, encode_page_token
from .project_directory import _current_pin, _directory_result, _work_context

_BRANCH = DISPATCH_OBJECT_TYPES["branch"]
_BATCH = DISPATCH_OBJECT_TYPES["batch"]
_CANDIDATE = "candidate_manifest"
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
_DIGEST = re.compile(r"[0-9a-f]{64}\Z")
_EXACT = {"project_id", "object_type", "object_id", "revision_id", "digest"}


def _id(value):
    return isinstance(value, str) and _ID.fullmatch(value)


def _check_ref(value, project_id):
    return (isinstance(value, dict) and value.keys() == _EXACT and value["project_id"] == project_id
            and value["object_type"] == RECEIPT_TYPE and _id(value["object_id"]) and _id(value["revision_id"])
            and isinstance(value["digest"], str) and _DIGEST.fullmatch(value["digest"]))


def read_execution_directory(store, scope, *, kind, cursor, limit, as_of, work_id, module_id,
                             check_ref, item_id):
    if type(limit) is not int or not 1 <= limit <= 50:
        raise KernelError(invalid_input("execution directory limit must be between 1 and 50"))
    if kind == "module-packages":
        if not _id(module_id) or work_id is not None:
            raise KernelError(invalid_input("module packages require a module id"))
    elif not _id(work_id) or module_id is not None:
        raise KernelError(invalid_input("execution directory requires a work id"))
    if kind == "work-check-items":
        if not _check_ref(check_ref, store.project_id) or (item_id is not None and not _id(item_id)):
            raise KernelError(invalid_input("check items require a local exact check receipt and a valid item id"))
    elif check_ref is not None or item_id is not None:
        raise KernelError(invalid_input("check and item filters require work-check-items"))

    binding = dict(query="workbench.project-execution-directory", project_id=store.project_id, store_id=store.store_id,
                   filter_hash=sha256_digest([kind, work_id, module_id, check_ref, item_id, scope.mode]))
    requested, after = as_of, ""
    if cursor is not None:
        if not isinstance(cursor, str) or len(cursor) > 2048:
            raise KernelError(invalid_input("invalid execution directory cursor"))
        requested, after = decode_page_token(cursor, requested_as_of=as_of, **binding)
    with QueryService(store)._read_tx():
        watermark = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(requested)
        if kind == "module-packages":
            module_ref = _current_pin(store, MODULE, module_id, watermark)
            if module_ref is None:
                raise KernelError(reference_not_found("module was not published at this watermark"))
            extra = {"moduleId": module_id, "moduleRef": module_ref}
            task = formal = None
        else:
            _, extra = _work_context(store, work_id, watermark)
            formal = extra.pop("formalBinding")
            if formal is None:
                if kind == "work-check-items":
                    raise KernelError(reference_not_found("work has no formal task at this watermark"))
                return _directory_result(store, kind, watermark, items=[], next_cursor=None,
                                         coverage={"state": "complete", "reason": "no-formal-binding"}, **extra)
            task = ObjectRef.from_dict(formal["taskRef"])
            extra["taskRef"] = formal["taskRef"]
        gaps = []
        if kind == "work-check-items":
            items, last, check, truncated = read_check_items(store, scope, task, watermark, check_ref, item_id, after, limit)
            extra.update(checkRef=check["objectRef"], checkerVersion=check["checkerVersion"],
                         workTaskRef=extra["taskRef"], taskRef=check["taskRef"], attemptRef=check["attemptRef"],
                         packetRef=check["packetRef"], acceptanceRef=check["acceptanceRef"])
            gaps.extend({"field": name, "reason": "read-limit"} for name in truncated)
        else:
            evidence = _TaskEvidence(store, task, scope.mode, watermark, limit)
            package_id = module_id if kind == "module-packages" else None
            rows = _rows(store, kind, task, formal, scope.mode, package_id, watermark, after, limit)
            items = []
            for key, record_type, oid, revision, digest, raw in rows[:limit]:
                ref = {**ObjectRef(store.project_id, record_type, oid, revision).to_dict(), "digest": digest}
                item = _row(evidence, ref, json.loads(raw), formal)
                if item is None:
                    gaps.append({"id": oid, "reason": "source-unavailable"})
                else:
                    items.append({"id": oid, "ref": ref, **item})
            last = rows[limit - 1][0] if len(rows) > limit else None
            gaps.extend({"field": name, "reason": "read-limit"} for name in sorted(evidence.truncated))
    next_cursor = encode_page_token(**binding, as_of_seq=watermark, last_key=last) if last is not None else None
    state = "unknown" if gaps else "partial" if next_cursor else "complete"
    return _directory_result(store, kind, watermark, items=items, next_cursor=next_cursor,
                             coverage={"state": state, "gaps": gaps}, **extra)


def _attempt_is_owned(attempt):
    return f"""json_extract({attempt}.payload_json, '$.mode')=:mode
               AND json_extract({attempt}.payload_json, '$.task_ref.project_id')=:project
               AND json_extract({attempt}.payload_json, '$.task_ref.object_type')='task'
               AND json_extract({attempt}.payload_json, '$.task_ref.object_id')=:task"""


def _references(path, target):
    return f"""json_extract(r.payload_json, '{path}.project_id')={target}.project_id
               AND json_extract(r.payload_json, '{path}.object_type')={target}.type
               AND json_extract(r.payload_json, '{path}.object_id')={target}.object_id
               AND json_extract(r.payload_json, '{path}.revision_id')={target}.revision_id
               AND COALESCE(json_extract(r.payload_json, '{path}.digest'),{target}.digest)={target}.digest
               AND {target}.commit_seq<=r.commit_seq"""


def _rows(store, kind, task, formal, mode, module_id, watermark, after, limit):
    args = {"project": store.project_id, "mode": mode, "seq": watermark, "after": after, "limit": limit + 1,
            "task": task.object_id if task else None, "batch": _BATCH, "branch": _BRANCH,
            "candidate": _CANDIDATE, "combination": COMBINATION, "check": RECEIPT_TYPE, "package": PACKAGE}
    key = "r.type || ':' || r.object_id" if kind == "work-candidates" else "r.object_id"
    if kind == "work-attempts":
        types = "e.type='attempt'"
        belongs = _attempt_is_owned("r")
    elif kind == "work-branches":
        types = "e.type=:branch"
        belongs = f"""EXISTS (SELECT 1 FROM revision b WHERE b.type=:batch AND b.project_id=r.project_id
                          AND {_references('$.batch_ref', 'b')}
                          AND json_extract(b.payload_json, '$.task_form_ref.project_id')=:project
                          AND json_extract(b.payload_json, '$.task_form_ref.object_type')='task'
                          AND json_extract(b.payload_json, '$.task_form_ref.object_id')=:task)
                     AND EXISTS (SELECT 1 FROM revision p WHERE p.type='execution_packet' AND p.project_id=r.project_id
                          AND {_references('$.design_packet_ref', 'p')} AND json_extract(p.payload_json, '$.mode')=:mode)"""
    elif kind == "module-packages":
        types = "e.type=:package"
        belongs = "json_extract(r.payload_json, '$.moduleRef.object_id')=:module"
        args["module"] = module_id
    else:
        is_check = kind == "work-checks"
        types = "e.type=:check" if is_check else "e.type IN (:candidate,:combination)"
        path = "$.inputs.attempt_ref" if is_check else "$.attempt_ref"
        belongs = f"""EXISTS (SELECT 1 FROM revision a WHERE a.type='attempt' AND a.project_id=r.project_id
                    AND {_references(path, 'a')} AND {_attempt_is_owned('a')})"""
        if is_check:
            belongs += """ AND EXISTS (SELECT 1 FROM command_receipt c, json_each(c.receipt_json, '$.object_refs') o
                WHERE c.commit_seq=r.commit_seq AND c.principal_id=r.principal_id
                  AND c.command_kind='execution_flow.check' AND c.status IN ('committed','accepted')
                  AND json_extract(o.value, '$.project_id')=r.project_id AND json_extract(o.value, '$.object_type')=r.type
                  AND json_extract(o.value, '$.object_id')=r.object_id AND json_extract(o.value, '$.revision_id')=r.revision_id)"""
        else:
            binding = formal["ref"]
            args.update(work=binding["object_id"], bound_revision=binding["revision_id"], bound_digest=binding["digest"],
                        formal_kind=binding["object_type"])
            belongs = f"""((e.type=:candidate AND {belongs}) OR (e.type=:combination
                AND json_extract(r.payload_json, '$.workBindingRef.project_id')=:project
                AND json_extract(r.payload_json, '$.workBindingRef.object_type')=:formal_kind
                AND json_extract(r.payload_json, '$.workBindingRef.object_id')=:work
                AND json_extract(r.payload_json, '$.workBindingRef.revision_id')=:bound_revision
                AND json_extract(r.payload_json, '$.workBindingRef.digest')=:bound_digest))"""
    return store.conn.execute(
        f"""SELECT {key} AS page_key, r.type, r.object_id, r.revision_id, r.digest, r.payload_json
            FROM entity e JOIN head_history h ON (h.project_id,h.type,h.object_id)=(e.project_id,e.type,e.object_id)
                AND h.pointer_name='current' AND h.commit_seq=(SELECT MAX(x.commit_seq) FROM head_history x
                WHERE (x.project_id,x.type,x.object_id,x.pointer_name)=(e.project_id,e.type,e.object_id,'current')
                  AND x.commit_seq<=:seq)
            JOIN revision r ON (r.project_id,r.type,r.object_id,r.revision_id)=(h.project_id,h.type,h.object_id,h.revision_id)
            WHERE e.project_id=:project AND {types} AND {key}>:after AND {belongs}
            ORDER BY page_key LIMIT :limit""", args,
    ).fetchall()


def _row(evidence, ref, body, formal):
    kind = ref["object_type"]
    if kind == _BRANCH:
        batch, batch_row = evidence.read(body.get("batch_ref"), _BATCH)
        task = evidence.pin(batch_row["payload"].get("task_form_ref"), "task") if batch_row else None
        packet, packet_row = evidence.read(body.get("design_packet_ref"), "execution_packet")
        if (task is None or task["object_id"] != evidence.task.object_id or packet is None
                or packet_row["payload"].get("mode") != evidence.mode):
            return None
        form, form_row = evidence.read(body.get("task_form_ref"), FORM_OBJECT_TYPE)
        if form_row and evidence.pin(form_row["payload"].get("task_ref"), "task") != task:
            return None
        return {"batchId": body.get("batch_id"), "batchRef": batch, "formRef": form,
                "strategyId": form_row["payload"].get("execution_contract", {}).get("strategy_id") if form_row else None,
                "attemptRef": evidence.attempt(body.get("attempt_intent_ref"))[0], "packetRef": packet,
                "status": body.get("status"), "sendStatus": body.get("send_status")}
    if kind == "attempt":
        attempt, _, task = evidence.attempt(ref)
        if attempt is None:
            return None
        return {"taskRef": task, "branchRef": evidence.pin(body.get("dispatch_branch_ref"), _BRANCH),
                "batchId": body.get("dispatch_batch_id"), "branchId": body.get("dispatch_branch_id"),
                "strategyId": body.get("strategy_id"), "executionRootRef": evidence.pin(body.get("execution_root_ref"), "execution_root"),
                "retryOfAttemptRef": evidence.attempt(body.get("retry_of_attempt_ref"))[0], "status": body.get("status")}
    if kind == _CANDIDATE:
        _, row = evidence.read(ref, kind)
        return evidence.candidate(ref, row)
    if kind == RECEIPT_TYPE:
        _, row = evidence.read(ref, kind)
        return evidence.check(ref, row, include_details=False)
    if kind == COMBINATION:
        if body.get("workBindingRef") != formal["ref"]:
            return None
        check_ref, check = evidence.read(body.get("checkerRef"), RECEIPT_TYPE)
        if check is not None and evidence.attempt(check["payload"].get("inputs", {}).get("attempt_ref"))[0] is None:
            check_ref = None
        return {"workBindingRef": formal["ref"], "qualification": body.get("qualification"),
                "checkerReceiptRef": check_ref}
    module_ref = evidence.pin(body.get("moduleRef"), MODULE)
    artifact_ref = evidence.pin(body.get("artifactRef"), "artifact")
    if module_ref is None or artifact_ref is None:
        return None
    lineage = body.get("integrationLineage", {})
    parents = [evidence.pin(raw, PACKAGE) for raw in lineage.get("parentPackageRefs", ())]
    return {"version": body.get("version"), "moduleRef": module_ref, "artifactRef": artifact_ref,
            "parentPackageRefs": [pin for pin in parents if pin is not None]}
