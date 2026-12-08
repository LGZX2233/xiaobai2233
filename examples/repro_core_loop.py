"""Self-contained 10-second verification demo of xiaobai v0.52.0.

Demonstrates two real kernel guarantees in an isolated temporary directory:
1. Snapshot-bound human approval vs. decisive requirement revision
   (``SNAPSHOT_CHANGED`` rejection + automatic ``superseded`` approval status).
2. Zero-config ``xiaobai-mcp`` (``ordinary-light``) handoff write into SQLite
   (``.xiaobai/handoff.sqlite``) and passive SHA-256 file-modification drift detection.

Run from the repository root:
    python -B examples/repro_core_loop.py
"""

from __future__ import annotations

import asyncio
import json
import sys
import tempfile
from contextlib import closing
from pathlib import Path

from mcp import ClientSession
from mcp.client._memory import InMemoryTransport

from project_kernel.application.attempt.service import AttemptService
from project_kernel.application.delivery.service import DeliveryService
from project_kernel.application.design.service import DesignService
from project_kernel.contracts import ALL_CAPABILITIES, sha256_digest
from project_kernel.contracts.dto import CommandContext, ObjectRef, ProviderCapabilities, ResolvedScope
from project_kernel.data.store.store import Store
from project_kernel.data.store.uow import UnitOfWork
from project_kernel.evidence import ArtifactStorage
from project_kernel.evidence.archive import BundleExporter
from project_kernel.evidence.delivery_provider import BundleDeliveryProvider
from project_kernel.interfaces.headless.host import open_session
from project_kernel.interfaces.headless.mcp import create_server
from project_kernel.interfaces.headless.mcp_quickstart import build_quickstart_config


def _ctx(store: Store, key: str, payload: object | None = None, *, principal: str = "human-1") -> CommandContext:
    scope = ResolvedScope(
        project_id=store.project_id,
        store_id=store.store_id,
        principal_id=principal,
        capabilities=frozenset(ALL_CAPABILITIES),
        mode="test",
    )
    return CommandContext(scope=scope, command_id="repro", idempotency_key=key, input_hash=sha256_digest(payload or {"key": key}))


def _seed(store: Store, kind: str, object_id: str, payload: dict[str, object]) -> ObjectRef:
    created: list[ObjectRef] = []

    def cb(h) -> None:
        head = store.get_head(kind, object_id, "current")
        ref = h.records.append_revision(kind, object_id, payload, f"{kind}.v1")
        h.records.publish_head(ref, "current", expected_head_version=str(head["head_version"]) if head else None)
        created.append(ref)

    res = UnitOfWork(store, _ctx(store, f"seed-{kind}-{object_id}", payload, principal="seeder"), "system.ingest").execute(cb)
    assert res.status == "committed", res.error
    return created[0]


class _LocalExecutor:
    """Minimal standalone executor provider used only inside the demo."""

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            provider_id="local-demo",
            supported_actions=("run",),
            supported_sandbox_level="directory_only",
            can_cancel=False,
            can_query_effect=False,
            idempotent_apply=False,
            external_fencing=False,
            durable_result=True,
            model_usage_available=False,
        )

    def run(self, strategy_id: str, execution_root: object) -> dict[str, object]:
        del execution_root
        return {
            "status": "completed",
            "exit_code": 0,
            "stdout": b"ok",
            "stderr": b"",
            "execution_handle_id": f"demo-{strategy_id}",
        }


