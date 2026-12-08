"""Read-only artifact byte access — the v1.1 ``evidence.read`` query (B4).

The plan (前端问题优化计划 §4 Phase 1, B4): "按 artifact ref 返回正文/摘要/大小/
哈希/生成时间；超限时返回'太大，请下载'而不是静默截断".

The ledger's ``artifact`` objects only carry the ``ArtifactRef`` (artifact_id
== sha256, size, media type); the real bytes live in the content-addressed
``ArtifactStorage`` behind the evidence provider. This query resolves the
ledger ref at the requested watermark. Explicit snapshots expose metadata only.
Latest reads verify the bytes without isolating them and return the body as
base64 within ``max_inline_bytes`` or report ``too_large`` with the export path.

Reads are provenance-preserving by design: the input must be a ledger
``artifact`` ref. A bare sha256 without a registered artifact object is
rejected instead of being served from the store (an unregistered digest has no
recorded source, retention policy or producer).
"""

from __future__ import annotations

import base64
from typing import Any

from ...contracts.dto import ObjectRef
from ...contracts.errors import KernelError, invalid_input, scope_mismatch

# 720 KiB of raw bytes encodes to 960 KiB, reserving 64 KiB for metadata
# and the response envelope in the default 1 MiB RPC frame.
_MAX_FRAME_SAFE_INLINE_BYTES = 720 * 1024
_MAX_REQUESTED_INLINE_BYTES = 8_388_608  # Retain the v1.1 request range.


def _resolve_artifact_row(
    store, artifact_ref: dict[str, Any], as_of_seq: int | None
) -> tuple[ObjectRef, dict[str, Any], int]:
    """Resolve one ledger ``artifact`` revision at (or before) the watermark."""
    if not isinstance(artifact_ref, dict):
        raise KernelError(invalid_input("artifact_ref must be an object"))
    if "project_id" in artifact_ref and artifact_ref["project_id"] != store.project_id:
        raise KernelError(scope_mismatch("artifact_ref belongs to another project"))
    object_type = artifact_ref.get("object_type")
    object_id = artifact_ref.get("object_id")
    if object_type != "artifact" or not isinstance(object_id, str) or not object_id:
        raise KernelError(
            invalid_input(
                "artifact_ref must reference object_type 'artifact' with an object_id"
            )
        )
    revision_id = artifact_ref.get("revision_id")
    if revision_id:
        ref = ObjectRef(store.project_id, "artifact", object_id, str(revision_id))
        row = store.get_revision(ref, as_of_seq=as_of_seq)
        if row is None:
            raise KernelError(
                invalid_input(f"artifact revision {object_id}/{revision_id} is unknown at this watermark")
            )
        return ref, row["payload"], int(row["commit_seq"])
    head = store.get_head("artifact", object_id, "current", as_of_seq=as_of_seq)
    if head is None:
        raise KernelError(invalid_input(f"artifact {object_id} is unknown at this watermark"))
    revision = head["revision_id"]
    ref = ObjectRef(store.project_id, "artifact", object_id, revision)
    row = store.get_revision(ref, as_of_seq=as_of_seq)
    if row is None:
        raise KernelError(invalid_input(f"artifact revision {object_id}/{revision} is unknown"))
    return ref, row["payload"], int(row["commit_seq"])


def _artifact_ref_from_body(body: dict[str, Any]) -> dict[str, Any]:
    """The ArtifactRef dict inside an ``artifact`` ledger payload."""
    ref = body.get("artifact")
    if isinstance(ref, dict) and ref.get("sha256"):
        return ref
    # defensive: an object appended as its own ref-shaped payload
    if body.get("sha256"):
        return body
    raise KernelError(
        invalid_input("artifact payload carries no ArtifactRef (sha256 missing)")
    )


