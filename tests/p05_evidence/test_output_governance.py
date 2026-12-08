from __future__ import annotations

import hashlib
from dataclasses import replace
from pathlib import Path

import pytest

from project_kernel.application.output_governance import OutputGovernanceService
from project_kernel.domain.output_governance import (
    OutputBudget, OutputDeclaration, OutputPolicy, ReferenceIndex,
)


def _policy(*declarations, max_files=10, max_total_bytes=1024):
    return OutputPolicy(tuple(declarations), OutputBudget(max_files, max_total_bytes))


def _ref(kind, object_id, revision_id="r1"):
    return {"project_id": "proj-a", "object_type": kind,
            "object_id": object_id, "revision_id": revision_id}


def test_collect_hashes_declared_output_and_quarantines_unowned_and_over_budget(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "report.txt").write_bytes(b"report")
    (root / "extra.bin").write_bytes(b"extra")
    (root / "large.json").write_bytes(b"12345")
    service = OutputGovernanceService()

    manifest = service.collect(
        root, attempt_ref=_ref("attempt", "attempt-1"),
        source_refs=(_ref("execution_packet", "packet-1"),),
        policy=_policy(OutputDeclaration("report", "report.txt", retention_days=30),
                       OutputDeclaration("data", "large.json", max_bytes=4),
                       max_files=2, max_total_bytes=20))

    by_path = {entry.relative_path: entry for entry in manifest.entries}
    report = by_path["report.txt"]
    assert report.status == "ready"
    assert report.kind == "report"
    assert report.sha256 == hashlib.sha256(b"report").hexdigest()
    assert report.attempt_ref == _ref("attempt", "attempt-1")
    assert report.source_refs == (_ref("execution_packet", "packet-1"),)
    assert (root / report.storage_path).read_bytes() == b"report"

    assert by_path["extra.bin"].status == "quarantined"
    assert by_path["extra.bin"].reason == "unowned_output"
    assert by_path["large.json"].status == "quarantined"
    assert by_path["large.json"].reason == "output_size_exceeded"
    assert not (root / "extra.bin").exists()
    assert (root / by_path["extra.bin"].storage_path).read_bytes() == b"extra"
    assert manifest.digest() == manifest.digest()


def test_collect_enforces_count_budget_and_preserves_existing_quarantine(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "a.txt").write_bytes(b"aa")
    (root / "b.txt").write_bytes(b"bb")
    (root / "c.txt").write_bytes(b"cc")
    service = OutputGovernanceService()
    policy = _policy(*(OutputDeclaration("log", f"{name}.txt") for name in "abc"),
                     max_files=1, max_total_bytes=20)

    first = service.collect(root, attempt_ref=_ref("attempt", "attempt-1"), policy=policy)
    by_path = {entry.relative_path: entry for entry in first.entries}
    assert [entry.status for entry in first.entries] == ["ready", "quarantined", "quarantined"]
    assert by_path["b.txt"].reason == "output_count_exceeded"
    assert by_path["c.txt"].reason == "output_count_exceeded"
    assert len([path for path in (root / ".kernel-quarantine").rglob("*")
                if path.is_file()]) == 2

    second = service.collect(root, attempt_ref=_ref("attempt", "attempt-1"), policy=policy)
    assert [entry.relative_path for entry in second.entries] == ["a.txt"]
    assert second.entries[0].status == "ready"


def test_collect_enforces_total_byte_budget(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "a.txt").write_bytes(b"aa")
    (root / "b.txt").write_bytes(b"bb")
    policy = _policy(OutputDeclaration("log", "a.txt"),
                     OutputDeclaration("log", "b.txt"), max_files=4, max_total_bytes=3)

    manifest = OutputGovernanceService().collect(
        root, attempt_ref=_ref("attempt", "attempt-1"), policy=policy)

    assert [entry.status for entry in manifest.entries] == ["ready", "quarantined"]
    assert manifest.entries[1].reason == "output_budget_exceeded"


@pytest.mark.parametrize("path", ["../escape", "/absolute", "C:/escape", "a/C:/stream", "a\\b", "a//b", "./a"])
def test_output_declaration_rejects_non_relative_or_noncanonical_paths(path):
    with pytest.raises(ValueError):
        OutputDeclaration("log", path)


