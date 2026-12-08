"""Explicit solution packages, comparisons and immutable local exports.

Package records live in the project ledger. Export bundles are content-addressed
snapshots; they never move a package head or imply that an option was accepted.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import shutil
import tempfile
from pathlib import Path, PurePosixPath
from typing import Any, Mapping, Sequence

from ...contracts import ObjectRef, canonicalize, digest_of_bytes
from ...contracts.dto import CommandContext
from ...contracts.errors import (
    KernelError,
    invalid_input,
    reference_not_found,
    scope_mismatch,
)
from ...data.store.privacy import is_personal_description
from ..security import require_scope
from .models import OBJECT_TYPE, SemanticRecord

_BUNDLE_SCHEMA = "project-kernel.semantic-bundle.v1"


def _source(service, scope, ref: ObjectRef) -> tuple[dict[str, Any], dict[str, Any]]:
    require_scope(service.store, scope, "project.read")
    if ref.project_id != service.store.project_id:
        raise KernelError(scope_mismatch("package source belongs to another project"))
    row = service.store.get_revision(ref)
    if row is None:
        raise KernelError(reference_not_found("package source revision does not exist"))
    if ref.object_type == OBJECT_TYPE:
        row = service.read(scope, ref)
    if is_personal_description(row["payload"]):
        raise KernelError(invalid_input("personal-description records cannot enter solution packages"))
    return {"ref": ref.to_dict(), "digest": row["digest"]}, row


def _add_source(service, scope, ref: ObjectRef, sources: dict[str, dict[str, Any]]):
    source, row = _source(service, scope, ref)
    key = (ref.project_id, ref.object_type, ref.object_id, ref.revision_id)
    sources["/".join(key)] = source
    return row


def _ref_list(service, scope, refs: Sequence[ObjectRef], sources: dict[str, dict[str, Any]]):
    result = []
    seen = set()
    for ref in refs:
        if not isinstance(ref, ObjectRef):
            raise ValueError("references must be ObjectRef values")
        key = (ref.project_id, ref.object_type, ref.object_id, ref.revision_id)
        if key in seen:
            continue
        seen.add(key)
        _add_source(service, scope, ref, sources)
        result.append(ref.to_dict())
    return result


def _measurement(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, Mapping) or set(value) - {"value", "unit", "unknown_reason", "evidence_refs"}:
        raise ValueError(f"{label} must be a measurement object")
    unit = value.get("unit")
    if not isinstance(unit, str) or not unit.strip():
        raise ValueError(f"{label}.unit is required")
    number = value.get("value")
    if number is None:
        if not isinstance(value.get("unknown_reason"), str) or not value["unknown_reason"].strip():
            raise ValueError(f"{label} unknown values need an unknown_reason")
    elif isinstance(number, bool) or not isinstance(number, (int, float)) or not math.isfinite(number) or number < 0:
        raise ValueError(f"{label}.value must be a finite non-negative number or null")
    result = {"value": number, "unit": unit}
    if number is None:
        result["unknown_reason"] = value["unknown_reason"]
    evidence = value.get("evidence_refs", [])
    if not isinstance(evidence, list):
        raise ValueError(f"{label}.evidence_refs must be an array")
    if evidence:
        result["evidence_refs"] = [ObjectRef.from_dict(ref).to_dict() for ref in evidence]
    return result


def _same_scope(record: Mapping[str, Any], scope: str, conversation_id: str | None) -> None:
    body = record["payload"]
    actual_scope = body.get("scope", "project")
    if actual_scope == "conversation" and (
        scope != "conversation" or body.get("conversation_id") != conversation_id
    ):
        raise ValueError("package cannot include another conversation's record")
    if actual_scope not in {"project", "conversation"}:
        raise ValueError("package inputs must use the package's exact project/conversation scope")


def record_solution_package(
    service,
    ctx: CommandContext,
    package_id: str,
    *,
    title: str,
    task_ref: ObjectRef,
    baseline_refs: Sequence[ObjectRef],
    attempts: Sequence[Mapping[str, Any]],
    environment: Mapping[str, Any],
    artifacts: Sequence[Mapping[str, Any]],
    product_metrics: Mapping[str, Mapping[str, Any]],
    generation_costs: Sequence[Mapping[str, Any]],
    scope: str = "project",
    conversation_id: str | None = None,
    unknowns: Sequence[str] = (),
    expected_head_version: str | None = None,
):
    """Persist one approach with fixed task/baseline refs and separate attempts."""
    sources: dict[str, dict[str, Any]] = {}
    try:
        task = _add_source(service, ctx.scope, task_ref, sources)
        _same_scope(task, scope, conversation_id)
        frozen_baselines = _ref_list(service, ctx.scope, baseline_refs, sources)
        for ref_data in frozen_baselines:
            _same_scope(service.read(ctx.scope, ObjectRef.from_dict(ref_data)), scope, conversation_id)
        frozen_attempts = []
        for attempt in attempts:
            if not isinstance(attempt, Mapping) or not isinstance(attempt.get("ref"), ObjectRef):
                raise ValueError("each attempt needs an exact ObjectRef")
            ref = attempt["ref"]
            row = _add_source(service, ctx.scope, ref, sources)
            _same_scope(row, scope, conversation_id)
            item = {key: value for key, value in attempt.items() if key != "ref"}
            item["ref"] = ref.to_dict()
            if not isinstance(item.get("attempt_id"), str) or not item["attempt_id"].strip():
                raise ValueError("each attempt needs an attempt_id")
            if not isinstance(item.get("status"), str) or not item["status"].strip():
                raise ValueError("each attempt needs a factual status")
            frozen_attempts.append(item)
        frozen_artifacts = []
        for artifact in artifacts:
            if not isinstance(artifact, Mapping):
                raise ValueError("artifact entries must be objects")
            path = artifact.get("path")
            _validate_relative_path(path)
            digest = artifact.get("sha256")
            if not isinstance(digest, str) or len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
                raise ValueError("artifact sha256 must be lowercase hexadecimal")
            size = artifact.get("size_bytes")
            if not isinstance(size, int) or isinstance(size, bool) or size < 0:
                raise ValueError("artifact size_bytes must be a non-negative integer")
            if not isinstance(artifact.get("name"), str) or not artifact["name"].strip():
                raise ValueError("artifact name is required")
            if not isinstance(artifact.get("media_type"), str) or not artifact["media_type"].strip():
                raise ValueError("artifact media_type is required")
            frozen_artifacts.append({
                "name": artifact["name"], "path": path, "sha256": digest,
                "size_bytes": size, "media_type": artifact["media_type"],
            })
        metrics = {}
        for key, value in product_metrics.items():
            metrics[key] = _measurement(value, f"product_metrics.{key}")
            for ref_data in metrics[key].get("evidence_refs", []):
                evidence = _add_source(service, ctx.scope, ObjectRef.from_dict(ref_data), sources)
                _same_scope(evidence, scope, conversation_id)
        costs = []
        for cost in generation_costs:
            if not isinstance(cost, Mapping) or not isinstance(cost.get("kind"), str):
                raise ValueError("generation costs need a kind")
            measurement = _measurement(
                {key: value for key, value in cost.items() if key != "kind"},
                f"generation_costs.{cost['kind']}",
            )
            for ref_data in measurement.get("evidence_refs", []):
                evidence = _add_source(service, ctx.scope, ObjectRef.from_dict(ref_data), sources)
                _same_scope(evidence, scope, conversation_id)
            costs.append({"kind": cost["kind"], **measurement})
        if not isinstance(environment, Mapping) or not environment:
            raise ValueError("environment must record the comparison basis")
        sections = {
            "task_ref": task_ref.to_dict(),
            "baseline_refs": frozen_baselines,
            "attempts": frozen_attempts,
            "environment": dict(environment),
            "artifacts": frozen_artifacts,
            "product_metrics": metrics,
            "generation_costs": costs,
        }
        payload = {
            "record_type": "solution_package", "scope": scope,
            "conversation_id": conversation_id, "task_id": task.get("payload", {}).get("task_id"),
            "title": title, "summary": "One technical approach and its fixed attempts.",
            "status": "recorded", "sections": sections,
            "source_refs": list(sources.values()), "relations": [],
            "unknowns": list(unknowns), "metadata": {"package_schema": "solution-package.v1"},
        }
        return service.put(ctx, package_id, payload, expected_head_version)
    except (ValueError, TypeError, KeyError) as exc:
        raise KernelError(invalid_input(str(exc))) from exc


def record_solution_comparison(
    service,
    ctx: CommandContext,
    comparison_id: str,
    *,
    title: str,
    package_refs: Sequence[ObjectRef],
    interpretation: str,
    comparable: bool,
    incomparability_reasons: Sequence[str] = (),
    scope: str = "project",
    conversation_id: str | None = None,
    expected_head_version: str | None = None,
):
    """Save a descriptive comparison; it never scores or selects an approach."""
    sources: dict[str, dict[str, Any]] = {}
    try:
        if len(package_refs) < 2:
            raise ValueError("a comparison needs at least two solution packages")
        packages = []
        for ref in package_refs:
            package = _add_source(service, ctx.scope, ref, sources)
            if package["payload"]["record_type"] != "solution_package":
                raise ValueError("comparison references must be solution_package records")
            _same_scope(package, scope, conversation_id)
            packages.append(package["payload"])
        basis = [
            (p["sections"]["task_ref"], sorted(p["sections"]["baseline_refs"], key=lambda r: json.dumps(r, sort_keys=True)), p["sections"]["environment"])
            for p in packages
        ]
        same_basis = all(item == basis[0] for item in basis[1:])
        if comparable and not same_basis:
            raise ValueError("packages with different tasks, baselines or environments cannot be marked comparable")
        if not comparable and not incomparability_reasons:
            raise ValueError("an incomparable result needs an explicit reason")
        if not isinstance(interpretation, str) or not interpretation.strip():
            raise ValueError("interpretation must state what the evidence supports")
        sections = {
            "package_refs": [ref.to_dict() for ref in package_refs],
            "comparable": bool(comparable),
            "comparison_basis_matches": same_basis,
            "incomparability_reasons": list(incomparability_reasons),
            "rows": [
                {"package_ref": ref.to_dict(), "title": package["title"],
                 "product_metrics": package["sections"]["product_metrics"],
                 "generation_costs": package["sections"]["generation_costs"],
                 "attempts": package["sections"]["attempts"]}
                for ref, package in zip(package_refs, packages, strict=True)
            ],
            "interpretation": interpretation,
            "automatic_selection": False,
        }
        payload = {
            "record_type": "solution_comparison", "scope": scope,
            "conversation_id": conversation_id, "title": title,
            "summary": "Evidence comparison; no automatic winner or approval.",
            "status": "recorded", "sections": sections,
            "source_refs": list(sources.values()), "relations": [],
            "unknowns": [], "metadata": {"comparison_schema": "solution-comparison.v1"},
        }
        return service.put(ctx, comparison_id, payload, expected_head_version)
    except (ValueError, TypeError, KeyError) as exc:
        raise KernelError(invalid_input(str(exc))) from exc


def _validate_relative_path(value: Any) -> PurePosixPath:
    if not isinstance(value, str) or not value or "\\" in value or value.startswith("/"):
        raise ValueError("artifact path must be a non-empty relative POSIX path")
    if any(part in {"", ".", ".."} for part in value.split("/")):
        raise ValueError("artifact path contains an unsafe component")
    path = PurePosixPath(value)
    if path.is_absolute() or path.parts[0].endswith(":"):
        raise ValueError("artifact path must stay relative")
    return path


def _safe_source_file(root: Path, relative: str) -> Path:
    parts = _validate_relative_path(relative)
    base = root.resolve(strict=True)
    source = (base / Path(*parts.parts)).resolve(strict=True)
    if os.path.commonpath((str(base), str(source))) != str(base) or not source.is_file():
        raise ValueError("artifact path escapes its root or is not a file")
    return source


def _snapshot(service, scope, ref: ObjectRef, max_seq: int, snapshots: dict[str, dict[str, Any]], pending: list[ObjectRef]) -> None:
    key = (ref.project_id, ref.object_type, ref.object_id, ref.revision_id)
    marker = "/".join(key)
    if marker in snapshots:
        return
    if ref.project_id != service.store.project_id:
        raise ValueError("bundle reference belongs to another project")
    if not service.store.semantic_record_visible(ref):
        raise ValueError("bundle source is withdrawn or deleted")
    row = service.store.get_revision(ref)
    if row is None or row["commit_seq"] > max_seq:
        raise ValueError("bundle source is missing or newer than the package snapshot")
    if ref.object_type == "semantic_record":
        row = service.read(scope, ref, as_of_seq=max_seq)
    payload = row["payload"]
    if is_personal_description(payload):
        raise ValueError("personal-description records cannot be included in an export bundle")
    snapshots[marker] = {
        "object_ref": ref.to_dict(), "payload": payload,
        "digest": row["digest"], "commit_seq": row["commit_seq"],
    }
    if ref.object_type == "semantic_record":
        SemanticRecord.from_payload(payload)
        for source in payload.get("source_refs", []) + payload.get("relations", []):
            pending.append(ObjectRef.from_dict(source["ref"]))


def _current_snapshot(service, scope, ref: ObjectRef, max_seq: int) -> dict[str, dict[str, Any]]:
    """Revalidate the full source closure at the bundle publication point."""
    snapshots: dict[str, dict[str, Any]] = {}
    pending = [ref]
    while pending:
        _snapshot(service, scope, pending.pop(), max_seq, snapshots, pending)
    return snapshots


def _contained_path(root: Path, relative: Path) -> Path:
    path = root / relative
    resolved = path.resolve(strict=True)
    if os.path.commonpath((str(root), str(resolved))) != str(root):
        raise ValueError(f"bundle member escapes its root: {relative}")
    if path.is_symlink():
        raise ValueError(f"bundle member cannot be a symbolic link: {relative}")
    return resolved


def _comparison_markdown(payload: Mapping[str, Any]) -> str:
    sections = payload["sections"]
    lines = [f"# {payload['title']}", "", f"Comparable: {str(sections['comparable']).lower()}", ""]
    if sections.get("incomparability_reasons"):
        lines.extend(["Incomparability reasons:", *[f"- {reason}" for reason in sections["incomparability_reasons"]], ""])
    lines.extend(["| Package | Measure | Value | Unit |", "| --- | --- | ---: | --- |"])
    for row in sections["rows"]:
        label = row["title"].replace("|", "\\|").replace("\n", " ")
        for group_name in ("product_metrics", "generation_costs"):
            group = row[group_name]
            if isinstance(group, dict):
                entries = group.items()
            else:
                entries = ((item["kind"], item) for item in group)
            for name, value in entries:
                shown = "unknown" if value["value"] is None else str(value["value"])
                lines.append(f"| {label} | {group_name}:{name} | {shown} | {value['unit']} |")
    lines.extend(["", sections["interpretation"], "", "Automatic selection: false", ""])
    return "\n".join(lines)


def export_bundle(service, scope, ref: ObjectRef, artifact_root: Path, output_root: Path) -> Path:
    """Export an immutable package/comparison snapshot without overwriting files."""
    require_scope(service.store, scope, "project.read")
    root = Path(artifact_root)
    output_root = Path(output_root)
    primary = service.read(scope, ref)
    if primary["payload"]["record_type"] not in {"solution_package", "solution_comparison"}:
        raise KernelError(invalid_input("bundle root must be a solution package or comparison"))
    snapshots: dict[str, dict[str, Any]] = {}
    max_seq = primary["commit_seq"]
    try:
        snapshots = _current_snapshot(service, scope, ref, max_seq)
        artifact_entries = []
        artifacts_seen: dict[str, tuple[str, int, Path]] = {}
        for snapshot in snapshots.values():
            body = snapshot["payload"]
            if body.get("record_type") != "solution_package":
                continue
            for artifact in body.get("sections", {}).get("artifacts", []):
                source = _safe_source_file(root, artifact["path"])
                data = source.read_bytes()
                digest = hashlib.sha256(data).hexdigest()
                if digest != artifact["sha256"] or len(data) != artifact["size_bytes"]:
                    raise ValueError(f"artifact bytes differ from package: {artifact['path']}")
                package_id = snapshot["object_ref"]["object_id"]
                export_path = f"artifacts/{package_id}/{artifact['path']}"
                artifacts_seen[export_path] = (digest, len(data), source)
                artifact_entries.append({
                    "package_id": package_id, "name": artifact["name"],
                    "source_path": artifact["path"], "path": export_path,
                    "sha256": digest, "size_bytes": len(data), "media_type": artifact["media_type"],
                })
        root_snapshot = next(
            snapshot for snapshot in snapshots.values()
            if snapshot["object_ref"] == ref.to_dict()
        )
        comparison_display = None
        if root_snapshot["payload"]["record_type"] == "solution_comparison":
            comparison_display = _comparison_markdown(root_snapshot["payload"]).encode("utf-8")
        manifest = {
            "schema": _BUNDLE_SCHEMA,
            "root_ref": ref.to_dict(),
            "as_of_seq": max_seq,
            "records": sorted(snapshots.values(), key=lambda x: x["object_ref"]["object_type"] + "/" + x["object_ref"]["object_id"] + "/" + x["object_ref"]["revision_id"]),
            "artifacts": sorted(artifact_entries, key=lambda x: x["path"]),
        }
        if comparison_display is not None:
            manifest["comparison_display_sha256"] = hashlib.sha256(comparison_display).hexdigest()
        digest = digest_of_bytes(canonicalize(manifest))
        target_root = output_root.resolve()
        target_root.mkdir(parents=True, exist_ok=True)
        target = target_root / digest
        if target.exists():
            conn = service.store.conn
            if conn.in_transaction:
                raise ValueError("bundle export requires a transaction-free Store connection")
            conn.execute("BEGIN IMMEDIATE")
            try:
                current = _current_snapshot(service, scope, ref, max_seq)
                if current != snapshots:
                    raise ValueError("bundle source closure changed during export")
                validate_bundle(target)
                existing = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
                if existing["bundle_digest"] != digest or existing["manifest"] != manifest:
                    raise ValueError("existing content-addressed bundle differs")
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
            return target
        stage = Path(tempfile.mkdtemp(prefix=f".{digest}.stage-", dir=target_root))
        try:
            for marker, snapshot in snapshots.items():
                record_path = Path("records") / snapshot["object_ref"]["object_type"] / snapshot["object_ref"]["object_id"] / f"{snapshot['object_ref']['revision_id']}.json"
                destination = stage / record_path
                destination.parent.mkdir(parents=True, exist_ok=True)
                destination.write_bytes(canonicalize(snapshot))
            for export_path, (_, _, source) in artifacts_seen.items():
                destination = stage / Path(*PurePosixPath(export_path).parts)
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, destination)
            if comparison_display is not None:
                (stage / "comparison.md").write_bytes(comparison_display)
            envelope = {"bundle_digest": digest, "manifest": manifest}
            (stage / "manifest.json").write_bytes(canonicalize(envelope))
            _validate_bundle(stage, require_address=False)
            conn = service.store.conn
            if conn.in_transaction:
                raise ValueError("bundle export requires a transaction-free Store connection")
            conn.execute("BEGIN IMMEDIATE")
            try:
                current = _current_snapshot(service, scope, ref, max_seq)
                if current != snapshots:
                    raise ValueError("bundle source closure changed during export")
                try:
                    os.rename(stage, target)
                except FileExistsError:
                    validate_bundle(target)
                    shutil.rmtree(stage)
                conn.execute("COMMIT")
            except BaseException:
                if conn.in_transaction:
                    conn.execute("ROLLBACK")
                raise
        except BaseException:
            if stage.exists():
                shutil.rmtree(stage)
            raise
        return target
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise KernelError(invalid_input(f"bundle export failed: {exc}")) from exc


def validate_bundle(bundle_path: Path) -> dict[str, Any]:
    """Verify manifest identity and every exported record/artifact byte."""
    return _validate_bundle(bundle_path, require_address=True)


def _validate_bundle(bundle_path: Path, *, require_address: bool) -> dict[str, Any]:
    bundle = Path(bundle_path).resolve(strict=True)
    manifest_path = _contained_path(bundle, Path("manifest.json"))
    envelope = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest = envelope["manifest"]
    if manifest.get("schema") != _BUNDLE_SCHEMA:
        raise ValueError("unsupported bundle schema")
    digest = digest_of_bytes(canonicalize(manifest))
    if envelope.get("bundle_digest") != digest or (require_address and bundle.name != digest):
        raise ValueError("bundle content address does not match the manifest")
    expected = {"manifest.json"}
    for record in manifest["records"]:
        ref = record["object_ref"]
        relative = Path("records") / ref["object_type"] / ref["object_id"] / f"{ref['revision_id']}.json"
        path = _contained_path(bundle, relative)
        if digest_of_bytes(path.read_bytes()) != digest_of_bytes(canonicalize(record)):
            raise ValueError(f"record snapshot differs: {relative}")
        expected.add(relative.as_posix())
    for artifact in manifest["artifacts"]:
        relative = _validate_relative_path(artifact["path"])
        path = _contained_path(bundle, Path(*relative.parts))
        data = path.read_bytes()
        if len(data) != artifact["size_bytes"] or hashlib.sha256(data).hexdigest() != artifact["sha256"]:
            raise ValueError(f"artifact snapshot differs: {artifact['path']}")
        expected.add(relative.as_posix())
    if manifest["root_ref"]["object_type"] == "semantic_record":
        root_record = next((r for r in manifest["records"] if r["object_ref"] == manifest["root_ref"]), None)
        if root_record and root_record["payload"]["record_type"] == "solution_comparison":
            comparison = _contained_path(bundle, Path("comparison.md"))
            actual_digest = hashlib.sha256(comparison.read_bytes()).hexdigest()
            expected_digest = manifest.get("comparison_display_sha256")
            if expected_digest is None:
                expected_digest = hashlib.sha256(
                    _comparison_markdown(root_record["payload"]).encode("utf-8")
                ).hexdigest()
            if actual_digest != expected_digest:
                raise ValueError("comparison display differs from its source record")
            expected.add("comparison.md")
    actual = {p.relative_to(bundle).as_posix() for p in bundle.rglob("*") if p.is_file()}
    if actual != expected:
        raise ValueError("bundle has missing or unmanifested files")
    return {"bundle_digest": digest, "record_count": len(manifest["records"]), "artifact_count": len(manifest["artifacts"])}


__all__ = ["export_bundle", "record_solution_comparison", "record_solution_package", "validate_bundle"]
