"""Headless H0/H1 read surface stays on the authoritative project ledger."""
from __future__ import annotations

import json

import pytest

from project_kernel.bootstrap import QUERY_NAMES, InvocationContextRegistry, build_server
from project_kernel.contracts import ALL_COMMAND_NAMES, Mode
from project_kernel.contracts.dto import ObjectRef
from project_kernel.interfaces.rpc.framing import decode_frame, encode_frame

from p01_store.helpers import make_store
from p02_design.helpers import seed
from repository_paths import CONTRACTS

PROJ = "proj-a"


def _query(server, context_id, name, payload, *, as_of_seq=None):
    params = {"protocol_version": "1.0.0", "invocation_context_id": context_id,
              "selector": {"project_id": PROJ}, "query": name, "payload": payload}
    if as_of_seq is not None:
        params["as_of_seq"] = str(as_of_seq)
    request = {"jsonrpc": "2.0", "id": "q-1", "method": "kernel.query",
               "params": params}
    return decode_frame(server.handle_line(encode_frame(request)))


@pytest.fixture
def headless_server(tmp_path):
    store = make_store(tmp_path, project_id=PROJ)
    contexts = InvocationContextRegistry()
    handle = contexts.mint("reader", frozenset({"project.read"}), project_id=PROJ)
    server = build_server(store, principal="reader", contexts=contexts, mode=Mode.TEST)
    try:
        yield store, server, handle
    finally:
        store.close()


def test_state_events_and_trace_queries_are_available_to_headless_reader(headless_server):
    store, server, handle = headless_server
    task_ref = seed(store, "task", "task-a", {"title": "headless"})

    state = _query(server, handle, "project.overview", {})
    events = _query(server, handle, "events.read",
                    {"after": {"commit_seq": "0", "event_index": 0}, "limit": 20})
    trace = _query(server, handle, "project.trace",
                   {"root_ref": task_ref.to_dict(), "direction": "both", "max_depth": 3})

    assert state["result"]["data"]["object_counts"]["task"] == 1
    assert events["result"]["data"]
    assert trace["result"]["data"]["nodes"] == []
    assert state["result"]["as_of_seq"] == events["result"]["as_of_seq"]
    assert "context.resolve" in QUERY_NAMES


def test_context_resolve_returns_replayable_manifest_without_writing(headless_server):
    store, server, handle = headless_server
    task_ref = seed(store, "task", "task-a", {"title": "headless", "goal": "inspect"})
    before = store.next_commit_seq()
    result = _query(server, handle, "context.resolve", {
        "task_ref": task_ref.to_dict(),
        "purpose": "planning",
        "token_budget": 100,
        "model_context_limit": 128,
        "output_reserve": 16,
        "mandatory_refs": [],
        "query": "",
        "allowed_shared_scopes": [],
    }, as_of_seq=before - 1)

    manifest = result["result"]["data"]
    assert manifest["project_id"] == PROJ
    assert manifest["selections"][0]["source_ref"] == task_ref.to_dict()
    assert manifest["token_estimation"] == "estimated"
    assert len(manifest["digest"]) == 64
    assert result["result"]["as_of_seq"] == str(before - 1)
    assert store.next_commit_seq() == before


def test_context_resolve_rejects_cross_project_reference(headless_server):
    _, server, handle = headless_server
    foreign = ObjectRef("proj-b", "task", "task-b", "rev-1")
    result = _query(server, handle, "context.resolve", {
        "task_ref": foreign.to_dict(),
        "purpose": "planning",
        "token_budget": 100,
        "model_context_limit": 128,
        "output_reserve": 16,
        "mandatory_refs": [],
        "query": "",
        "allowed_shared_scopes": [],
    })
    assert result["error"]["data"]["code"] == "SCOPE_MISMATCH"


def test_versioned_headless_matrix_matches_the_wired_read_surface():
    matrix_path = CONTRACTS.parent / "headless" / "capability-matrix.v1.json"
    matrix = json.loads(matrix_path.read_text(encoding="utf-8"))
    assert matrix["matrix_version"] == "1.0.0"
    available_queries = set(QUERY_NAMES)
    read_queries = set(matrix["capabilities"]["project.read"]["queries"])
    assert read_queries <= available_queries
    assert set(matrix["skills"]["context.read"]["queries"]) <= available_queries
    assert set(matrix["skills"]["trace.read"]["queries"]) <= available_queries
    planned_commands = matrix["skills"]["design.dispatch"]
    assert planned_commands["status"] == "planned"
    assert {"design.save", "dispatch.confirm"} <= set(ALL_COMMAND_NAMES)