def test_task_manifest_classifies_outputs_and_protects_references_and_retention(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "final.txt").write_bytes(b"final")
    (root / "temp.txt").write_bytes(b"temp")
    service = OutputGovernanceService()
    manifest = service.collect(
        root, attempt_ref=_ref("attempt", "attempt-1"),
        policy=_policy(OutputDeclaration("final", "final.txt"),
                       OutputDeclaration("log", "temp.txt", retention_days=30)))
    final = next(entry for entry in manifest.entries if entry.relative_path == "final.txt")
    temp = next(entry for entry in manifest.entries if entry.relative_path == "temp.txt")

    refs = ReferenceIndex.scan([{"output_entry_id": final.entry_id,
                                 "sha256": temp.sha256}])
    closed = service.close_task(_ref("task", "task-1"), [manifest], closed_at="2026-10-16T00:00:00Z",
                                references=refs)
    rows = {row.output.entry_id: row for row in closed.entries}
    assert rows[final.entry_id].disposition == "adopted"
    assert rows[final.entry_id].protected
    assert rows[temp.entry_id].disposition == "temporary"
    assert rows[temp.entry_id].protected
    assert "referenced" in rows[temp.entry_id].reasons
    plan = service.plan_cleanup(closed, attempt_roots={"attempt-1": root},
                                now="2026-10-16T00:00:00Z")
    assert plan.candidates == ()


def test_cleanup_is_dry_run_by_default_and_authorized_move_is_recoverable(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "orphan.txt").write_bytes(b"orphan")
    service = OutputGovernanceService()
    manifest = service.collect(root, attempt_ref=_ref("attempt", "attempt-1"),
                               policy=_policy())
    closed = service.close_task(_ref("task", "task-1"), [manifest],
                                closed_at="2026-10-16T00:00:00Z")
    plan = service.plan_cleanup(closed, attempt_roots={"attempt-1": root},
                                now="2026-10-16T00:00:00Z")
    candidate = plan.candidates[0]
    assert (root / candidate.source_path).is_file()
    assert not (root / candidate.quarantine_path).exists()
    with pytest.raises(PermissionError):
        service.apply_cleanup(plan, task_manifest=closed, attempt_roots={"attempt-1": root})

    moved = service.apply_cleanup(plan, task_manifest=closed,
                                  attempt_roots={"attempt-1": root}, authorize=True)
    assert moved == plan.candidates
    assert not (root / candidate.source_path).exists()
    assert (root / candidate.quarantine_path).read_bytes() == b"orphan"


def test_cleanup_refuses_changed_manifest_or_changed_source(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "orphan.txt").write_bytes(b"orphan")
    service = OutputGovernanceService()
    manifest = service.collect(root, attempt_ref=_ref("attempt", "attempt-1"),
                               policy=_policy())
    closed = service.close_task(_ref("task", "task-1"), [manifest],
                                closed_at="2026-10-16T00:00:00Z")
    plan = service.plan_cleanup(closed, attempt_roots={"attempt-1": root},
                                now="2026-10-16T00:00:00Z")
    candidate = plan.candidates[0]
    forged = replace(plan, candidates=(replace(candidate, source_path="other.txt"),))
    with pytest.raises(ValueError, match="candidate does not match"):
        service.apply_cleanup(forged, task_manifest=closed,
                              attempt_roots={"attempt-1": root}, authorize=True)
    changed = service.close_task(_ref("task", "task-2"), [manifest],
                                 closed_at="2026-10-16T00:00:00Z")
    with pytest.raises(ValueError, match="current task manifest"):
        service.apply_cleanup(plan, task_manifest=changed,
                              attempt_roots={"attempt-1": root}, authorize=True)
    (root / candidate.source_path).write_bytes(b"changed")
    with pytest.raises(ValueError, match="source changed"):
        service.apply_cleanup(plan, task_manifest=closed,
                              attempt_roots={"attempt-1": root}, authorize=True)


def test_cleanup_refuses_destination_collision(tmp_path):
    root = tmp_path / "attempt"
    root.mkdir()
    (root / "orphan.txt").write_bytes(b"orphan")
    service = OutputGovernanceService()
    manifest = service.collect(root, attempt_ref=_ref("attempt", "attempt-1"),
                               policy=_policy())
    closed = service.close_task(_ref("task", "task-1"), [manifest],
                                closed_at="2026-10-16T00:00:00Z")
    plan = service.plan_cleanup(closed, attempt_roots={"attempt-1": root},
                                now="2026-10-16T00:00:00Z")
    candidate = plan.candidates[0]
    destination = root / candidate.quarantine_path
    destination.parent.mkdir(parents=True)
    destination.write_bytes(b"existing")
    with pytest.raises(ValueError, match="destination already exists"):
        service.apply_cleanup(plan, task_manifest=closed,
                              attempt_roots={"attempt-1": root}, authorize=True)
