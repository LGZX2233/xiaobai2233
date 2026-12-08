"""Read the public C6 evidence of cross-module integration inputs."""

import json

from ...application.attempt.integration_inputs import INPUT_MANIFEST
from ...application.execution_flow.checker import RECEIPT_TYPE
from ...application.project_combination import (
    CANDIDATE,
    CANDIDATE_ACTION,
    PACKAGE,
    _CombinationSnapshot,
    _exact_pin,
    _head,
    _pin,
)
from ...application.project_workbench import FORMAL_BINDING, MODULE, REQUIREMENT, WORK
from ...contracts import sha256_digest
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, reference_not_found
from .project_relations import _module


def read_group_work_participation_page(store, module_id, after, limit, watermark):
    """Page distinct ordinary works, with the newest verified witness for each.

    The outer directory checks the current project grant and uses one read
    snapshot. Each C6 observation is checked at its own publication watermark
    so subsequent revisions cannot erase or reassign that historical evidence.
    """
    source, _, _ = _module(store, module_id, watermark)
    if source["ref"] is None:
        raise KernelError(reference_not_found("participating module was not published at this watermark"))
    candidates = store.conn.execute(
        """
        SELECT r.object_id,r.revision_id,r.digest,r.commit_seq,r.payload_json,
               json_extract(r.payload_json, '$.workBindingRef.object_id') AS work_id
        FROM revision r
        WHERE r.project_id=:project AND r.type=:kind AND r.payload_schema=:schema
          AND r.commit_seq<=:watermark AND work_id>:after
          AND json_extract(r.payload_json, '$.qualification')='ready'
          AND json_extract(r.payload_json, '$.evidence.state')='ready'
          AND EXISTS (
              SELECT 1 FROM json_each(r.payload_json, '$.packages') selected
              WHERE selected.key=:module
          )
          AND EXISTS (
              SELECT 1 FROM head_history h
              WHERE (h.project_id,h.type,h.object_id,h.revision_id)=(r.project_id,r.type,r.object_id,r.revision_id)
                AND h.pointer_name='current' AND h.commit_seq=r.commit_seq
          )
          AND EXISTS (
              SELECT 1 FROM command_receipt c, json_each(c.receipt_json, '$.object_refs') result
              WHERE (c.commit_seq,c.command_id,c.principal_id)=(r.commit_seq,r.command_id,r.principal_id)
                AND c.command_kind=:producer AND c.status='committed'
                AND json_extract(result.value, '$.project_id')=r.project_id
                AND json_extract(result.value, '$.object_type')=r.type
                AND json_extract(result.value, '$.object_id')=r.object_id
                AND json_extract(result.value, '$.revision_id')=r.revision_id
          )
          AND r.revision_id=(
              SELECT h.revision_id FROM head_history h
              WHERE (h.project_id,h.type,h.object_id)=(r.project_id,r.type,r.object_id)
                AND h.pointer_name='current' AND h.commit_seq<=:watermark
              ORDER BY h.commit_seq DESC LIMIT 1
          )
        ORDER BY work_id, r.commit_seq DESC, r.ordinal DESC, r.object_id
        """,
        {"project": store.project_id, "kind": CANDIDATE, "schema": f"{CANDIDATE}.v1",
         "producer": f"project-combination.{CANDIDATE_ACTION}",
         "watermark": watermark, "after": after, "module": module_id},
    )
    directory_snapshot = _CombinationSnapshot(store, watermark)
    works = {}
    for candidate_id, revision, digest, observed_at, payload, work_id in candidates:
        if work_id in works:
            continue
        try:
            ref = ObjectRef(store.project_id, CANDIDATE, candidate_id, revision)
            item = _participation(
                _CombinationSnapshot(store, observed_at), json.loads(payload),
                {**ref.to_dict(), "digest": digest}, module_id, work_id, directory_snapshot,
            )
        except (KernelError, KeyError, TypeError, ValueError):
            # Missing or inconsistent source records provide no public witness.
            continue
        if item is not None:
            works[work_id] = item
            if len(works) > limit:
                break
    more = len(works) > limit
    return list(works.values())[:limit], more, {
        "source": source,
        "coverage": {
            "state": "unknown",
            "verifiedInputs": "partial" if more else "complete",
            "evidenceSelection": "latest-valid-per-work",
        },
    }


