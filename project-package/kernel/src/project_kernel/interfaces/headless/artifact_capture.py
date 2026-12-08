"""Opt-in trusted capture of files from an exact completed test attempt."""

from __future__ import annotations

import hashlib
import os
import stat
import uuid
from pathlib import Path

from ...application.design.references import current, exact
from ...application.evidence_service import EvidenceService
from ...application.output_governance import _safe_output_file
from ...application.output_records import validate_candidate_outputs
from ...application.security import require_scope
from ...contracts import sha256_digest
from ...contracts.dto import ArtifactRef, CommandContext, ObjectRef, ResolvedScope
from ...contracts.errors import KernelError, artifact_digest_mismatch, invalid_input
from ...data.store.uow import UnitOfWork
from ...evidence import ArtifactStorage
from ...evidence.provider import FileEvidenceProvider
from ...mode_policy import ModePolicy
from .client import HeadlessError

MAX_FILES = 8
MAX_FILE_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 16 * 1024 * 1024
_PRODUCER = "kernel-artifact-capture-host"
_RESERVED = {"CON", "PRN", "AUX", "NUL", *(f"COM{i}" for i in range(1, 10)), *(f"LPT{i}" for i in range(1, 10))}


def _capture_id(attempt_ref, relative):
    return "capture-" + sha256_digest({"attempt_ref": attempt_ref, "path": relative})[:40]


def capture_registration_ref(store, attempt_ref, relative, artifact):
    """Resolve the original successful capture by its immutable attempt and path."""
    stage_id = _capture_id(attempt_ref, relative)
    registration = store.get_receipt(_PRODUCER, stage_id + ":register")
    receipt = (registration or {}).get("receipt", {})
    operation_id = receipt.get("operation_id")
    head = store.get_head("artifact", operation_id, "current") if operation_id else None
    if head is None or receipt.get("status") != "accepted":
        raise KernelError(invalid_input("integration input has no successful host capture for this attempt and path"))
    ref = ObjectRef(store.project_id, "artifact", operation_id, head["revision_id"])
    _, row = exact(store, ref)
    if (row["principal_id"] != _PRODUCER or row["payload"].get("source_ref") != attempt_ref
            or row["payload"].get("artifact") != artifact):
        raise KernelError(invalid_input("integration input differs from the original host capture"))
    return {**ref.to_dict(), "digest": row["digest"]}


def capture_enabled(config, *, mode, capabilities, artifact_root):
    if config is None:
        return False
    if config != {"kind": "attempt_files"}:
        raise ValueError('artifact_capture supports only {"kind": "attempt_files"}')
    if not ModePolicy.is_test(mode) or not {"project.read", "attempt.execute"} <= set(capabilities) or artifact_root is None:
        raise ValueError("artifact_capture requires test mode, project.read/attempt.execute and artifact_root")
    return True


def _signature(info):
    # Windows path stat and handle fstat can report different ctime semantics.
    # Compare ctime only within the same API below, never across the two APIs.
    return (info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_mtime_ns)


def _path_chain(path):
    result = []
    for item in reversed((path, *path.parents)):
        info = item.lstat()
        if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
            raise KernelError(invalid_input("capture paths may not traverse symlinks or reparse points"))
        result.append((str(item), info.st_dev, info.st_ino, info.st_mode))
    return result


def _read_file(root, relative, *, max_bytes=MAX_FILE_BYTES):
    parts = relative.split("/") if isinstance(relative, str) else []
    if (not parts or len(relative) > 240 or "\\" in relative
            or any(part in {"", ".", ".."} or part[-1:] in {".", " "}
                   or any(char in part for char in ':<>"|?*\x00')
                   or part.split(".", 1)[0].upper() in _RESERVED for part in parts)):
        raise KernelError(invalid_input("capture paths must be canonical relative file paths"))
    try:
        path = _safe_output_file(root, relative)
        chain = _path_chain(path)
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise KernelError(invalid_input("capture requires a regular, unlinked file"))
        if before.st_size > max_bytes:
            raise KernelError(invalid_input(f"capture file exceeds the {max_bytes} byte bound"))
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        with os.fdopen(os.open(path, flags), "rb") as stream:
            opened = os.fstat(stream.fileno())
            if _signature(opened) != _signature(before):
                raise KernelError(invalid_input("capture source changed before reading"))
            data = stream.read(max_bytes + 1)
            finished = os.fstat(stream.fileno())
            after = path.lstat()
            if (len(data) != before.st_size or _signature(finished) != _signature(opened)
                    or finished.st_ctime_ns != opened.st_ctime_ns
                    or _signature(after) != _signature(before) or after.st_ctime_ns != before.st_ctime_ns
                    or _path_chain(path) != chain):
                raise KernelError(invalid_input("capture source changed while reading"))
        return data
    except (OSError, ValueError) as exc:
        raise KernelError(invalid_input("capture source is missing, unsafe or unreadable")) from exc