def evidence_read(
    store,
    payload: dict[str, Any],
    *,
    provider: Any = None,
    as_of_seq: int | None = None,
) -> dict[str, Any]:
    """Read one artifact's metadata and, when permitted, its bytes.

    Returns metadata (sha256 / size / media type / source / created_seq) plus
    exactly one of: ``content`` (inline base64), ``too_large`` (with the export
    path), or an explicit ``availability`` gap. Store commits do not version
    physical storage availability, so explicit snapshots carry this gap.
    """
    if not isinstance(payload, dict):
        raise KernelError(invalid_input("payload must be an object"))
    if "artifact_ref" not in payload:
        raise KernelError(
            invalid_input("evidence.read requires artifact_ref (ledger artifact object)")
        )
    requested_inline = payload.get("max_inline_bytes", _MAX_FRAME_SAFE_INLINE_BYTES)
    if not isinstance(requested_inline, int) or isinstance(requested_inline, bool) or requested_inline < 1:
        raise KernelError(invalid_input("max_inline_bytes must be a positive integer"))
    if requested_inline > _MAX_REQUESTED_INLINE_BYTES:
        raise KernelError(
            invalid_input(f"max_inline_bytes must not exceed {_MAX_REQUESTED_INLINE_BYTES}")
        )
    max_inline = min(requested_inline, _MAX_FRAME_SAFE_INLINE_BYTES)

    ref_dict, body, created_seq = _resolve_artifact_row(
        store, payload["artifact_ref"], as_of_seq
    )
    artifact = _artifact_ref_from_body(body)
    sha256 = artifact.get("sha256")
    if not isinstance(sha256, str) or len(sha256) != 64:
        raise KernelError(invalid_input("artifact sha256 must be a 64-character digest"))
    size_bytes = int(artifact.get("size_bytes") or 0)

    data: dict[str, Any] = {
        "artifact_ref": ref_dict.to_dict(),
        "artifact_id": artifact.get("artifact_id") or sha256,
        "sha256": sha256,
        "size_bytes": size_bytes,
        "media_type": artifact.get("media_type") or "application/octet-stream",
        "source_ref": body.get("source_ref"),
        "retention_policy_ref": body.get("retention_policy_ref"),
        "created_seq": str(created_seq),
        "max_inline_bytes": max_inline,
    }

    if as_of_seq is not None:
        data["availability"] = {
            "state": "unavailable",
            "reason": "physical artifact availability is not recorded at Store watermarks",
            "remediation": "read the returned exact artifact_ref without as_of_seq to verify its bytes",
        }
        return data

    storage = getattr(provider, "storage", None) if provider is not None else None
    if provider is None or not getattr(provider, "artifact_available", False) or storage is None:
        data["availability"] = {
            "state": "not_configured",
            "reason": "evidence storage provider is not configured for this store",
            "remediation": (
                "configure the evidence provider with artifact storage "
                "(FileEvidenceProvider artifact_storage) to enable byte reads"
            ),
        }
        data["note"] = "metadata only; bytes are not available without a provider"
        return data

    from ...contracts.dto import ArtifactRef
    from ...evidence.artifact_store import ArtifactStorage

    if not isinstance(storage, ArtifactStorage):
        data["availability"] = {
            "state": "not_configured",
            "reason": "configured provider exposes no compatible artifact storage",
            "remediation": "use a FileEvidenceProvider-backed artifact storage",
        }
        return data

    try:
        artifact_ref = ArtifactRef(
            artifact_id=str(artifact.get("artifact_id") or sha256),
            sha256=sha256,
            size_bytes=str(size_bytes),
            media_type=data["media_type"],
            required=bool(artifact.get("required", False)),
        )
        verification = storage.verify(artifact_ref, isolate=False, inline_limit=max_inline)
    except (TypeError, ValueError) as exc:
        data["availability"] = {
            "state": "unavailable",
            "reason": f"artifact reference is not usable: {exc}",
            "remediation": "re-register the artifact from its trusted staged source",
        }
        return data
    except OSError:
        data["availability"] = {
            "state": "unavailable",
            "reason": "stored bytes could not be read during verification",
            "remediation": "check the artifact storage and retry the read",
        }
        return data

    if not verification.get("ok"):
        data["availability"] = {
            "state": "unavailable",
            "reason": f"stored bytes failed verification: {verification.get('reason')}",
            "remediation": (
                "the content-addressed entry is missing or corrupt; restore from "
                "backup or re-register the artifact"
            ),
        }
        data["availability"]["verify_state"] = verification.get("state")
        return data

    if size_bytes > max_inline:
        data["too_large"] = {
            "size_bytes": size_bytes,
            "max_inline_bytes": max_inline,
            "remediation": (
                "content exceeds the inline limit; register the artifact into a bundle "
                "and call archive.export with that bundle's manifest_ref (archive.export "
                "takes manifest_ref + sink_id, not a single artifact ref). This query "
                "never truncates."
            ),
        }
        data["availability"] = {"state": "ready", "reason": None}
        return data

    raw = verification["content"]
    data["content"] = {
        "encoding": "base64",
        "inline": base64.b64encode(raw).decode("ascii"),
        "byte_length": len(raw),
    }
    data["availability"] = {"state": "ready", "reason": None}
    return data


__all__ = ["evidence_read"]
