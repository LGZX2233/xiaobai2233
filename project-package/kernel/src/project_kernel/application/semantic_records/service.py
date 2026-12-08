"""Explicit semantic records and candidate Samples in the project revision ledger.

This library owns no transport, background listener, database schema or export.
All mutations use the existing UoW and preserve revisions, CAS and receipts.
"""

from __future__ import annotations

import json
from typing import Any, Mapping

from ...contracts import ObjectRef
from ...contracts.dto import CommandContext, CommandReceipt, ResolvedScope
from ...contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    invalid_input,
    permission_denied,
    reference_not_found,
    scope_mismatch,
)
from ...corpus.models import Sample, is_empty_template
from ...corpus.splits import lineage_group_id
from ...data.queries.service import QueryService
from ...data.queries.watermarks import ReadEnvelope
from ...data.store.privacy import is_personal_description
from ...data.store.uow import UnitOfWork
from ..security import require_scope
from .models import OBJECT_TYPE, SCHEMA_VERSION, ExactSource, SemanticRecord, valid_id


class SemanticRecordService:
    def __init__(self, store):
        self.store = store
        self.queries = QueryService(store)

    def _bound(self, as_of_seq=None) -> int:
        return ReadEnvelope(self.store.conn, self.store.project_id, self.store.store_id).resolve_as_of(as_of_seq)

    def _conversation(self, scope: ResolvedScope, body: Mapping[str, Any]) -> None:
        if body.get("scope") == "conversation" and (
            scope.session_id is None or body.get("conversation_id") != scope.session_id
        ):
            raise KernelError(permission_denied("conversation requires the matching trusted session"))

    def _source(self, scope, source: ExactSource, as_of: int) -> dict[str, Any]:
        if source.ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("source belongs to another project"))
        row = self.store.get_revision(source.ref)
        if row is None or row["commit_seq"] > as_of:
            raise KernelError(reference_not_found("source revision is absent at this watermark"))
        if row["digest"] != source.digest:
            raise KernelError(artifact_digest_mismatch("source digest differs from the stored revision"))
        if source.ref.object_type == OBJECT_TYPE:
            self._conversation(scope, row["payload"])
        return row

    def _provenance(self, scope, body, as_of: int) -> None:
        for item in body["source_refs"]:
            self._source(scope, ExactSource.from_dict(item), as_of)
        for item in body["relations"]:
            source = ExactSource.from_dict({"ref": item["ref"], "digest": item["digest"]})
            self._source(scope, source, as_of)

    def put(
        self, ctx: CommandContext, record_id: str, payload: Mapping[str, Any],
        expected_head_version: str | None = None,
    ) -> CommandReceipt:
        require_scope(self.store, ctx.scope, "design.write")
        try:
            valid_id(record_id, "record_id")
            body = SemanticRecord.from_payload(payload).to_payload()
        except (ValueError, TypeError, KeyError) as exc:
            raise KernelError(invalid_input(str(exc))) from exc
        if body.get("project_id", self.store.project_id) != self.store.project_id:
            raise KernelError(scope_mismatch("semantic record belongs to another project"))
        body["project_id"] = self.store.project_id
        self._conversation(ctx.scope, body)

        def write(h):
            if self.store.semantic_record_lifecycle(record_id) is not None:
                raise KernelError(permission_denied("semantic record lifecycle is closed"))
            self._provenance(ctx.scope, body, self._bound())
            head = self.store.get_head(OBJECT_TYPE, record_id, "current")
            previous = None
            if head:
                previous = ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, head["revision_id"])
                old = self.store.get_revision(previous)["payload"]
                self._conversation(ctx.scope, old)
                if any(old.get(key) != body.get(key) for key in ("record_type", "scope", "conversation_id")):
                    raise KernelError(invalid_input("record identity cannot change type or scope"))
            ref = h.records.append_revision(OBJECT_TYPE, record_id, body, SCHEMA_VERSION, previous)
            h.records.publish_head(ref, "current", expected_head_version)
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = record_id
            h.audit("semantic.recorded", {"record_type": body["record_type"], "scope": body["scope"]},
                    object_refs=[ref.to_dict()])

        return UnitOfWork(self.store, ctx, "semantic.record").execute(write)

    def read(self, scope, ref: ObjectRef, *, as_of_seq=None) -> dict[str, Any]:
        require_scope(self.store, scope, "project.read")
        if ref.object_type != OBJECT_TYPE:
            raise KernelError(invalid_input("read requires a semantic_record reference"))
        bound = self._bound(as_of_seq)
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("semantic reference belongs to another project"))
        row = self.store.get_revision(ref, as_of_seq=bound)
        if row is None or row["commit_seq"] > bound:
            raise KernelError(reference_not_found("semantic revision is absent at this watermark"))
        self._conversation(scope, row["payload"])
        result = {"object_ref": ref.to_dict(), **row}
        head = self.store.get_head(OBJECT_TYPE, ref.object_id, "current")
        if head and head["revision_id"] == ref.revision_id and head["updated_seq"] <= bound:
            result["head_version"] = str(head["head_version"])
        return result

    def get(self, scope, record_id: str, *, revision_id=None, as_of_seq=None) -> dict[str, Any]:
        require_scope(self.store, scope, "project.read")
        if revision_id is not None:
            return self.read(scope, ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, revision_id),
                             as_of_seq=as_of_seq)
        rows = self.queries.latest_revisions(OBJECT_TYPE, as_of_seq=as_of_seq)
        for row in rows:
            if row["object_id"] == record_id:
                return self.read(scope, ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, row["revision_id"]),
                                 as_of_seq=as_of_seq)
        raise KernelError(reference_not_found("semantic record not found"))

    def head(self, scope, record_id: str) -> dict[str, Any] | None:
        require_scope(self.store, scope, "project.read")
        head = self.store.get_head(OBJECT_TYPE, record_id, "current")
        if head is None:
            return None
        return self.read(scope, ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, head["revision_id"]))

    def history(self, scope, record_id: str, *, as_of_seq=None) -> list[dict[str, Any]]:
        require_scope(self.store, scope, "project.read")
        bound = self._bound(as_of_seq)
        rows = self.queries.list_revisions(OBJECT_TYPE, as_of_seq=bound)
        return [self.read(scope, ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, row["revision_id"]),
                          as_of_seq=bound) for row in rows if row["object_id"] == record_id]

    def query(
        self, scope, *, record_type=None, level=None, conversation_id=None, task_id=None,
        as_of_seq=None,
    ) -> list[dict[str, Any]]:
        require_scope(self.store, scope, "project.read")
        if level is not None and level not in {"project", "conversation"}:
            raise KernelError(invalid_input("level must be project or conversation"))
        if conversation_id is not None and conversation_id != scope.session_id:
            raise KernelError(permission_denied("conversation filter requires the matching trusted session"))
        bound = self._bound(as_of_seq)
        selected = []
        for row in self.queries.latest_revisions(OBJECT_TYPE, as_of_seq=bound):
            body = row["payload"]
            if body["scope"] == "conversation" and body["conversation_id"] != scope.session_id:
                continue
            if any(wanted is not None and body.get(key) != wanted for key, wanted in (
                ("record_type", record_type), ("scope", level),
                ("conversation_id", conversation_id), ("task_id", task_id),
            )):
                continue
            selected.append(self.read(scope, ObjectRef(self.store.project_id, OBJECT_TYPE,
                            row["object_id"], row["revision_id"]), as_of_seq=bound))
        return selected

    def set_personal_lifecycle(
        self, ctx: CommandContext, record_id: str, *, action: str, reason_code: str
    ) -> CommandReceipt:
        """Suppress one personal-description lineage through supported readers.

        This appends policy metadata; immutable revision bytes remain in the
        ledger. ``withdrawn`` permits explicit pre-effective historical reads,
        while ``deleted`` suppresses every watermark.
        """
        require_scope(self.store, ctx.scope, "project.admin")
        if action not in {"withdrawn", "deleted"}:
            raise KernelError(invalid_input("action must be withdrawn or deleted"))
        try:
            valid_id(record_id, "record_id")
            valid_id(reason_code, "reason_code")
        except ValueError as exc:
            raise KernelError(invalid_input(str(exc))) from exc

        def write(h):
            prior = self.store.semantic_record_lifecycle(record_id)
            if prior is not None and (
                prior["action"] == "deleted" or action != "deleted"
            ):
                raise KernelError(invalid_input("semantic record lifecycle is already closed"))
            head = self.store.conn.execute(
                "SELECT revision_id FROM entity_head WHERE project_id=? AND type=?"
                " AND object_id=? AND pointer_name='current'",
                (self.store.project_id, OBJECT_TYPE, record_id),
            ).fetchone()
            if head is None:
                raise KernelError(reference_not_found("semantic record not found"))
            ref = ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, str(head[0]))
            row = self.store.conn.execute(
                "SELECT payload_json FROM revision WHERE project_id=? AND type=?"
                " AND object_id=? AND revision_id=?",
                (ref.project_id, ref.object_type, ref.object_id, ref.revision_id),
            ).fetchone()
            if row is None or not is_personal_description(json.loads(row[0])):
                raise KernelError(invalid_input("lifecycle action requires a personal description"))
            h.records.conn.execute(
                "INSERT INTO semantic_record_lifecycle"
                " (project_id, object_id, effective_seq, action, principal_id, reason_code)"
                " VALUES (?,?,?,?,?,?)",
                (self.store.project_id, record_id, h.records.commit_seq, action,
                 ctx.scope.principal_id, reason_code),
            )
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = record_id
            h.audit(
                "semantic.personal_lifecycle_set",
                {"action": action, "reason_code": reason_code},
                object_refs=[ref.to_dict()],
            )

        return UnitOfWork(self.store, ctx, f"semantic.personal.{action}").execute(write)

    def _sample_sources(self, scope, case_ref, bound):
        """Verify every explicit dependency, including indirect personal sources."""
        sources = {}
        pending = [(case_ref, None)]
        while pending:
            ref, digest = pending.pop()
            key = (ref.object_type, ref.object_id, ref.revision_id)
            if key in sources:
                if digest is not None and sources[key].digest != digest:
                    raise KernelError(artifact_digest_mismatch("conflicting source digests"))
                continue
            if len(sources) >= 1000:
                raise KernelError(invalid_input("sample dependency closure exceeds 1000 revisions"))
            if not self.store.semantic_record_visible(ref):
                raise KernelError(permission_denied("sample source is withdrawn or deleted"))
            row = self.store.get_revision(ref) if ref.project_id == self.store.project_id else None
            if digest is None:
                if row is None:
                    raise KernelError(reference_not_found("sample source does not exist"))
                digest = row["digest"]
            source = ExactSource(ref, digest)
            row = self._source(scope, source, bound)
            body = row["payload"]
            if ref.object_type == "user_knowledge" or is_personal_description(body):
                raise KernelError(permission_denied("personal descriptions cannot become training candidates"))
            sources[key] = source
            if ref.object_type == OBJECT_TYPE:
                self._conversation(scope, body)
                if body.get("unknowns"):
                    raise KernelError(invalid_input("sample dependencies contain unresolved unknowns"))
                for item in body.get("source_refs", []) + body.get("relations", []):
                    pending.append((ObjectRef.from_dict(item["ref"]), item["digest"]))
        return tuple(sources[key] for key in sorted(sources))

    def make_sample(
        self, ctx, case_ref: ObjectRef, *, sample_id: str, kind: str, input=None, output=None,
        task_id=None, as_of_seq=None, sensitivity="internal", redaction_receipt=None,
        verification_labels=(), failure_type=None, quality_flags=(),
    ) -> Sample:
        require_scope(self.store, ctx.scope, "project.read")
        if not self.store.semantic_record_visible(case_ref):
            raise KernelError(reference_not_found("case is withdrawn or deleted"))
        bound = self._bound(as_of_seq)
        case = self.read(ctx.scope, case_ref, as_of_seq=bound)
        body = case["payload"]
        if body["record_type"] != "semantic_case":
            raise KernelError(invalid_input("make_sample requires an explicitly selected semantic_case"))
        if body["unknowns"]:
            raise KernelError(invalid_input("case with unresolved unknowns cannot become a candidate"))
        sections = body["sections"]
        if input is not None and input != sections.get("input"):
            raise KernelError(invalid_input("sample input must match the selected case"))
        if output is not None and output != sections.get("output"):
            raise KernelError(invalid_input("sample output must match the selected case"))
        lineage_task = task_id or body.get("task_id")
        if task_id is not None and body.get("task_id") not in {None, task_id}:
            raise KernelError(invalid_input("sample task differs from the case task"))
        try:
            valid_id(sample_id, "sample_id")
            valid_id(lineage_task, "task_id")
        except ValueError as exc:
            raise KernelError(invalid_input(str(exc))) from exc
        if sections.get("complete") is not True:
            raise KernelError(invalid_input("case must explicitly declare complete=true"))
        if sections.get("outcome") not in {"success", "failure", "corrected", "preference", "tool"}:
            raise KernelError(invalid_input("case outcome is unknown or missing"))
        if not body["source_refs"] and not body["relations"]:
            raise KernelError(invalid_input("case needs exact evidence or source references"))
        expected_outcomes = {
            "success": "success", "failure": "failure", "correction": "corrected",
            "preference": "preference", "tool": "tool",
        }
        if kind not in expected_outcomes or sections["outcome"] != expected_outcomes[kind]:
            raise KernelError(invalid_input("case outcome does not support the requested sample kind"))
        declared_labels = sections.get("verification_labels", [])
        declared_flags = sections.get("quality_flags", [])
        declared_failure = sections.get("failure_type")
        for name, declared, supplied in (
            ("verification_labels", declared_labels, verification_labels),
            ("quality_flags", declared_flags, quality_flags),
        ):
            if not isinstance(declared, list) or any(not isinstance(item, str) for item in declared):
                raise KernelError(invalid_input(f"case {name} must be an array of text"))
            if supplied and tuple(supplied) != tuple(declared):
                raise KernelError(invalid_input(f"sample {name} must match the selected case"))
        if failure_type is not None and failure_type != declared_failure:
            raise KernelError(invalid_input("sample failure_type must match the selected case"))
        failure_type = declared_failure
        if kind == "correction" and (not failure_type or failure_type == "unknown"):
            raise KernelError(invalid_input("correction needs a corrected outcome and known failure type"))
        sample_input = sections.get("input") if input is None else input
        sample_output = sections.get("output") if output is None else output
        if is_empty_template(sample_input) or is_empty_template(sample_output):
            raise KernelError(invalid_input("case input and output must contain real content"))
        if kind == "success" and (failure_type or set(declared_flags) & {"unknown", "unresolved", "simulation"}):
            raise KernelError(invalid_input("unresolved or simulated content cannot be a success"))
        sources = self._sample_sources(ctx.scope, case_ref, bound)
        try:
            return Sample(
                sample_id=sample_id, kind=kind, group_id=lineage_group_id(self.store.project_id, lineage_task),
                source_refs=tuple(source.ref for source in sources),
                source_digests=tuple(source.digest for source in sources),
                input=sample_input, output=sample_output, sensitivity=sensitivity,
                redaction_receipt=redaction_receipt, verification_labels=tuple(declared_labels),
                failure_type=failure_type, quality_flags=tuple(declared_flags),
                metadata={"builder": "semantic_records.v1", "case_ref": case_ref.to_dict(),
                          "source_as_of": str(bound), "task_id": lineage_task},
            )
        except ValueError as exc:
            raise KernelError(invalid_input(str(exc))) from exc

    def record_candidate(self, ctx, sample: Sample, *, expected_head_version=None) -> CommandReceipt:
        require_scope(self.store, ctx.scope, "project.admin")
        if not isinstance(sample, Sample) or sample.metadata.get("builder") != "semantic_records.v1":
            raise KernelError(invalid_input("record_candidate requires a semantic candidate"))
        if len(sample.source_refs) != len(sample.source_digests):
            raise KernelError(invalid_input("every candidate source needs an exact digest"))

        def write(h):
            try:
                case_ref = ObjectRef.from_dict(sample.metadata["case_ref"])
                expected_sample = self.make_sample(
                    ctx,
                    case_ref,
                    sample_id=sample.sample_id,
                    kind=sample.kind,
                    input=sample.input,
                    output=sample.output,
                    task_id=sample.metadata["task_id"],
                    as_of_seq=sample.metadata["source_as_of"],
                    sensitivity=sample.sensitivity,
                    redaction_receipt=sample.redaction_receipt,
                    verification_labels=sample.verification_labels,
                    failure_type=sample.failure_type,
                    quality_flags=sample.quality_flags,
                )
            except (ValueError, KeyError, TypeError) as exc:
                raise KernelError(invalid_input("candidate provenance metadata is invalid")) from exc
            if expected_sample.to_payload() != sample.to_payload():
                raise KernelError(invalid_input("candidate differs from its verified case"))
            head = self.store.get_head("sample", sample.sample_id, "current")
            parent = ObjectRef(self.store.project_id, "sample", sample.sample_id, head["revision_id"]) if head else None
            ref = h.records.append_revision("sample", sample.sample_id, sample.to_payload(), "p09.sample.v1", parent)
            h.records.publish_head(ref, "current", expected_head_version)
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = sample.sample_id
            h.audit("semantic.candidate_recorded", {"case_ref": case_ref.to_dict()}, object_refs=[ref.to_dict()])

        return UnitOfWork(self.store, ctx, "semantic.candidate.record").execute(write)


__all__ = ["SemanticRecordService"]