def _run_ledger_approval_demo(root: Path) -> dict[str, object]:
    root.mkdir(parents=True, exist_ok=True)
    store = Store.open_project(root / "ledger.sqlite", "repro-proj", "repro-store")
    try:
        design = DesignService(store)
        storage = ArtifactStorage(root / "artifacts")
        attempt_svc = AttemptService(store, executor=_LocalExecutor(), artifact_storage=storage)
        delivery = DeliveryService(
            store,
            provider=BundleDeliveryProvider(BundleExporter(root / "exports", storage)),
            artifact_storage=storage,
        )

        # 1. Task, requirement rev-1, design, rules, and dispatch packet
        task = design.create_task(_ctx(store, "task-1"), {"title": "API v1", "goal": "ship", "requirement_refs": [], "mode": "test"}).object_refs[0]
        exec_root = _seed(store, "execution_root", "root-main", {"path": str(root.resolve()), "task_ref": task.to_dict()})
        strat_root = _seed(store, "execution_root", "root-s1", {"path": str((root / "s1").resolve()), "task_ref": task.to_dict(), "strategy_id": "s1", "parent_ref": exec_root.to_dict()})
        (root / "s1").mkdir(exist_ok=True)
        budget = _seed(store, "budget", "b1", {"max_attempts": 5})
        network = _seed(store, "network_policy", "net1", {"network": "fixture-only"})
        recipe = _seed(store, "recipe", "rec-1", {"kind": "automated_test"})
        env_ref = _seed(store, "environment", "env-1", {"status": "ready", "task_ref": task.to_dict(), "mode": "test", "facts": []})

        req_draft = design.requirement_save(
            _ctx(store, "req-save"),
            {"object_id": "req-1", "title": "v1 contract", "source_text": "return JSON", "assumptions": [], "negative_requirements": [], "source_refs": []},
        ).object_refs[0]
        item = {"item_id": "i1", "requirement_ref": req_draft.to_dict(), "recipe_ref": recipe.to_dict(), "required": True, "evidence_type": "automated_test", "criterion": "valid JSON"}
        req, acc = design.requirement_confirm(_ctx(store, "req-confirm"), {"draft_ref": req_draft.to_dict(), "acceptance_items": [item], "confirmed_assumptions": []}).object_refs

        options = [{"strategy_id": "s1", "title": "s1", "hypothesis": "direct", "risks": [], "acceptance_refs": [acc.to_dict()], "environment_requirements": [], "budget_ref": budget.to_dict()}]
        des = design.design_save(_ctx(store, "des-save"), {"object_id": "d1", "requirement_refs": [req.to_dict()], "options": options, "rationale": "baseline", "interface_refs": []}).object_refs[0]
        decision = _seed(store, "design_decision", "dec-1", {"design_ref": des.to_dict(), "reason": "pick s1"})
        design.design_confirm(_ctx(store, "des-confirm"), {"draft_ref": des.to_dict(), "decision_ref": decision.to_dict()})

        rules = design.rules_save(_ctx(store, "ru-save"), {"ruleset_id": "ru-1", "data_rules": [], "reason": "demo"}).object_refs[0]
        preview = design.rules_preview(_ctx(store, "ru-prev"), {"draft_ref": rules.to_dict(), "source_as_of": str(store.next_commit_seq() - 1)}).object_refs[0]
        design.rules_publish(_ctx(store, "ru-pub"), {"draft_ref": rules.to_dict(), "impact_preview_ref": preview.to_dict()})

        scope_cfg = {"execution_root_ref": exec_root.to_dict(), "read_paths": [str(root)], "write_paths": [str(root)], "network_policy_ref": network.to_dict(), "required_sandbox_level": "directory_only"}
        pkt_body = {"task_ref": task.to_dict(), "design_ref": des.to_dict(), "strategies": options, "scope": scope_cfg, "requirement_refs": [req.to_dict()], "acceptance_refs": [acc.to_dict()], "rule_refs": [rules.to_dict()], "environment_ref": env_ref.to_dict(), "dependency_refs": [], "budget_ref": budget.to_dict(), "base_content_digest": "a" * 64, "mode": "test"}
        pkt = design.dispatch_draft(_ctx(store, "pkt-draft"), pkt_body).object_refs[0]
        design.dispatch_confirm(_ctx(store, "pkt-confirm"), {"draft_ref": pkt.to_dict(), "expected_baseline_digest": sha256_digest(pkt_body)})

        # 2. Attempt, verify, select, and freeze immutable snapshot
        started = attempt_svc.attempt_start(_ctx(store, "att-1"), {"packet_ref": pkt.to_dict(), "strategy_id": "s1", "execution_root_ref": strat_root.to_dict()})
        assert started.status == "accepted", started.error
        att_ref = ObjectRef(store.project_id, "attempt", started.operation_id, store.get_head("attempt", started.operation_id, "current")["revision_id"])
        staged = storage.stage(b"artifact-v1", "text/plain")
        artifact = storage.publish(staged, "text/plain")
        cand_digest = "b" * 64
        cand_ref = _seed(store, "candidate_manifest", "cand-1", {"candidate_digest": cand_digest, "artifacts": [artifact.to_dict()]})

        from project_kernel.contracts.dto import CheckResult

        ver_ref = delivery.verification_run(
            _ctx(store, "ver-1"),
            att_ref,
            cand_ref,
            [],
            [CheckResult(check_id="i1", recipe_ref=recipe, candidate_digest=cand_digest, result="pass", evidence_mode="test")],
            acceptance_refs=[acc],
            evidence_mode="test",
        ).object_refs[0]
        delivery.select_attempt(_ctx(store, "sel-1"), att_ref, [att_ref.to_dict()], "delivery", "checks passed")

        scope_ref = _seed(store, "scope", "sc-1", scope_cfg)
        input_ref = _seed(store, "input_manifest", "in-1", {"base_content_digest": "a" * 64})
        ctx_ref = _seed(store, "context_manifest", "cm-1", {"refs": [req.to_dict()]})
        target_ref = _seed(store, "delivery_target", "dt-1", {"method": "bundle", "sink_id": "exports"})
        snap_body = {
            "schema_version": "1.0.0",
            "canonicalization": "rfc8785",
            "evidence_mode": "test",
            "project_id": store.project_id,
            "task_ref": task.to_dict(),
            "selected_attempt_ref": att_ref.to_dict(),
            "packet_ref": pkt.to_dict(),
            "requirement_refs": [req.to_dict()],
            "design_refs": [des.to_dict()],
            "acceptance_refs": [acc.to_dict()],
            "rule_refs": [rules.to_dict()],
            "scope_ref": scope_ref.to_dict(),
            "input_manifest_ref": input_ref.to_dict(),
            "context_manifest_ref": ctx_ref.to_dict(),
            "environment_ref": env_ref.to_dict(),
            "verification_refs": [ver_ref.to_dict()],
            "candidate_digest": cand_digest,
            "delivery": {"method": "bundle", "target_ref": target_ref.to_dict()},
            "artifacts": [artifact.to_dict()],
        }
        snap_digest = sha256_digest(snap_body)
        assert delivery.freeze_snapshot(_ctx(store, "frz-1"), "snap-1", snap_body).status == "committed"
        assert delivery.request_approval(_ctx(store, "ap-req"), "appr-1", "snap-1", snap_digest).status == "committed"

        # 3. Decisive requirement change invalidates stale evidence: deciding against the
        #    old snapshot digest rejects with SNAPSHOT_CHANGED and supersedes approval appr-1.
        def _revise_requirement(h) -> None:
            head = store.get_head("requirement", "req-1", "current")
            cur = store.get_revision(ObjectRef(store.project_id, "requirement", "req-1", head["revision_id"]))["payload"]
            nxt = h.records.append_revision("requirement", "req-1", {**cur, "source_text": "return structured JSON v2"}, "requirement.v1")
            h.records.publish_head(nxt, "current", expected_head_version=str(head["head_version"]))

        UnitOfWork(store, _ctx(store, "req-v2", principal="maintainer"), "design.save").execute(_revise_requirement)
        stale = delivery.decide_approval(_ctx(store, "ap-stale"), "appr-1", "approved", snap_digest, is_human=True, reason="approve stale snapshot")
        assert stale.status == "rejected" and stale.error and stale.error.code == "SNAPSHOT_CHANGED", stale
        return {
            "stale_rejection_code": stale.error.code,
            "approval_status_after_revoke": delivery._head_status("approval", "appr-1"),
        }
    finally:
        store.close()


