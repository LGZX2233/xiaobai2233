"""Rebuild diagnostics honor personal-record visibility at the query watermark."""

import json

import pytest

from project_kernel.application.semantic_records import SemanticRecordService
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.dto import CommandContext, ResolvedScope
from project_kernel.data.queries.service import QueryService

from p01_store.helpers import make_store


@pytest.mark.parametrize("action", ["withdrawn", "deleted"])
def test_rebuild_suppresses_closed_heads_without_false_corruption(tmp_path, action):
    store = make_store(tmp_path, project_id="proj-a")
    records = SemanticRecordService(store)

    def command(key, body):
        return CommandContext(
            scope=ResolvedScope(
                project_id="proj-a",
                store_id="store-a",
                principal_id="user-1",
                capabilities=frozenset({"project.read", "design.write", "project.admin"}),
                mode="test",
            ),
            command_id="cmd-" + key,
            idempotency_key=key,
            input_hash=sha256_digest({"key": key, "body": body}),
        )

    body = {
        "record_type": "user_knowledge",
        "scope": "project",
        "title": "Synthetic personal preference",
        "summary": "Private synthetic description",
        "sections": {"preference": "concise"},
    }
    try:
        created = records.put(command("personal", body), "rebuild-personal", body)
        record_ref = created.object_refs[0]
        before = int(created.commit_seq)
        q = QueryService(store)
        assert q.rebuild_read_model()["data"]["consistent"] is True
        records.set_personal_lifecycle(
            command("close", {"action": action}),
            record_ref.object_id,
            action=action,
            reason_code="user_request",
        )
        commit_count = store.conn.execute("SELECT COUNT(*) FROM commit_log").fetchone()[0]
        for watermark in (None, before):
            result = q.rebuild_read_model(as_of_seq=watermark)
            assert result["data"]["consistent"] is True
            assert result["data"]["mismatches"] == []

        # A deliberately corrupt pointer is diagnosed only while this ID is
        # visible. Other tests retain corruption detection for domain facts.
        store.conn.execute(
            "INSERT INTO entity_head (project_id, type, object_id, pointer_name, revision_id,"
            " head_version, updated_seq) VALUES (?,?,?,?,?,?,?)",
            ("proj-a", "semantic_record", record_ref.object_id, "stale-pointer",
             record_ref.revision_id, 1, before),
        )
        current = q.rebuild_read_model()
        assert current["data"]["consistent"] is True
        assert record_ref.object_id not in json.dumps(current)
        historical = q.rebuild_read_model(as_of_seq=before)
        assert historical["data"]["consistent"] is (action == "deleted")
        if action == "deleted":
            assert record_ref.object_id not in json.dumps(historical)
        else:
            assert any(
                item["object_id"] == record_ref.object_id
                and item["reason"] == "head_history_mismatch"
                for item in historical["data"]["mismatches"]
            )
        assert store.conn.execute("SELECT COUNT(*) FROM commit_log").fetchone()[0] == commit_count
    finally:
        store.close()
