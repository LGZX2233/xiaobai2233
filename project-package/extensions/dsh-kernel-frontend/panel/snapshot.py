"""Bounded browser projection of persisted Kernel heads for one configured project."""

from __future__ import annotations

import json
import sqlite3
import sys
from pathlib import Path

from project_kernel.application.delivery.common import _expired_at
from project_kernel.contracts.errors import KernelError
from project_kernel.data.queries.service import QueryService
from project_kernel.data.store.store import Store

ROW_LIMIT = 5
DETAIL_LIMIT = 4
SECTIONS = (
    ("task", "任务"),
    ("requirement", "需求"),
    ("design", "设计"),
    ("execution_packet", "执行方案"),
    ("execution_flow_branch_task_form", "分支任务表"),
    ("execution_flow_dispatch_branch", "执行分支"),
    ("attempt", "执行记录"),
    ("approval", "交付审批"),
)


def text(value):
    if not isinstance(value, str):
        return None
    return value[:240] + ("…" if len(value) > 240 else "")


def items(values):
    return [item for value in values[:DETAIL_LIMIT] if (item := text(value))]


def ref_ids(values):
    return items([ref.get("object_id") for ref in values[:DETAIL_LIMIT]])


def fields(kind, body):
    if kind == "task":
        return {
            "目标": text(body.get("goal")),
            "关联需求": ref_ids(body.get("requirement_refs", [])),
        }
    if kind == "requirement":
        acceptance = body.get("acceptance_items", [])
        return {
            "原始需求": text(body.get("source_text")),
            "范围约束": items(body.get("negative_requirements", [])),
            "假设": items(body.get("assumptions", [])),
            "验收项": items([item.get("criterion") for item in acceptance[:DETAIL_LIMIT]]),
            "验收项总数": len(acceptance) if "acceptance_items" in body else None,
        }
    if kind == "design":
        return {
            "设计依据": text(body.get("rationale")),
            "方案": items([option.get("title") for option in body.get("options", [])[:DETAIL_LIMIT]]),
            "所选方案": text(body.get("selected_strategy_id")),
            "关联需求": ref_ids(body.get("requirement_refs", [])),
            "接口": ref_ids(body.get("interface_refs", [])),
        }
    if kind == "execution_packet":
        scope = body.get("scope") or {}
        return {
            "读范围": items(scope.get("read_paths", [])),
            "写范围": items(scope.get("write_paths", [])),
        }
    if kind == "execution_flow_dispatch_branch":
        return {
            "发送状态": text(body.get("send_status")),
            "取消状态": text(body.get("cancel_status")),
        }
    if kind == "approval":
        return {"过期时间": text(body.get("expires_at"))}
    return {}


def section(store, kind, title):
    eligible = """
        FROM entity_head AS head
        WHERE head.project_id = ? AND head.type = ?
          AND head.pointer_name IN ('current', 'draft')
          AND NOT (head.pointer_name = 'draft' AND EXISTS (
            SELECT 1 FROM entity_head AS current
            WHERE current.project_id = head.project_id AND current.type = head.type
              AND current.object_id = head.object_id AND current.pointer_name = 'current'
              AND current.revision_id = head.revision_id
          ))
    """
    args = (store.project_id, kind)
    total = store.conn.execute("SELECT COUNT(*) " + eligible, args).fetchone()[0]
    rows = store.conn.execute(
        """
        SELECT heads.object_id, heads.pointer_name, heads.revision_id, revision.payload_json
        FROM (
          SELECT head.project_id, head.type, head.object_id, head.pointer_name, head.revision_id,
                 head.updated_seq
        """ + eligible + """
          ORDER BY head.updated_seq DESC, head.object_id, head.pointer_name
          LIMIT ?
        ) AS heads
        JOIN revision USING (project_id, type, object_id, revision_id)
        ORDER BY heads.updated_seq DESC, heads.object_id, heads.pointer_name
        """,
        (*args, ROW_LIMIT),
    )
    result = []
    for object_id, pointer, revision_id, payload in rows:
        body = json.loads(payload)
        details = {key: value for key, value in fields(kind, body).items() if value or value == 0}
        status = text(body.get("phase") or body.get("status"))
        if kind == "approval" and status == "pending" and _expired_at(body.get("expires_at")):
            status = "expired"
        result.append({
            "objectId": object_id,
            "revisionId": revision_id,
            "pointer": pointer,
            "title": text(body.get("title")) or text(body.get("branch_id")) or object_id,
            "status": status,
            "details": details,
        })
    return {"type": kind, "title": title, "total": total, "rows": result}


def snapshot(config):
    capabilities = config.get("capabilities")
    if not isinstance(capabilities, list) or "project.read" not in capabilities:
        return {"code": "project_read_unavailable"}
    path = Path(config["store_path"])
    if not path.is_absolute():
        return {"code": "snapshot_unavailable"}
    if not path.is_file():
        return {"code": "store_unavailable"}

    store = Store.open_project(path, config["project_id"], config["store_id"], read_only=True)
    try:
        queries = QueryService(store)
        with queries._read_tx():
            seq = store.conn.execute("SELECT COALESCE(MAX(commit_seq), 0) FROM commit_log").fetchone()[0]
            sections = [section(store, kind, title) for kind, title in SECTIONS]
        return {
            "state": "available",
            "projectId": store.project_id,
            "asOfSeq": str(seq),
            "sections": sections,
        }
    finally:
        store.close()


def main():
    try:
        config = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8-sig"))
        value = snapshot(config) if isinstance(config, dict) else {"code": "snapshot_unavailable"}
    except (OSError, ValueError, KeyError, TypeError, KernelError, sqlite3.Error):
        value = {"code": "snapshot_unavailable"}
    print(json.dumps(value, ensure_ascii=True, separators=(",", ":")))


if __name__ == "__main__":
    main()
