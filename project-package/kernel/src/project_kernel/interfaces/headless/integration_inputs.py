"""Prepare disjoint captured branch files for one configured native strategy."""

import hashlib
import os
from pathlib import Path, PurePosixPath

from ...application.attempt.integration_inputs import (
    INPUT_MANIFEST,
    assert_source_heads_current,
    integration_input_id,
    require_current_ref,
)
from ...application.design.references import current
from ...application.execution_flow.task_form import FORM_OBJECT_TYPE
from ...application.security import require_scope
from ...contracts import ObjectRef, sha256_digest
from ...contracts.dto import ArtifactRef, CommandContext
from ...contracts.errors import KernelError, invalid_input, required_fact_unknown, stale_revision
from ...data.queries.service import QueryService
from ...data.store.uow import UnitOfWork
from ...domain.attempt.scope_boundary import ScopeBoundary, _covers, validate_relative_file_path
from ...mode_policy import ModePolicy
from .artifact_capture import (
    MAX_FILE_BYTES,
    MAX_FILES,
    MAX_TOTAL_BYTES,
    _read_file,
    capture_registration_ref,
)
from .client import HeadlessError
from .task_resources import _plain


def _head_ref(store, kind, oid):
    head = store.get_head(kind, oid, "current")
    if head is None:
        return None, None
    ref = ObjectRef(store.project_id, kind, oid, head["revision_id"])
    row = store.get_revision(ref)
    return {**ref.to_dict(), "digest": row["digest"]}, row


def _binding(store, packet_ref, strategy_id, source):
    required = {"candidate_ref", "artifact_ref", "relative_path"}
    if (not isinstance(source, dict) or set(source) - {"source_path"} != required
            or not isinstance(source["candidate_ref"], dict)):
        raise KernelError(invalid_input("integration requires a candidate, captured artifact and path for each file"))
    relative = validate_relative_file_path(source["relative_path"])
    source_path = validate_relative_file_path(source.get("source_path", relative))
    if max(len(relative), len(source_path)) > 240:
        raise KernelError(invalid_input("integration file paths exceed the 240-character limit"))
    try:
        artifact = ArtifactRef(**source["artifact_ref"])
    except (TypeError, ValueError, KeyError) as exc:
        raise KernelError(invalid_input("invalid integration artifact reference")) from exc
    candidate_ref, cand = current(store, source["candidate_ref"], "candidate_manifest")
    if source["candidate_ref"].get("digest", cand["digest"]) != cand["digest"]:
        raise KernelError(stale_revision("integration candidate digest changed"))
    candidate = cand["payload"]
    if artifact.to_dict() not in candidate.get("artifacts", ()):
        raise KernelError(invalid_input("integration artifact is absent from its candidate"))
    attempt_ref, row = current(store, candidate.get("attempt_ref"), "attempt")
    attempt = row["payload"]
    if (attempt.get("packet_ref") != packet_ref or attempt.get("status") != "completed"
            or attempt.get("strategy_id") == strategy_id or not attempt.get("dispatch_branch_ref")):
        raise KernelError(invalid_input("integration needs a completed source branch from the same packet"))
    branch_ref, branch_row = _head_ref(store, "execution_flow_dispatch_branch", attempt["dispatch_branch_ref"]["object_id"])
    branch = (branch_row or {}).get("payload", {})
    bound_attempt = (branch.get("binding") or {}).get("attempt_ref") or {}
    if (branch.get("status") != "settled" or branch.get("send_status") != "sent" or not bound_attempt
            or ObjectRef.from_dict(branch["design_packet_ref"]).to_dict() != packet_ref
            or ObjectRef.from_dict(bound_attempt) != attempt_ref):
        raise KernelError(required_fact_unknown("observe the original source branch until its completed attempt is settled"))
    form_ref = branch["task_form_ref"]
    _, form_row = require_current_ref(store, form_ref, FORM_OBJECT_TYPE)
    output_paths = {item["path"] for item in form_row["payload"]["execution_contract"]["outputs"]}
    output_directory = attempt.get("output_directory")
    declared_path = source_path.removeprefix(output_directory + "/") if output_directory else source_path
    if declared_path not in output_paths:
        raise KernelError(invalid_input("integration can only read an output declared by its exact source form"))
    registration = capture_registration_ref(store, attempt_ref.to_dict(), source_path, artifact.to_dict())
    return {"relative_path": relative, "source_path": source_path, "artifact_ref": artifact.to_dict(),
            "branch_ref": branch_ref, "form_ref": form_ref, "registration_ref": registration,
            "attempt_ref": {**attempt_ref.to_dict(), "digest": row["digest"]},
            "candidate_ref": {**candidate_ref.to_dict(), "digest": cand["digest"]}}, branch["batch_ref"]


