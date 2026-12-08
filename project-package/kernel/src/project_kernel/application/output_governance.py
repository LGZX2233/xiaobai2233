"""Application services for output collection and recoverable cleanup.

The service is intentionally provider-free: a host/provider owns the attempt
root, while this layer makes declarations, ownership, digests and decisions
explicit. It does not provide an OS sandbox.
"""

from __future__ import annotations

import hashlib
import os
import shutil
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable, Mapping

from ..domain.output_governance import (
    CleanupCandidate,
    CleanupPlan,
    OutputEntry,
    OutputManifest,
    OutputPolicy,
    ReferenceIndex,
    TaskOutputEntry,
    TaskOutputManifest,
)

_CHUNK = 65536


def _now() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def _digest(path: Path) -> tuple[str, int]:
    digest = hashlib.sha256()
    size = 0
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(_CHUNK), b""):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _within(path: Path, root: Path) -> bool:
    try:
        path.resolve(strict=False).relative_to(root.resolve(strict=False))
        return True
    except ValueError:
        return False


def _link(path: Path) -> bool:
    return path.is_symlink() or path.is_junction()


def _safe_relative_file(root: Path, relative: str) -> Path:
    """Resolve an output-store path without allowing symlink traversal."""
    for ancestor in (root, *root.parents):
        if _link(ancestor):
            raise ValueError("output root may not traverse symlinks or junctions")
    root = root.resolve(strict=True)
    path = root
    parts = Path(relative).parts
    if not parts or Path(relative).is_absolute() or any(part in {".", ".."} for part in parts):
        raise ValueError("output path must remain relative to its attempt root")
    for index, part in enumerate(parts):
        path = path / part
        if _link(path):
            raise ValueError("output paths may not traverse symlinks")
        if index < len(parts) - 1 and path.exists() and not path.is_dir():
            raise ValueError("output path parent is not a directory")
    if not _within(path, root):
        raise ValueError("output path escapes its attempt root")
    return path


def _safe_output_file(root: Path, value: str) -> Path:
    """Resolve a collected output path while preserving the attempt boundary."""
    path = Path(value)
    if path.is_absolute():
        root = root.resolve(strict=True)
        absolute = Path(os.path.abspath(path))
        try:
            relative = absolute.relative_to(root)
        except ValueError as exc:
            raise ValueError("output path escapes its attempt root") from exc
        if not relative.parts:
            raise ValueError("output path escapes its attempt root")
        return _safe_relative_file(root, relative.as_posix())
    parts = value.split("/") if isinstance(value, str) else []
    if (
        not parts
        or "\\" in value
        or "\x00" in value
        or any(part in {"", ".", ".."} or ":" in part for part in parts)
    ):
        raise ValueError("output path must be a canonical relative POSIX path")
    return _safe_relative_file(root, value)


