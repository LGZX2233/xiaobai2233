"""Check the work corrections that apply to an exact dispatch packet."""

from dataclasses import replace

from ..contracts.dto import ObjectRef
from ..contracts.errors import KernelError, SafeDetail, required_fact_unknown, stale_revision


def require_work_dispatch_basis(store, task_id, packet):
    # The workbench imports the design service for creating formal roots.
    from .project_workbench import FORMAL_BINDING, SOURCE
    from .work_correction import resolved_work_source_requirement

    # Workflow projections use a frozen Store view. Historical work bindings,
    # shared sources and requirement heads must come from that same snapshot.
    as_of = getattr(store, "as_of", None)
    owner = getattr(store, "store", store)
    through = as_of if as_of is not None else 2**63 - 1
    sources = owner.conn.execute("""
        SELECT s.object_id, s.revision_id FROM revision b JOIN revision s
          ON s.project_id=b.project_id AND s.type=:source_type
          AND json_extract(s.payload_json,'$.workId')=b.object_id
        WHERE b.project_id=:project AND b.type=:binding_type
          AND json_extract(b.payload_json,'$.taskRef.object_id')=:task
          AND json_type(s.payload_json,'$.requiresRevision')='true'
          AND b.revision_id=(SELECT h.revision_id FROM head_history h
            WHERE (h.project_id,h.type,h.object_id)=(b.project_id,b.type,b.object_id)
              AND h.pointer_name='current' AND h.commit_seq<=:through
            ORDER BY h.commit_seq DESC,h.head_version DESC LIMIT 1)
          AND s.revision_id=(SELECT h.revision_id FROM head_history h
            WHERE (h.project_id,h.type,h.object_id)=(s.project_id,s.type,s.object_id)
              AND h.pointer_name='current' AND h.commit_seq<=:through
            ORDER BY h.commit_seq DESC,h.head_version DESC LIMIT 1)
        ORDER BY s.object_id
        """, {"project": owner.project_id, "source_type": SOURCE, "binding_type": FORMAL_BINDING,
              "task": task_id, "through": through})
    for source_id, revision_id in sources:
        source = ObjectRef(owner.project_id, SOURCE, source_id, revision_id)
        newer = None
        for raw in packet.get("requirement_refs", ()):
            pinned = ObjectRef.from_dict(raw)
            confirmed = resolved_work_source_requirement(owner, source, (pinned.object_id,), as_of=as_of)
            if confirmed == pinned:
                break
            if confirmed is not None:
                newer = confirmed
        else:
            if newer is not None:
                raise KernelError(replace(stale_revision("dispatch packet predates the confirmed work correction"),
                                          related_refs=(newer,)))
            raise KernelError(replace(required_fact_unknown(
                "shared work correction requires a confirmed requirement revision before dispatch"),
                safe_details=(SafeDetail("correction_source", source_id),), related_refs=(source,)))