def _assert_bytes(data, identity):
    if len(data) != int(identity["size_bytes"]) or hashlib.sha256(data).hexdigest() != identity["sha256"]:
        raise KernelError(stale_revision("integration input bytes differ from the captured artifact"))


def _validate_input_paths(root, paths, packet_scope, branch_scope):
    effective = ScopeBoundary(root, branch_scope=branch_scope, packet_scope=packet_scope).description
    if any(not any(_covers(pattern, path) for pattern in effective["read_paths"]) for path in paths):
        raise KernelError(invalid_input("integration inputs must be readable in the configured packet and branch scope"))
    if any(_covers(pattern, path) for path in paths for pattern in effective["write_paths"]):
        raise KernelError(invalid_input("integration input destinations must be read-only in the configured scope"))


def validate_integration_form(store, packet, form, root_ref, strategy_id):
    """Validate before freeze, batch creation and launch using the same manifest."""
    refs = [raw for raw in form["source_refs"] if raw["object_type"] == INPUT_MANIFEST]
    packet_ref = ObjectRef.from_dict(form["design_packet_ref"]).to_dict()
    slot = integration_input_id(packet_ref, root_ref.to_dict())
    if form["execution_contract"]["strategy_id"] != strategy_id:
        if refs or store.get_head(INPUT_MANIFEST, slot, "current"):
            raise KernelError(invalid_input("integration input manifest belongs to the configured integration strategy"))
        return None
    ref, row = _head_ref(store, INPUT_MANIFEST, slot)
    if row is None or row["payload"].get("status") != "ready":
        raise KernelError(required_fact_unknown("prepare the source artifacts for the configured integration root first"))
    if refs != [ref]:
        raise KernelError(stale_revision("the integration form must pin the exact prepared input manifest"))
    body = row["payload"]
    assert_source_heads_current(store, body)
    _, root_row = current(store, root_ref, "execution_root")
    root = Path(root_row["payload"]["path"])
    _validate_input_paths(root, [source["relative_path"] for source in body["sources"]], packet["scope"], form["scope"])
    for source in body["sources"]:
        _assert_bytes(_read_file(root, source["relative_path"]), source["artifact_ref"])
    return ref


