"""Current draft selection for hosts that require one reviewable packet per task."""

from ...contracts.errors import KernelError, stale_revision


def require_latest_dispatch_draft(store, draft_ref, task_id: str) -> None:
    rows = store.conn.execute(
        """SELECT h.object_id, h.revision_id, h.updated_seq
           FROM entity_head h JOIN revision r
             USING (project_id, type, object_id, revision_id)
           WHERE h.project_id=? AND h.type='execution_packet' AND h.pointer_name='draft'
             AND json_extract(r.payload_json, '$.task_ref.object_id')=?
           ORDER BY h.updated_seq DESC, h.object_id LIMIT 2""",
        (store.project_id, task_id),
    ).fetchall()
    if not rows or (rows[0][0], rows[0][1]) != (draft_ref.object_id, draft_ref.revision_id):
        raise KernelError(stale_revision("execution packet is no longer the latest draft for its task"))
    if len(rows) > 1 and rows[0][2] == rows[1][2]:
        raise KernelError(stale_revision("several execution packet drafts share the latest task commit"))