async def _run_mcp_handoff_demo(ws: Path) -> dict[str, object]:
    ws.mkdir(parents=True, exist_ok=True)
    notes = ws / "notes.md"
    notes.write_text("# v1\ninitial constraint\n", encoding="utf-8")
    cfg = build_quickstart_config(workspace=ws, handoff_scope="work:repro")
    allow_commands = cfg.pop("allow_commands")
    role = cfg.pop("role")
    ws_root = Path(cfg.pop("workspace_root"))
    scope = cfg.pop("handoff_scope")

    with closing(open_session(cfg)) as machine:
        server = create_server(
            machine.client,
            granted_capabilities=cfg["capabilities"],
            allow_commands=allow_commands,
            role=role,
            registered_ordinary=True,
            workspace_root=ws_root,
            handoff_scope=scope,
        )
        async with InMemoryTransport(server) as (r, w), ClientSession(r, w) as session:
            await session.initialize()
            tools = sorted(t.name for t in (await session.list_tools()).tools)
            write_res = await session.call_tool(
                "handoff_write",
                {
                    "title": "Repro Handoff",
                    "claim": "Frozen v1 spec saved; verify snapshot digest checks.",
                    "files": ["notes.md"],
                    "open": ["Verify v2 edge cases"],
                },
            )
            assert not write_res.is_error, write_res
            sqlite_exists = (ws / ".xiaobai" / "handoff.sqlite").is_file()
            notes.write_text("# v2\nupdated requirement\n", encoding="utf-8")
            read_res = await session.call_tool("handoff_read", {})
            assert not read_res.is_error, read_res
            hit = read_res.structured_content["data"]["hits"][0]
            return {
                "mcp_tools": tools,
                "handoff_sqlite_written": sqlite_exists,
                "detected_drift": hit.get("drifted", []),
            }


def run_demo() -> dict[str, object]:
    with tempfile.TemporaryDirectory(prefix="xiaobai-repro-") as tmp:
        root = Path(tmp)
        ledger = _run_ledger_approval_demo(root / "ledger")
        mcp = asyncio.run(_run_mcp_handoff_demo(root / "workspace"))
        return {"ok": True, "ledger": ledger, "mcp": mcp}


if __name__ == "__main__":
    result = run_demo()
    print(json.dumps(result, ensure_ascii=False, indent=2))
    assert result["ok"] is True
    assert result["ledger"]["stale_rejection_code"] == "SNAPSHOT_CHANGED"
    assert result["ledger"]["approval_status_after_revoke"] == "superseded"
    assert result["mcp"]["handoff_sqlite_written"] is True
    assert "notes.md:modified" in result["mcp"]["detected_drift"]