def prepare_integration_inputs(store, scope, bindings, storage, *, packet_ref, strategy_id, sources):
    for capability in ("project.read", "design.write", "dispatch.confirm", "attempt.execute"):
        require_scope(store, scope, capability)
    packet_ref, row = current(store, packet_ref, "execution_packet")
    packet_ref = packet_ref.to_dict()
    packet = row["payload"]
    if (not isinstance(strategy_id, str) or strategy_id != bindings.integration_strategy_id
            or not ModePolicy.is_test(packet.get("mode")) or packet.get("revoked")
            or strategy_id not in {option["strategy_id"] for option in packet["strategies"]}):
        raise KernelError(invalid_input("integration needs the configured strategy in the current test packet"))
    bindings.contracts.assert_task_phase_lineage(packet["task_ref"], packet_ref=packet_ref)
    roots = bindings._validate(packet, [strategy_id])
    root_ref, root_row = current(store, roots[strategy_id], "execution_root")
    root_ref = root_ref.to_dict()
    root = Path(root_row["payload"]["path"])
    if not isinstance(sources, list) or not 2 <= len(sources) <= MAX_FILES:
        raise KernelError(invalid_input(f"integration requires two to {MAX_FILES} captured files"))
    entries = [_binding(store, packet_ref, strategy_id, source) for source in sources]
    source_batch = entries[0][1]
    _, batch_row = require_current_ref(store, source_batch, "execution_flow_dispatch_batch")
    files = sorted((entry for entry, _ in entries), key=lambda entry: entry["relative_path"])
    by_branch = {entry["branch_ref"]["object_id"]: entry["candidate_ref"] for entry in files}
    if (any(batch != source_batch for _, batch in entries) or len(by_branch) < 2
            or set(by_branch) != set(batch_row["payload"]["branch_ids"])
            or any(entry["candidate_ref"] != by_branch[entry["branch_ref"]["object_id"]] for entry in files)):
        raise KernelError(invalid_input("integration requires one candidate from every branch of one settled source batch"))
    paths = [source["relative_path"].casefold() for source in files]
    parents = {str(parent) for source in files for parent in PurePosixPath(source["relative_path"]).parents}
    if (len(set(paths)) != len(paths) or any(path == "task.md" or path.startswith("task.md/") for path in paths)
            or any(right.startswith(left + "/") for left in paths for right in paths)
            or len({parent.casefold() for parent in parents}) != len(parents)):
        raise KernelError(invalid_input("integration paths conflict with each other or the worker task file"))
    slot = integration_input_id(packet_ref, root_ref)
    material = {"packet_ref": packet_ref, "execution_root_ref": root_ref, "strategy_id": strategy_id,
                "source_batch_ref": source_batch, "sources": files}
    prior, prior_row = _head_ref(store, INPUT_MANIFEST, slot)
    if prior_row is not None:
        prior_body = prior_row["payload"]
        if prior_body == {**material, "status": "ready"}:
            assert_source_heads_current(store, material)
            return {"input_manifest_ref": prior}
        if prior_body.get("status") == "preparing":
            raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "original integration preparation requires observation"})
        raise KernelError(stale_revision("integration root is already bound to another exact input set"))
    if bindings.checker.has_before_snapshot({**root_ref, "digest": root_row["digest"]}):
        raise KernelError(stale_revision("prepare integration inputs before taking the independent before snapshot"))
    sizes = [int(source["artifact_ref"]["size_bytes"]) for source in files]
    if max(sizes) > MAX_FILE_BYTES or sum(sizes) > MAX_TOTAL_BYTES:
        raise KernelError(invalid_input("integration inputs exceed the capture byte limits"))
    relative_paths = [source["relative_path"] for source in files]
    _validate_input_paths(root, relative_paths, packet["scope"],
                          {"capabilities": ["file.read", "file.write"], "paths": relative_paths})
    inputs = [(root / source["relative_path"], storage.open_read(ArtifactRef(**source["artifact_ref"])), source["artifact_ref"])
              for source in files]

    def publish(status, *, claimed=None):
        body = {**material, "status": status}
        key = slot + ":" + status
        uow = UnitOfWork(store, CommandContext(scope, key, key, sha256_digest(body)), "execution_flow.integration_inputs." + status)

        def write(handles):
            assert_source_heads_current(store, material)
            bindings.contracts.assert_task_phase_lineage(packet["task_ref"], packet_ref=packet_ref)
            active, _ = _head_ref(store, INPUT_MANIFEST, slot)
            if active != claimed:
                raise KernelError(stale_revision("integration preparation already claimed"))
            if claimed is None:
                for row in QueryService(store).latest_revisions("attempt"):
                    if row["payload"].get("execution_root_ref") == root_ref:
                        raise KernelError(stale_revision("integration requires a root that has never been used for execution"))
            ref = handles.records.append_revision(INPUT_MANIFEST, slot, body, INPUT_MANIFEST + ".v1",
                                                   parent_ref=ObjectRef.from_dict(claimed) if claimed else None)
            handles.records.publish_head(ref, "current", "1" if claimed else "0")
            handles.outcome.object_refs = (ref,)
            handles.audit("execution_flow.integration_inputs." + status, {"file_count": len(files)}, object_refs=[ref.to_dict()])

        receipt = uow.execute(write)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        if not uow.did_commit:
            raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "original integration preparation requires observation"})
        ref = receipt.object_refs[0]
        return {**ref.to_dict(), "digest": sha256_digest(body)}

    try:
        for target, data, identity in inputs:
            _assert_bytes(data, identity)
            _plain(target.parent)
            if target.resolve().relative_to(root).as_posix() != target.relative_to(root).as_posix():
                raise KernelError(invalid_input("integration destination must use its canonical path spelling"))
            if _plain(target).exists():
                raise KernelError(invalid_input("integration preparation will not overwrite existing files"))
    except (OSError, ValueError) as exc:
        raise KernelError(invalid_input("integration destination is unreadable or unsafe")) from exc
    claimed = publish("preparing")
    try:
        for target, data, _ in inputs:
            _plain(target.parent).mkdir(parents=True, exist_ok=True)
            _plain(target.parent, directory=True)
            with target.open("xb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
        for source in files:
            _assert_bytes(_read_file(root, source["relative_path"]), source["artifact_ref"])
        return {"input_manifest_ref": publish("ready", claimed=claimed)}
    except (OSError, ValueError, KernelError) as exc:
        raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "integration preparation requires observation"}) from exc
