"""Read one hop of the registered module graph from its published owners."""

from ...application.project_workbench import MODULE, PRESENTATION
from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, reference_not_found


def _head(store, kind, module_id, seq):
    revision = store.head_as_of(kind, module_id, "current", seq)
    if revision is None:
        return None, {}
    ref = ObjectRef(store.project_id, kind, module_id, revision)
    row = store.get_revision(ref, as_of_seq=seq)
    if row is None:
        return None, {}
    return {**ref.to_dict(), "digest": row["digest"]}, row["payload"]


def _module(store, module_id, seq):
    semantic, definition = _head(store, MODULE, module_id, seq)
    presentation, display = _head(store, PRESENTATION, module_id, seq)
    archived = display.get("archived", False) if presentation else None
    state = "archived" if archived else "active"
    if not (presentation and semantic):
        state = "unknown"
    return {"id": module_id, "title": display.get("name"), "ref": semantic,
            "presentationRef": presentation, "archived": archived, "state": state}, definition, display


def _incoming(store, module_id, direction, after, limit, seq):
    # Both facts identify a business module. A missing owner cannot prove absence
    # of an incoming edge. Page only confirmed matches and report that gap separately.
    if direction == "children":
        owner = PRESENTATION
        predicate = """CASE WHEN json_type(r.payload_json, '$.parentId') IN ('text','null')
                        THEN json_extract(r.payload_json, '$.parentId') IS :source END"""
    else:
        owner = MODULE
        predicate = """CASE WHEN json_type(r.payload_json, '$.dependencies')='array'
                         AND NOT EXISTS (SELECT 1 FROM json_each(r.payload_json, '$.dependencies') d
                                         WHERE d.type <> 'text')
                        THEN EXISTS (SELECT 1 FROM json_each(r.payload_json, '$.dependencies') d
                                     WHERE d.value=:source) END"""
    rows = store.conn.execute(
        f"""
        WITH ids AS (
            SELECT DISTINCT object_id FROM head_history
            WHERE project_id=:project AND type IN (:module,:presentation)
              AND pointer_name='current' AND commit_seq<=:seq
        ), classified AS (
            SELECT ids.object_id, {predicate} AS matched FROM ids
            LEFT JOIN revision r ON r.project_id=:project AND r.type=:owner AND r.object_id=ids.object_id
             AND r.revision_id=(
                 SELECT h.revision_id FROM head_history h
                 WHERE h.project_id=:project AND h.type=:owner AND h.object_id=ids.object_id
                   AND h.pointer_name='current' AND h.commit_seq<=:seq
                 ORDER BY h.commit_seq DESC LIMIT 1)
        ), page AS (
            SELECT object_id FROM classified WHERE matched=1 AND object_id>:after
            ORDER BY object_id LIMIT :size
        )
        SELECT object_id FROM page
        UNION ALL SELECT NULL WHERE EXISTS (SELECT 1 FROM classified WHERE matched IS NULL)
        ORDER BY object_id
        """,
        {"project": store.project_id, "module": MODULE, "presentation": PRESENTATION, "owner": owner,
         "seq": seq, "source": module_id, "after": after, "size": limit + 1},
    ).fetchall()
    return [row[0] for row in rows if row[0] is not None], any(row[0] is None for row in rows)


def read_relation_page(store, module_id, direction, after, limit, seq):
    source, definition, display = _module(store, module_id, seq)
    if source["ref"] is None and source["presentationRef"] is None:
        raise KernelError(reference_not_found("module was not published at this watermark"))
    if direction == "parent":
        parent = display.get("parentId")
        unknown = "parentId" not in display or (parent is not None and not isinstance(parent, str))
        ids = [parent] if isinstance(parent, str) and parent > after else []
    elif direction == "dependencies":
        dependencies = definition.get("dependencies")
        unknown = not isinstance(dependencies, list)
        ids = []
        if not unknown:
            unknown = any(not isinstance(value, str) for value in dependencies)
            ids = sorted({value for value in dependencies if isinstance(value, str) and value > after})
    else:
        ids, unknown = _incoming(store, module_id, direction, after, limit, seq)
    more = len(ids) > limit
    items = [_module(store, key, seq)[0] for key in ids[:limit]]
    state = "unknown" if unknown else ("partial" if more else "complete")
    return items, more, {"source": source, "direction": direction, "coverage": {"state": state}}