class AttemptArtifactCapture:
    """Host authority is fixed here; model input supplies no staged identity/hash."""

    def __init__(self, store, artifact_root, scope):
        self.store = store
        self.scope = scope
        self.storage = ArtifactStorage(Path(artifact_root))
        self.host_scope = ResolvedScope(store.project_id, store.store_id, _PRODUCER,
                                        frozenset({"system.ingest", "project.read"}), "test")
        self.evidence = EvidenceService(store,
            provider=FileEvidenceProvider(store, artifact_storage=self.storage),
            trusted_staging_principals=(_PRODUCER,))

    def _head(self, kind, oid):
        head = self.store.get_head(kind, oid, "current")
        if head is None:
            return None, None
        return exact(self.store, ObjectRef(self.store.project_id, kind, oid, head["revision_id"]))

    def _write(self, kind, oid, body, key, command, *, claim=False):
        ctx = CommandContext(self.host_scope, "capture-" + uuid.uuid4().hex, key, sha256_digest(body))

        def write(h):
            head = self.store.get_head(kind, oid, "current")
            if claim and head is not None:
                raise KernelError(invalid_input("capture staging is already claimed; do not replay"))
            ref = h.records.append_revision(kind, oid, body, kind + ".v1")
            h.records.publish_head(ref, "current", str(head["head_version"]) if head else None)
            h.outcome.object_refs = (ref,)
            h.audit(command, {"source_ref": body.get("source_ref"), "object_id": oid})

        uow = UnitOfWork(self.store, ctx, command)
        receipt = uow.execute(write)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        if claim and not uow.did_commit:
            raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "capture was already claimed; do not replay"})
        return receipt.object_refs[0]

    def _retention(self):
        oid = "host-attempt-capture-retention-v1"
        ref, row = self._head("retention_policy", oid)
        body = {"mode": "test", "retention": "default", "source": "explicit attempt_files capture"}
        if row is not None:
            if row["payload"] != body or row["principal_id"] != _PRODUCER:
                raise KernelError(invalid_input("capture retention policy conflicts with existing record"))
            return ref
        return self._write("retention_policy", oid, body, oid, "artifact.capture.retention")

    def _stage(self, attempt_ref, relative, data):
        digest = hashlib.sha256(data).hexdigest()
        oid = _capture_id(attempt_ref, relative)
        material = {"source_ref": attempt_ref, "relative_path": relative,
                    "digest": digest, "size_bytes": str(len(data))}
        ref, row = self._head("staging", oid)
        if row is not None:
            if row["principal_id"] != _PRODUCER or any(row["payload"].get(k) != v for k, v in material.items()):
                raise KernelError(artifact_digest_mismatch("capture source differs from its original capture"))
            if row["payload"].get("status") != "staged":
                raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "original capture staging is unresolved; do not replay"})
            return ref, row["payload"]
        self._write("staging", oid, {**material, "status": "preparing"}, oid + ":claim",
                    "artifact.capture.claim", claim=True)
        try:
            staged = self.storage.stage(data, source_ref=attempt_ref)
            body = {**material, "status": "staged", "locator": staged.staged_locator}
            ref = self._write("staging", oid, body, oid + ":staged", "artifact.capture.staged")
            return ref, body
        except Exception as exc:
            # The durable preparing record fences retries even if settlement fails.
            raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "capture staging was not confirmed; do not replay"}) from exc

    def capture(self, attempt_ref, paths):
        require_scope(self.store, self.scope, "project.read")
        require_scope(self.store, self.scope, "attempt.execute")
        if not ModePolicy.is_test(self.scope.mode):
            raise KernelError(invalid_input("artifact capture is test-only"))
        ref, row = current(self.store, attempt_ref, "attempt")
        attempt = row["payload"]
        if attempt.get("status") != "completed":
            raise KernelError(invalid_input("capture requires an exact completed attempt"))
        _, packet = exact(self.store, attempt["packet_ref"], "execution_packet")
        if not ModePolicy.is_test(packet["payload"].get("mode")):
            raise KernelError(invalid_input("capture requires a test execution packet"))
        _, root_row = exact(self.store, attempt["execution_root_ref"], "execution_root")
        root_body = root_row["payload"]
        base_ref = packet["payload"]["scope"]["execution_root_ref"]
        _, base = exact(self.store, base_ref, "execution_root")
        root = Path(root_body["path"])
        base_path = Path(base["payload"]["path"])
        if (root_body.get("task_ref") != attempt.get("task_ref")
                or root_body.get("strategy_id") != attempt.get("strategy_id")
                or packet["payload"].get("task_ref") != attempt.get("task_ref")
                or base["payload"].get("task_ref") != attempt.get("task_ref")
                or root_body.get("parent_ref") != base_ref or not root.is_absolute()
                or root.resolve() == base_path.resolve() or not root.resolve().is_relative_to(base_path.resolve())
                or self.storage.root.resolve().is_relative_to(root.resolve())):
            raise KernelError(invalid_input("capture attempt root binding is not isolated"))
        if (not isinstance(paths, list) or not 1 <= len(paths) <= MAX_FILES
                or not all(isinstance(p, str) for p in paths) or len(set(paths)) != len(paths)):
            raise KernelError(invalid_input("capture requires 1–8 unique relative file paths"))
        files = [(path, _read_file(root, path)) for path in paths]
        if sum(len(data) for _, data in files) > MAX_TOTAL_BYTES:
            raise KernelError(invalid_input("capture exceeds the 16 MiB total bound"))
        entry_ids = []
        if "output_policy" in attempt:
            if not attempt.get("output_manifest_ref"):
                raise KernelError(invalid_input("governed capture requires its ready output manifest"))
            _, manifest = exact(self.store, attempt["output_manifest_ref"], "output_manifest")
            ready = {attempt["output_directory"] + "/" + item["relative_path"]: item
                     for item in manifest["payload"]["entries"] if item["status"] == "ready"}
            identities = []
            for path, data in files:
                item = ready.get(path)
                if item is None:
                    raise KernelError(invalid_input("capture path is outside governed ready outputs"))
                identity = {"sha256": hashlib.sha256(data).hexdigest(), "size_bytes": str(len(data))}
                if any(str(item.get(key)) != value for key, value in identity.items()):
                    raise KernelError(artifact_digest_mismatch("governed output bytes differ from ready entry"))
                identities.append(identity)
                entry_ids.append(item["entry_id"])
            validate_candidate_outputs(self.store, attempt, {"artifacts": identities, "output_entry_ids": entry_ids})
        retention = self._retention()
        artifacts = []
        registrations = []
        for relative, data in files:
            if _read_file(root, relative) != data:
                raise KernelError(invalid_input("capture source changed before staging"))
            current(self.store, ref, "attempt")
            staged_ref, staged = self._stage(ref.to_dict(), relative, data)
            payload = {"trusted_staged_locator_ref": staged_ref.to_dict(), "digest": staged["digest"],
                       "source_ref": ref.to_dict(), "retention_policy_ref": retention.to_dict(),
                       "media_type": "text/x-python" if relative.endswith(".py") else "application/octet-stream"}
            ctx = CommandContext(self.host_scope, "capture-" + uuid.uuid4().hex,
                                 staged_ref.object_id + ":register", sha256_digest(payload))
            receipt = self.evidence.artifact_register(ctx, payload)
            if receipt.status == "rejected":
                raise KernelError(receipt.error)
            operation = self.evidence._operation(receipt.operation_id)
            if operation.get("status") != "succeeded":
                raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "original artifact registration is unresolved; do not replay"})
            artifact = operation["body"]["artifact"]
            self.storage.require_ready((ArtifactRef(**artifact),))
            artifacts.append(artifact)
            registration, row = self._head("artifact", receipt.operation_id)
            registrations.append({**registration.to_dict(), "digest": row["digest"]})
        return {"status": "succeeded", "attempt_ref": ref.to_dict(), "artifacts": artifacts,
                "registration_refs": registrations,
                "files": [{"path": path, "artifact_index": i} for i, path in enumerate(paths)],
                "output_entry_ids": entry_ids,
                "note": "Captured real bytes only; candidate registration and verification remain separate."}