def _participation(snapshot, candidate, candidate_ref, module_id, work_id, directory_snapshot):
    digest = sha256_digest(candidate)
    basis = {key: value for key, value in candidate.items() if key not in ("reason", "basisDigest")}
    if (candidate_ref["object_id"] != "combo-" + digest or candidate_ref["digest"] != digest
            or candidate["basisDigest"] != sha256_digest(basis)):
        return None

    binding_pin = candidate["workBindingRef"]
    binding_ref, binding_row = _exact_pin(snapshot, binding_pin, FORMAL_BINDING, live=True)
    binding = binding_row["payload"]
    work_pin = binding["workRef"]
    work_ref, work_row = _exact_pin(snapshot, work_pin, WORK)
    if binding_ref.object_id != work_id or work_ref.object_id != work_id:
        return None
    work = work_row["payload"]
    owner = work["moduleId"]
    if not owner or owner == module_id:
        return None
    owner_ref, _ = _exact_pin(snapshot, work["moduleRef"], MODULE)
    if owner_ref.object_id != owner:
        return None
    work_at_observation = _head(snapshot, WORK, work_id)
    visible_work = _head(directory_snapshot, WORK, work_id)
    if (visible_work is None or work_at_observation is None
            or work_at_observation[1]["payload"].get("moduleId") != owner):
        return None
    visible_body = visible_work[1]["payload"]
    visible_owner = visible_body.get("moduleId")
    if not visible_owner or visible_owner == module_id:
        return None
    if binding["basisRef"] != candidate["requirementsRef"] or work["basisRef"] != binding["basisRef"]:
        return None
    _exact_pin(snapshot, binding["basisRef"], REQUIREMENT, live=True)

    package_pin = candidate["packages"][module_id]
    _, package_row = _exact_pin(snapshot, package_pin, PACKAGE, live=True)
    package = package_row["payload"]
    module_ref, _ = _exact_pin(snapshot, package["moduleRef"], MODULE, live=True)
    if module_ref.object_id != module_id:
        return None
    checker_pin = candidate["checkerRef"]
    evidence = candidate["evidence"]
    _, checker_row = _exact_pin(snapshot, checker_pin, RECEIPT_TYPE, live=True)
    if evidence["checkerRef"] != checker_pin:
        return None

    task, _ = _exact_pin(snapshot, binding["taskRef"], "task")
    inputs = checker_row["payload"]["inputs"]
    _, attempt_row = _exact_pin(snapshot, inputs["attempt_ref"], "attempt", live=True)
    attempt = attempt_row["payload"]
    attempt_task = ObjectRef.from_dict(attempt["task_ref"])
    if (attempt["status"] != "completed"
            or (attempt_task.project_id, attempt_task.object_type, attempt_task.object_id)
            != (task.project_id, task.object_type, task.object_id)
            or evidence["inputManifestRef"] != attempt.get("integration_inputs_ref")):
        return None
    _, manifest = _exact_pin(snapshot, evidence["inputManifestRef"], INPUT_MANIFEST, live=True)
    if manifest["payload"]["status"] != "ready":
        return None
    _, registration = _exact_pin(snapshot, package["artifactRef"], "artifact", live=True)
    matches = [
        source for source in manifest["payload"]["sources"]
        if source["registration_ref"] == package["artifactRef"]
    ]
    if (len(matches) != 1 or matches[0]["artifact_ref"] != registration["payload"]["artifact"]
            or registration["payload"]["artifact"]["sha256"] != package["artifactDigest"]
            or ObjectRef.from_dict(matches[0]["attempt_ref"])
            != ObjectRef.from_dict(registration["payload"]["source_ref"])):
        return None
    return {
        "id": work_id, "title": visible_body["title"], "ref": _pin(*visible_work[:2]),
        "disposition": visible_body["disposition"], "primaryModuleId": visible_owner,
        "evidence": {
            "kind": "verified-integration-input", "observedAt": str(snapshot.as_of), "mode": attempt["mode"],
            "candidateRef": candidate_ref, "packageRef": package_pin, "workBindingRef": binding_pin,
            "workRef": work_pin, "primaryModuleIdAtObservation": owner,
        },
    }