class OutputGovernanceService:
    """Collect and clean outputs for an attempt/task.

    ``collect`` never trusts a provider-reported path or digest. It walks the
    declared root, hashes real files, and moves rejected outputs into the
    root-owned ``.kernel-quarantine`` directory.
    """

    def collect(
        self,
        root: Path,
        *,
        attempt_ref: Mapping[str, Any],
        source_refs: Iterable[Mapping[str, Any]] = (),
        policy: OutputPolicy,
        captured_at: str | None = None,
    ) -> OutputManifest:
        root = Path(root)
        if not root.is_dir() or _link(root):
            raise ValueError("attempt output root must be a real directory")
        source_refs = tuple(dict(ref) for ref in source_refs)
        declarations = {item.relative_path: item for item in policy.declarations}
        files = []
        unsafe = []
        for directory, dirs, names in os.walk(root, followlinks=False):
            parent = Path(directory)
            for name in list(dirs):
                path = parent / name
                if _link(path):
                    dirs.remove(name)
                    unsafe.append(path.relative_to(root).as_posix())
                elif path == root / ".kernel-quarantine":
                    dirs.remove(name)
            for name in names:
                path = parent / name
                relative = path.relative_to(root).as_posix()
                if _link(path) or not path.is_file() or not _within(path, root):
                    unsafe.append(relative)
                else:
                    files.append((relative, path))
        files.sort(key=lambda item: item[0])

        used_bytes = 0
        entries: list[OutputEntry] = []
        quarantine = root / ".kernel-quarantine"
        if _link(quarantine) or (quarantine.exists() and not quarantine.is_dir()):
            raise ValueError("output quarantine must be a real directory")
        for relative, path in files:
            declaration = declarations.get(relative)
            digest, size = _digest(path)
            reason = None
            state = "ready"
            if declaration is None:
                reason, state = "unowned_output", "quarantined"
            elif declaration.max_bytes is not None and size > declaration.max_bytes:
                reason, state = "output_size_exceeded", "quarantined"
            elif (
                len([entry for entry in entries if entry.status == "ready"])
                >= policy.budget.max_files
            ):
                reason, state = "output_count_exceeded", "quarantined"
            elif used_bytes + size > policy.budget.max_total_bytes:
                reason, state = "output_budget_exceeded", "quarantined"
            if state == "ready":
                used_bytes += size
            storage_path = relative
            if state == "quarantined":
                destination = quarantine / uuid.uuid4().hex / relative
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(path), str(destination))
                storage_path = destination.relative_to(root).as_posix()
            entry_id = "output-" + uuid.uuid4().hex[:20]
            retention_until = None
            if declaration is not None and declaration.retention_days is not None:
                retention_until = (
                    (
                        datetime.fromisoformat((captured_at or _now()).replace("Z", "+00:00"))
                        + timedelta(days=declaration.retention_days)
                    )
                    .replace(microsecond=0)
                    .isoformat()
                    .replace("+00:00", "Z")
                )
            entries.append(
                OutputEntry(
                    entry_id=entry_id,
                    attempt_ref=dict(attempt_ref),
                    source_refs=tuple(dict(ref) for ref in source_refs),
                    kind=(declaration.kind if declaration is not None else None),
                    relative_path=relative,
                    storage_path=storage_path,
                    status=state,
                    size_bytes=size,
                    sha256=digest,
                    reason=reason,
                    retention_until=retention_until,
                )
            )
        for relative in sorted(unsafe):
            entries.append(
                OutputEntry(
                    entry_id="output-" + uuid.uuid4().hex[:20],
                    attempt_ref=dict(attempt_ref),
                    source_refs=source_refs,
                    kind=None,
                    relative_path=relative,
                    storage_path=None,
                    status="quarantined",
                    size_bytes=0,
                    sha256=None,
                    reason="unsafe_link_or_special_file",
                    retention_until=None,
                )
            )
        return OutputManifest(
            attempt_ref=dict(attempt_ref),
            source_refs=tuple(dict(ref) for ref in source_refs),
            policy=policy.to_dict(),
            policy_digest=policy.digest(),
            captured_at=captured_at or _now(),
            entries=tuple(entries),
        )

    def close_task(
        self,
        task_ref: Mapping[str, Any],
        manifests: Iterable[OutputManifest],
        *,
        closed_at: str | None = None,
        references: ReferenceIndex | None = None,
        failed_attempt_ids: Iterable[str] = (),
    ) -> TaskOutputManifest:
        refs = references or ReferenceIndex()
        manifests = tuple(manifests)
        failed = set(failed_attempt_ids)
        task_entries: list[TaskOutputEntry] = []
        for manifest in manifests:
            for output in manifest.entries:
                reasons: list[str] = []
                disposition = "temporary"
                if output.attempt_ref.get("object_id") in failed or output.status == "failed":
                    disposition = "failed"
                elif output.status == "quarantined" or output.kind is None:
                    disposition = "unowned"
                    reasons.append(output.reason or "unowned_output")
                elif output.status == "ready":
                    disposition = (
                        "temporary"
                        if output.kind in {"temporary", "log", "stdout", "stderr"}
                        else "unadopted"
                    )
                protected = refs.references(output)
                if protected:
                    if disposition in {"temporary", "unadopted"} and refs.adopts(output):
                        disposition = "adopted"
                    reasons.append("referenced")
                if output.retention_until is not None and output.retention_until > (
                    closed_at or _now()
                ):
                    protected = True
                    reasons.append("retention_active")
                task_entries.append(
                    TaskOutputEntry(
                        output=output,
                        disposition=disposition,
                        protected=protected,
                        cleanup_eligible=(
                            not protected
                            and disposition in {"unowned", "failed", "temporary", "unadopted"}
                        ),
                        reasons=tuple(reasons),
                    )
                )
        return TaskOutputManifest(
            task_ref=dict(task_ref),
            closed_at=closed_at or _now(),
            attempt_manifest_digests=tuple(manifest.digest() for manifest in manifests),
            entries=tuple(task_entries),
        )

    def plan_cleanup(
        self,
        task_manifest: TaskOutputManifest,
        *,
        attempt_roots: Mapping[str, Path],
        now: str | None = None,
    ) -> CleanupPlan:
        planned: list[CleanupCandidate] = []
        for item in task_manifest.entries:
            output = item.output
            if not item.cleanup_eligible or not output.storage_path or not output.sha256:
                continue
            attempt_id = str(output.attempt_ref.get("object_id", "unknown"))
            root = Path(attempt_roots[attempt_id]).resolve(strict=True)
            source = _safe_output_file(root, output.storage_path)
            if not source.is_file():
                continue
            quarantine_path = (
                Path(".kernel-quarantine") / "cleanup" / task_manifest.digest() / output.entry_id
            ).as_posix()
            planned.append(
                CleanupCandidate(
                    attempt_id=attempt_id,
                    entry_id=output.entry_id,
                    source_path=output.storage_path,
                    quarantine_path=quarantine_path,
                    sha256=output.sha256,
                    size_bytes=output.size_bytes,
                )
            )
        return CleanupPlan(
            task_manifest_digest=task_manifest.digest(),
            planned_at=now or _now(),
            candidates=tuple(planned),
        )

    def apply_cleanup(
        self,
        plan: CleanupPlan,
        *,
        task_manifest: TaskOutputManifest,
        attempt_roots: Mapping[str, Path],
        authorize: bool = False,
    ) -> tuple[CleanupCandidate, ...]:
        if not authorize:
            raise PermissionError("cleanup requires explicit authorization")
        if plan.task_manifest_digest != task_manifest.digest():
            raise ValueError("cleanup plan does not match the current task manifest")
        eligible = {
            item.output.entry_id: item.output
            for item in task_manifest.entries
            if item.cleanup_eligible
        }
        seen: set[str] = set()
        moved: list[CleanupCandidate] = []
        for candidate in plan.candidates:
            output = eligible.get(candidate.entry_id)
            expected_quarantine = (
                Path(".kernel-quarantine") / "cleanup" / task_manifest.digest() / candidate.entry_id
            ).as_posix()
            if (
                candidate.entry_id in seen
                or output is None
                or candidate.attempt_id != str(output.attempt_ref.get("object_id", "unknown"))
                or candidate.source_path != output.storage_path
                or candidate.sha256 != output.sha256
                or candidate.size_bytes != output.size_bytes
                or candidate.quarantine_path != expected_quarantine
            ):
                raise ValueError("cleanup candidate does not match the current task manifest")
            seen.add(candidate.entry_id)
            root = Path(attempt_roots[candidate.attempt_id]).resolve(strict=True)
            source = _safe_output_file(root, candidate.source_path)
            if not source.is_file() or source.is_symlink():
                continue
            actual, size = _digest(source)
            if actual != candidate.sha256 or size != candidate.size_bytes:
                raise ValueError(f"cleanup source changed for {candidate.entry_id}")
            destination = _safe_output_file(root, candidate.quarantine_path)
            if not _within(destination, root):
                raise ValueError("cleanup destination escapes its output root")
            if destination.exists() or destination.is_symlink():
                raise ValueError("cleanup destination already exists")
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(source), str(destination))
            moved.append(candidate)
        return tuple(moved)


__all__ = ["OutputGovernanceService"]
