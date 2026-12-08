"""KnowledgeService: versioned sources, budget-aware context and real feedback.

Persistence goes through the P01 generic revision ledger via UnitOfWork and
Records; this module never executes DDL and never opens a second SQL writer.
Object types used by this module (all within `project.sqlite`, scoped to
`store.project_id`):

  knowledge               KnowledgeRevision, versioned (ordinal / current head)
  knowledge_use           one immutable use event per source_use_key (dedup)
  knowledge_outcome       one immutable outcome per source_outcome_key (dedup)
  promotion_task          explicit project -> shared promotion decisions
  knowledge_checkpoint    FeedbackConsumer resume cursors

Reads are typed SELECTs over the store connection restricted to these types
(see docs/handoffs/P08.md ChangeRequest for a first-class P01/P06 read API).
"""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any, Iterable

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, CommandReceipt, Cursor, ObjectRef, ResolvedScope
from ..contracts.errors import (
    KernelError,
    artifact_digest_mismatch,
    capability_unavailable,
    human_identity_unavailable,
    invalid_input,
    permission_denied,
    reference_not_found,
    required_fact_unknown,
    scope_mismatch,
    stale_revision,
)
from ..data.store.store import Store
from ..data.store.uow import UnitOfWork
from .models import (
    ContextManifest,
    ContextRequest,
    FeedbackReceipt,
    KnowledgeRevision,
    OutcomeEvent,
    PromotionTask,
    ScoreRecord,
    SourceMaterial,
    UseEvent,
)
from .resolver import ContextResolver
from .scoring import ScoreEngine, ScoringConfig
from .token_meter import DeterministicTokenMeter, TokenMeterPort

_KNOWLEDGE_TYPE = "knowledge"
_USE_TYPE = "knowledge_use"
_OUTCOME_TYPE = "knowledge_outcome"
_PROMOTION_TYPE = "promotion_task"
_CHECKPOINT_TYPE = "knowledge_checkpoint"

_USE_SCHEMA = "knowledge_use.v1"
_OUTCOME_SCHEMA = "knowledge_outcome.v1"
_KNOWLEDGE_SCHEMA = "knowledge.v1"
_PROMOTION_SCHEMA = "promotion_task.v1"
_CHECKPOINT_SCHEMA = "knowledge_checkpoint.v1"
_IDENTIFIER_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-")


def _valid_identifier(value: Any) -> bool:
    return (
        isinstance(value, str)
        and 1 <= len(value) <= 128
        and value[0].isalnum()
        and all(char in _IDENTIFIER_CHARS for char in value)
    )


def _valid_digest(value: Any) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 64
        and all(char in "0123456789abcdef" for char in value)
    )


def _dedup_object_id(prefix: str, key: str) -> str:
    """Stable object_id for a dedup key; full key is preserved in the payload."""
    return f"{prefix}-{sha256_digest({'key': key})[:32]}"


def _command_key(kind: str, object_id: str) -> str:
    return f"{kind}-{sha256_digest({'object_id': object_id})[:24]}"


class KnowledgeService:
    def __init__(
        self,
        store: Store,
        meter: TokenMeterPort | None = None,
        score_config: ScoringConfig | None = None,
    ):
        self.store = store
        self.meter = meter or DeterministicTokenMeter()
        self.resolver = ContextResolver(self.meter)
        self.score_config = score_config or ScoringConfig.exponential()
        self.engine = ScoreEngine(self.score_config)

    # -- permission / scope -------------------------------------------------
    def _guard(self, scope: ResolvedScope) -> None:
        if scope.project_id != self.store.project_id:
            raise KernelError(
                scope_mismatch(
                    f"scope project {scope.project_id} does not match store "
                    f"project {self.store.project_id}"
                )
            )
        if scope.store_id != self.store.store_id:
            raise KernelError(
                scope_mismatch(
                    f"scope store {scope.store_id} does not match store {self.store.store_id}"
                )
            )

    def _require_capability(self, scope: ResolvedScope, capability: str) -> None:
        self._guard(scope)
        if capability not in scope.capabilities:
            raise KernelError(permission_denied(f"capability {capability!r} is required"))

    # -- context ------------------------------------------------------------
    def resolve_context(
        self, request: ContextRequest, materials: Iterable[SourceMaterial], *,
        as_of_seq: int | None = None,
    ) -> ContextManifest:
        """Pure resolve; every selected exact revision is then verified."""
        manifest = self.resolver.resolve(request, materials)
        self.verify_manifest(manifest, as_of_seq=as_of_seq)
        return manifest

    def verify_manifest(self, manifest: ContextManifest, *, as_of_seq: int | None = None) -> None:
        """Every selected source_ref must exist with the recorded digest.

        AC33 + task acceptance #2: invalid revision or digest mismatch blocks.
        """
        for s in manifest.selections:
            row = self.store.get_revision(s.source_ref, as_of_seq=as_of_seq)
            if row is None:
                raise KernelError(
                    reference_not_found(
                        f"selected source {s.source_ref.object_type}/"
                        f"{s.source_ref.object_id}@{s.source_ref.revision_id} not found"
                    )
                )
            if s.content_digest and row["digest"] != s.content_digest:
                from ..contracts.errors import artifact_digest_mismatch

                raise KernelError(
                    artifact_digest_mismatch(
                        f"source {s.key} digest does not match stored revision"
                    )
                )

    # -- knowledge revisions --------------------------------------------------
    def record_knowledge(
        self,
        scope: ResolvedScope,
        revision: KnowledgeRevision,
        knowledge_id: str | None = None,
        idempotency_key: str | None = None,
    ) -> ObjectRef:
        self._guard(scope)
        object_id = knowledge_id or ("k-" + uuid.uuid4().hex)
        key = idempotency_key or _command_key("knowledge", object_id)
        result: dict[str, Any] = {}

        def _tx(h: Any) -> None:
            head = self.store.get_head(_KNOWLEDGE_TYPE, object_id, "current")
            if head is not None:
                result["ref"] = self._ref(object_id, head["revision_id"])
                result["duplicate"] = True
                return
            ref = h.records.append_revision(
                _KNOWLEDGE_TYPE, object_id, revision.to_dict(), _KNOWLEDGE_SCHEMA
            )
            h.records.publish_head(ref, "current", None)
            h.audit("knowledge.recorded", revision.to_dict(), "knowledge.v1", [ref.to_dict()])
            result["ref"] = ref
            result["duplicate"] = False

        self._execute(
            scope,
            key,
            {
                "command": "knowledge.record_use",
                "object_id": object_id,
                "payload": revision.to_dict(),
            },
            _tx,
        )
        if not result:
            head = self.store.get_head(_KNOWLEDGE_TYPE, object_id, "current")
            if head is not None:
                return self._ref(object_id, head["revision_id"])
        return result["ref"]

    def revise_knowledge(
        self, scope: ResolvedScope, knowledge_ref: ObjectRef, revision: KnowledgeRevision
    ) -> ObjectRef:
        """Append a new revision and CAS-publish the current head."""
        self._guard(scope)
        head = self.store.get_head(_KNOWLEDGE_TYPE, knowledge_ref.object_id, "current")
        if head is None:
            raise KernelError(
                reference_not_found(f"knowledge {knowledge_ref.object_id} does not exist")
            )
        expected = str(head["head_version"])
        result: dict[str, Any] = {}

        def _tx(h: Any) -> None:
            ref = h.records.append_revision(
                _KNOWLEDGE_TYPE,
                knowledge_ref.object_id,
                revision.to_dict(),
                _KNOWLEDGE_SCHEMA,
                parent_ref=knowledge_ref,
            )
            h.records.publish_head(ref, "current", expected)
            h.audit("knowledge.revised", revision.to_dict(), "knowledge.v1", [ref.to_dict()])
            result["ref"] = ref

        self._execute(
            scope,
            _command_key("revise", knowledge_ref.object_id),
            {
                "command": "knowledge.revise",
                "knowledge_ref": knowledge_ref.to_dict(),
                "payload": revision.to_dict(),
            },
            _tx,
        )
        if not result:
            head = self.store.get_head(_KNOWLEDGE_TYPE, knowledge_ref.object_id, "current")
            if head is not None:
                return self._ref(knowledge_ref.object_id, head["revision_id"])
        return result["ref"]

    def read_knowledge(self, object_id: str) -> dict[str, Any] | None:
        head = self.store.get_head(_KNOWLEDGE_TYPE, object_id, "current")
        if head is None:
            return None
        return self.store.get_revision(self._ref(object_id, head["revision_id"]))

    # -- use / outcome feedback ----------------------------------------------
    # Command-facing adapters for the frozen v1 payloads (command-catalog
    # entries knowledge.record_use / knowledge.record_outcome). They run under
    # the caller's CommandContext so the receipt ledger, idempotency key and
    # capability checks behave like every other machine command. The scope
    # level record_use / record_outcome API above stays for in-process callers.
    def record_use_command(
        self, ctx: CommandContext, payload: Mapping[str, Any]
    ) -> CommandReceipt:
        scope = ctx.scope
        self._guard(scope)
        knowledge_ref = self._project_ref(payload, "knowledge_ref", expected_type=_KNOWLEDGE_TYPE)
        context_ref = self._project_ref(payload, "context_ref")
        try:
            source_use_key = payload["source_use_key"]
            use_kind = payload["use_kind"]
        except KeyError as exc:
            raise KernelError(invalid_input("knowledge.record_use payload is incomplete")) from exc
        if self.store.get_revision(knowledge_ref) is None:
            raise KernelError(
                reference_not_found(
                    f"knowledge ref {knowledge_ref.object_id}@{knowledge_ref.revision_id} not found"
                )
            )
        event = UseEvent(
            source_use_key=source_use_key,
            use_kind=use_kind,
            knowledge_ref=knowledge_ref,
            project_id=scope.project_id,
            context_ref=context_ref,
        )
        return self._append_event_command(
            ctx,
            "knowledge.record_use",
            _USE_TYPE,
            _dedup_object_id("use", source_use_key),
            event.to_dict(),
            _USE_SCHEMA,
            "knowledge.use",
        )

    def record_outcome_command(
        self, ctx: CommandContext, payload: Mapping[str, Any]
    ) -> CommandReceipt:
        """Frozen v1 payload carries no outcome_kind on purpose.

        The catalog postcondition is "幂等评分反馈，不相信文本自评": the kind is
        derived from the verified result record, never from caller-supplied
        text. ``use_ref`` links back to the original use event so corrections
        stay traceable to the adopted use.
        """
        scope = ctx.scope
        self._guard(scope)
        use_ref = self._project_ref(payload, "use_ref", expected_type=_USE_TYPE)
        verified_ref = self._project_ref(payload, "verified_result_ref")
        try:
            source_outcome_key = payload["source_outcome_key"]
        except KeyError as exc:
            raise KernelError(invalid_input("knowledge.record_outcome payload is incomplete")) from exc
        use_row = self.store.get_revision(use_ref)
        if use_row is None:
            raise KernelError(
                reference_not_found(
                    f"use event {use_ref.object_id}@{use_ref.revision_id} not found"
                )
            )
        use_source_key = use_row["payload"].get("source_use_key", "")
        verified_row = self.store.get_revision(verified_ref)
        if verified_row is None:
            raise KernelError(
                reference_not_found(
                    f"verified result {verified_ref.object_id}@{verified_ref.revision_id} not found"
                )
            )
        outcome_kind = self._verified_outcome_kind(verified_row["payload"])
        event = OutcomeEvent(
            source_outcome_key=source_outcome_key,
            outcome_kind=outcome_kind,
            project_id=scope.project_id,
            use_source_key=use_source_key,
            verified_result_ref=verified_ref,
        )
        return self._append_event_command(
            ctx,
            "knowledge.record_outcome",
            _OUTCOME_TYPE,
            _dedup_object_id("outcome", source_outcome_key),
            event.to_dict(),
            _OUTCOME_SCHEMA,
            "knowledge.outcome",
        )

    # -- additive 1.1.0 write entries (backend-gaps G4) ----------------------
    # The read side (search/record_use/promote) was wired while no command
    # could ever create a knowledge object. These adapters close that broken
    # chain with the same UnitOfWork/CAS discipline as the other commands and
    # the additive `knowledge.write` capability (never part of frozen v1).

    def _revision_from_payload(self, raw: Any) -> KnowledgeRevision:
        if not isinstance(raw, Mapping):
            raise KernelError(invalid_input("knowledge revision must be an object"))
        unknown = set(raw) - {
            "scope",
            "title",
            "claim",
            "source_refs",
            "valid_conditions",
            "invalidated_by",
            "status",
            "sensitivity",
            "sharing_policy",
        }
        if unknown:
            raise KernelError(invalid_input(f"knowledge revision has unknown fields: {sorted(unknown)}"))
        try:
            revision = KnowledgeRevision(
                scope=raw.get("scope", "project"),
                title=raw.get("title", ""),
                claim=raw.get("claim", ""),
                source_refs=tuple(
                    ObjectRef.from_dict(item) for item in raw.get("source_refs", ())
                ),
                valid_conditions=tuple(raw.get("valid_conditions", ())),
                invalidated_by=tuple(raw.get("invalidated_by", ())),
                status=raw.get("status", "candidate"),
                sensitivity=raw.get("sensitivity", "internal"),
                sharing_policy=raw.get("sharing_policy", "project"),
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input(f"invalid knowledge revision: {exc}")) from exc
        for ref in revision.source_refs:
            if ref.project_id != self.store.project_id:
                raise KernelError(
                    scope_mismatch("knowledge source belongs to another project")
                )
            if self.store.get_revision(ref) is None:
                raise KernelError(
                    reference_not_found(
                        f"knowledge source {ref.object_type}/{ref.object_id}"
                        f"@{ref.revision_id} not found"
                    )
                )
        return revision

    def record_command(self, ctx: CommandContext, payload: Mapping[str, Any]) -> CommandReceipt:
        scope = ctx.scope
        self._require_capability(scope, "knowledge.write")
        if not isinstance(payload, Mapping) or set(payload) - {"knowledge_id", "revision"}:
            raise KernelError(
                invalid_input("knowledge.record payload allows only knowledge_id and revision")
            )
        knowledge_id = payload.get("knowledge_id")
        if knowledge_id is not None and not _valid_identifier(knowledge_id):
            raise KernelError(invalid_input("knowledge_id must be a Kernel identifier"))
        revision = self._revision_from_payload(payload.get("revision"))
        object_id = knowledge_id or ("k-" + uuid.uuid4().hex)
        body = revision.to_dict()

        def _tx(h: Any) -> None:
            head = self.store.get_head(_KNOWLEDGE_TYPE, object_id, "current")
            if head is not None:
                existing = ObjectRef(scope.project_id, _KNOWLEDGE_TYPE, object_id, head["revision_id"])
                if self.store.get_revision(existing)["payload"] != body:
                    raise KernelError(
                        invalid_input("knowledge id already exists with different content")
                    )
                h.outcome.object_refs = (existing,)
                return
            ref = h.records.append_revision(_KNOWLEDGE_TYPE, object_id, body, _KNOWLEDGE_SCHEMA)
            h.records.publish_head(ref, "current", None)
            h.audit("knowledge.recorded", body, "knowledge.v1", [ref.to_dict()])
            h.outcome.object_refs = (ref,)

        return UnitOfWork(self.store, ctx, "knowledge.record").execute(_tx)

    def revise_command(self, ctx: CommandContext, payload: Mapping[str, Any]) -> CommandReceipt:
        scope = ctx.scope
        self._require_capability(scope, "knowledge.write")
        if not isinstance(payload, Mapping) or set(payload) - {
            "knowledge_ref",
            "revision",
            "expected_head_version",
        }:
            raise KernelError(
                invalid_input(
                    "knowledge.revise payload allows only knowledge_ref, revision "
                    "and expected_head_version"
                )
            )
        knowledge_ref = self._project_ref(payload, "knowledge_ref", expected_type=_KNOWLEDGE_TYPE)
        revision = self._revision_from_payload(payload.get("revision"))
        head = self.store.get_head(_KNOWLEDGE_TYPE, knowledge_ref.object_id, "current")
        if head is None:
            raise KernelError(
                reference_not_found(f"knowledge {knowledge_ref.object_id} does not exist")
            )
        expected = str(head["head_version"])
        supplied = payload.get("expected_head_version")
        if supplied is not None and str(supplied) != expected:
            raise KernelError(
                stale_revision(
                    f"expected knowledge head {supplied}, actual {expected}"
                )
            )
        parent = ObjectRef(
            scope.project_id, _KNOWLEDGE_TYPE, knowledge_ref.object_id, head["revision_id"]
        )
        body = revision.to_dict()

        def _tx(h: Any) -> None:
            ref = h.records.append_revision(
                _KNOWLEDGE_TYPE, knowledge_ref.object_id, body, _KNOWLEDGE_SCHEMA, parent_ref=parent
            )
            h.records.publish_head(ref, "current", expected)
            h.audit("knowledge.revised", body, "knowledge.v1", [ref.to_dict()])
            h.outcome.object_refs = (ref,)

        return UnitOfWork(self.store, ctx, "knowledge.revise").execute(_tx)

    _OUTCOME_SUCCESS_STATUSES = frozenset(
        {"passed", "succeeded", "applied", "verified", "completed", "approved"}
    )
    _OUTCOME_FAILURE_STATUSES = frozenset({"failed", "rejected", "denied"})

    def _verified_outcome_kind(self, verified_payload: Mapping[str, Any]) -> str:
        status = verified_payload.get("status")
        if isinstance(status, str):
            if status in self._OUTCOME_SUCCESS_STATUSES:
                return "success"
            if status in self._OUTCOME_FAILURE_STATUSES:
                return "failure"
        raise KernelError(
            required_fact_unknown(
                "verified result carries no decidable status; outcome kind is "
                "never taken from caller text"
            )
        )

    def _project_ref(
        self, payload: Mapping[str, Any], field: str, *, expected_type: str | None = None
    ) -> ObjectRef | None:
        raw = payload.get(field)
        if raw is None:
            return None
        if not isinstance(raw, Mapping):
            raise KernelError(invalid_input(f"{field} must be an object reference"))
        if "store_id" in raw:
            # Frozen schema allows a shared_knowledge_ref here; this composition
            # root only holds the project store, so shared targets are explicit.
            raise KernelError(
                capability_unavailable(
                    "shared knowledge references are not writable from a project store"
                )
            )
        try:
            ref = ObjectRef.from_dict(raw)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input(f"{field} is not a valid object reference")) from exc
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch(f"{field} belongs to another project"))
        if expected_type is not None and ref.object_type != expected_type:
            raise KernelError(invalid_input(f"{field} must reference a {expected_type}"))
        return ref

    def _append_event_command(
        self,
        ctx: CommandContext,
        command: str,
        obj_type: str,
        object_id: str,
        event_payload: dict[str, Any],
        schema: str,
        audit_type: str,
    ) -> CommandReceipt:
        """Append one immutable feedback event under the caller's command context."""
        def _tx(h: Any) -> None:
            head = self.store.get_head(obj_type, object_id, "current")
            if head is not None:
                h.outcome.object_refs = (
                    ObjectRef(self.store.project_id, obj_type, object_id, head["revision_id"]),
                )
                return
            ref = h.records.append_revision(obj_type, object_id, event_payload, schema)
            h.records.publish_head(ref, "current", None)
            h.outcome.object_refs = (ref,)
            h.audit(audit_type, event_payload, "knowledge.v1", [ref.to_dict()])

        return UnitOfWork(self.store, ctx, command).execute(_tx)

    def record_use(
        self,
        scope: ResolvedScope,
        knowledge_ref: ObjectRef,
        source_use_key: str,
        use_kind: str,
        context_ref: ObjectRef | None = None,
    ) -> FeedbackReceipt:
        self._guard(scope)
        if self.store.get_revision(knowledge_ref) is None:
            raise KernelError(
                reference_not_found(
                    f"knowledge ref {knowledge_ref.object_id}@{knowledge_ref.revision_id} not found"
                )
            )
        event = UseEvent(
            source_use_key=source_use_key,
            use_kind=use_kind,
            knowledge_ref=knowledge_ref,
            project_id=scope.project_id,
            context_ref=context_ref,
        )
        dup = self._append_unique(
            scope,
            _USE_TYPE,
            _dedup_object_id("use", source_use_key),
            event.to_dict(),
            _USE_SCHEMA,
            {"command": "knowledge.record_use", "source_use_key": source_use_key},
            "knowledge.use",
        )
        return self._feedback(source_use_key, dup)

    def record_outcome(
        self,
        scope: ResolvedScope,
        source_outcome_key: str,
        outcome_kind: str,
        use_source_key: str = "",
        verified_result_ref: ObjectRef | None = None,
    ) -> FeedbackReceipt:
        self._guard(scope)
        event = OutcomeEvent(
            source_outcome_key=source_outcome_key,
            outcome_kind=outcome_kind,
            project_id=scope.project_id,
            use_source_key=use_source_key,
            verified_result_ref=verified_result_ref,
        )
        dup = self._append_unique(
            scope,
            _OUTCOME_TYPE,
            _dedup_object_id("outcome", source_outcome_key),
            event.to_dict(),
            _OUTCOME_SCHEMA,
            {"command": "knowledge.record_outcome", "source_outcome_key": source_outcome_key},
            "knowledge.outcome",
        )
        return self._feedback(source_outcome_key, dup)

    # -- promotion -----------------------------------------------------------
    def promote(
        self,
        scope: ResolvedScope,
        knowledge_ref: ObjectRef,
        reviewed_scope: str,
        human_decision_ref: ObjectRef,
        shared_sink: Any = None,
    ) -> PromotionTask:
        """Explicit human-reviewed promotion to the shared scope.

        Requires `knowledge.share`. The source project record is never deleted;
        the shared copy is verified by digest before the promotion is marked
        completed (design 05 §1). `shared_sink` writes into the shared store and
        returns a dict {"store_id","object_id","revision_id","digest"}.
        """
        self._require_capability(scope, "knowledge.share")
        self._guard_ref(knowledge_ref, "knowledge")
        self._guard_ref(human_decision_ref, "decision")
        if reviewed_scope != "shared":
            raise KernelError(invalid_input("knowledge promotion target must be shared"))
        row = self.store.get_revision(knowledge_ref)
        if row is None:
            raise KernelError(
                reference_not_found(
                    f"knowledge {knowledge_ref.object_id}@{knowledge_ref.revision_id} not found"
                )
            )
        target_store_id = self._verify_promotion_decision(knowledge_ref, row, human_decision_ref)

        object_id = self.promotion_object_id(knowledge_ref, human_decision_ref)
        operation_id = (
            "knowledge-share-"
            + sha256_digest(
                {
                    "project_id": self.store.project_id,
                    "store_id": self.store.store_id,
                    "promotion_id": object_id,
                    "digest": row["digest"],
                }
            )[:32]
        )
        input_payload = {
            "command": "knowledge.promote",
            "knowledge_ref": knowledge_ref.to_dict(),
            "human_decision_ref": human_decision_ref.to_dict(),
            "reviewed_scope": reviewed_scope,
            "digest": row["digest"],
            "operation_id": operation_id,
        }
        key = _command_key("promote", object_id)
        current = self._promotion_task(object_id)
        if current is None:
            initial = PromotionTask(
                knowledge_ref=knowledge_ref,
                reviewed_scope=reviewed_scope,
                human_decision_ref=human_decision_ref,
                target_store_id=target_store_id,
                state="pending",
                operation_id=operation_id,
            )

            def claim(h: Any) -> None:
                existing = self.store.get_head(_PROMOTION_TYPE, object_id, "current")
                if existing is not None:
                    saved = self._promotion_task(object_id)
                    if saved is None or saved.operation_id != operation_id:
                        raise KernelError(
                            invalid_input("promotion claim differs from its persisted input")
                        )
                    return
                ref = h.records.append_revision(
                    _PROMOTION_TYPE, object_id, initial.to_dict(), _PROMOTION_SCHEMA
                )
                h.records.publish_head(ref, "current", None)
                h.outcome.object_refs = (ref,)
                h.outcome.operation_id = operation_id
                h.audit(
                    "knowledge.promotion_claimed",
                    initial.to_dict(),
                    _PROMOTION_SCHEMA,
                    [ref.to_dict()],
                )

            self._execute(scope, key, input_payload, claim)
            current = self._promotion_task(object_id)
            if current is None:
                raise KernelError(scope_mismatch("promotion claim was not persisted"))
        elif current.operation_id != operation_id:
            raise KernelError(invalid_input("promotion claim differs from its persisted input"))

        # A persisted claim is never permission to repeat an external write. Replays
        # can only ask the same sink to observe the original operation identity.
        if current.state in {"completed", "failed"}:
            return current
        if shared_sink is None:
            return current
        if current.state == "pending":
            # A sink must declare its identity explicitly. Falling back to the
            # claimed target would allow an unbound provider to receive bytes.
            sink_store_id = getattr(shared_sink, "store_id", None)
            if not isinstance(sink_store_id, str) or not sink_store_id:
                return current
            if sink_store_id != current.target_store_id:
                return current
            current, started = self._start_promotion(scope, object_id, current)
        else:
            started = False
        try:
            if started:
                effect_ref = shared_sink.write(row["digest"], row["payload"], operation_id)
            else:
                observe = getattr(shared_sink, "inspect", None)
                if observe is None:
                    return current
                effect_ref = observe(operation_id)
        except Exception:
            return self._settle_promotion(scope, object_id, current, "unknown", None)

        if effect_ref is None:
            return self._settle_promotion(scope, object_id, current, "unknown", None)
        if not isinstance(effect_ref, Mapping):
            return self._settle_promotion(scope, object_id, current, "unknown", None)
        observed = dict(effect_ref)
        effect_store_id = observed.get("store_id")
        effect_object_id = observed.get("object_id")
        effect_revision_id = observed.get("revision_id")
        effect_digest = observed.get("digest")
        if (
            not _valid_identifier(effect_store_id)
            or not _valid_identifier(effect_object_id)
            or not _valid_identifier(effect_revision_id)
            or not _valid_digest(effect_digest)
            or ("operation_id" in observed and observed.get("operation_id") != operation_id)
        ):
            return self._settle_promotion(scope, object_id, current, "unknown", observed)
        if effect_store_id != current.target_store_id:
            return self._settle_promotion(scope, object_id, current, "failed", observed)
        if effect_digest != row["digest"]:
            return self._settle_promotion(scope, object_id, current, "failed", observed)
        return self._settle_promotion(scope, object_id, current, "applied", observed)

    @staticmethod
    def promotion_object_id(knowledge_ref: ObjectRef, human_decision_ref: ObjectRef) -> str:
        return (
            "promo-"
            + sha256_digest(
                {
                    "knowledge_ref": knowledge_ref.to_dict(),
                    "human_decision_ref": human_decision_ref.to_dict(),
                }
            )[:24]
        )

    def promotion_ref(
        self, knowledge_ref: ObjectRef, human_decision_ref: ObjectRef
    ) -> ObjectRef | None:
        object_id = self.promotion_object_id(knowledge_ref, human_decision_ref)
        head = self.store.get_head(_PROMOTION_TYPE, object_id, "current")
        if head is None:
            return None
        return ObjectRef(self.store.project_id, _PROMOTION_TYPE, object_id, head["revision_id"])

    def promotion_receipt(self, ctx: CommandContext, task: PromotionTask) -> CommandReceipt:
        """Project the durable promotion claim as the command's standard receipt."""
        ref = self.promotion_ref(task.knowledge_ref, task.human_decision_ref)
        if ref is None:
            raise KernelError(scope_mismatch("promotion claim was not persisted"))
        row = self.store.get_revision(ref)
        if row is None:
            raise KernelError(scope_mismatch("promotion receipt revision is unavailable"))
        return CommandReceipt(
            command_id=ctx.command_id,
            idempotency_key=ctx.idempotency_key,
            command="knowledge.promote",
            status="accepted",
            commit_seq=str(row["commit_seq"]),
            event_cursor=Cursor(str(row["commit_seq"]), 0),
            object_refs=(ref,),
            receipt_domain="project",
            store_id=self.store.store_id,
            operation_id=task.operation_id,
        )

    def _guard_ref(self, ref: ObjectRef, object_type: str) -> None:
        if ref.project_id != self.store.project_id or ref.object_type != object_type:
            raise KernelError(
                scope_mismatch(
                    f"{object_type} reference must belong to the current project and object type"
                )
            )

    def _verify_promotion_decision(
        self, knowledge_ref: ObjectRef, knowledge_row: dict[str, Any], decision_ref: ObjectRef
    ) -> str:
        decision = self.store.get_revision(decision_ref)
        if decision is None:
            raise KernelError(reference_not_found("promotion decision revision not found"))
        body = decision["payload"]
        if body.get("is_human") is not True:
            raise KernelError(human_identity_unavailable())
        if (
            decision.get("payload_schema") != "p04.decision.v1"
            or body.get("subject_kind") != "knowledge_promotion"
            or body.get("action") != "knowledge.promote"
            or body.get("decision") != "approved"
            or body.get("target_scope") != "shared"
            or body.get("subject_ref") != knowledge_ref.to_dict()
        ):
            raise KernelError(invalid_input("decision does not authorize this knowledge promotion"))
        head = self.store.get_head("decision", decision_ref.object_id, "current")
        if head is None or head["revision_id"] != decision_ref.revision_id:
            raise KernelError(invalid_input("promotion decision is no longer current"))
        if body.get("subject_digest") != knowledge_row["digest"]:
            raise KernelError(
                artifact_digest_mismatch("promotion decision does not bind this knowledge revision")
            )
        target_ref = body.get("target_ref")
        if not isinstance(target_ref, dict):
            raise KernelError(invalid_input("promotion decision has no target description"))
        try:
            parsed_target = ObjectRef.from_dict(target_ref)
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(
                invalid_input("promotion decision target reference is invalid")
            ) from exc
        self._guard_ref(parsed_target, "knowledge_target")
        target_row = self.store.get_revision(parsed_target)
        if target_row is None:
            raise KernelError(reference_not_found("promotion target description not found"))
        target = target_row["payload"]
        if (
            target.get("target_scope") != "shared"
            or not isinstance(target.get("store_id"), str)
            or not target.get("store_id")
            or target.get("store_id") == self.store.store_id
        ):
            raise KernelError(
                invalid_input("promotion target must identify a distinct shared store")
            )
        return target["store_id"]

    def _start_promotion(
        self, scope: ResolvedScope, object_id: str, current: PromotionTask
    ) -> tuple[PromotionTask, bool]:
        result: dict[str, Any] = {"started": False}

        def start(h: Any) -> None:
            latest = self._promotion_task(object_id)
            if latest is None or latest.operation_id != current.operation_id:
                raise KernelError(
                    scope_mismatch("promotion claim differs from its persisted operation")
                )
            if latest.state != "pending":
                result["task"] = latest
                return
            updated = PromotionTask(
                knowledge_ref=latest.knowledge_ref,
                reviewed_scope=latest.reviewed_scope,
                human_decision_ref=latest.human_decision_ref,
                target_store_id=latest.target_store_id,
                state="applying",
                operation_id=latest.operation_id,
                effect_status="applying",
            )
            head = self.store.get_head(_PROMOTION_TYPE, object_id, "current")
            ref = h.records.append_revision(
                _PROMOTION_TYPE,
                object_id,
                updated.to_dict(),
                _PROMOTION_SCHEMA,
                parent_ref=ObjectRef(
                    self.store.project_id, _PROMOTION_TYPE, object_id, head["revision_id"]
                ),
            )
            h.records.publish_head(ref, "current", str(head["head_version"]))
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = latest.operation_id
            h.audit(
                "knowledge.promotion_apply_started",
                updated.to_dict(),
                _PROMOTION_SCHEMA,
                [ref.to_dict()],
            )
            result["task"] = updated
            result["started"] = True

        self._execute(
            scope,
            "promotion-start-" + current.operation_id,
            {"command": "knowledge.promote.start", "operation_id": current.operation_id},
            start,
        )
        task = result.get("task") or self._promotion_task(object_id) or current
        return task, bool(result["started"])

    def _promotion_task(self, object_id: str) -> PromotionTask | None:
        head = self.store.get_head(_PROMOTION_TYPE, object_id, "current")
        if head is None:
            return None
        ref = ObjectRef(self.store.project_id, _PROMOTION_TYPE, object_id, head["revision_id"])
        row = self.store.get_revision(ref)
        return PromotionTask.from_dict(row["payload"]) if row is not None else None

    def _settle_promotion(
        self,
        scope: ResolvedScope,
        object_id: str,
        current: PromotionTask,
        effect_status: str,
        shared_ref: dict[str, Any] | None,
    ) -> PromotionTask:
        state = {"applied": "completed", "failed": "failed", "unknown": "unknown"}[effect_status]
        updated = PromotionTask(
            knowledge_ref=current.knowledge_ref,
            reviewed_scope=current.reviewed_scope,
            human_decision_ref=current.human_decision_ref,
            # The target is fixed by the verified human decision. Effect output
            # is an observation and cannot rewrite that claimed identity.
            target_store_id=current.target_store_id,
            state=state,
            operation_id=current.operation_id,
            effect_status=effect_status,
            shared_ref=shared_ref,
        )
        digest = sha256_digest(
            {
                "operation_id": current.operation_id,
                "effect_status": effect_status,
                "shared_ref": shared_ref,
            }
        )
        key = "promotion-settle-" + digest[:40]

        def settle(h: Any) -> None:
            latest = self._promotion_task(object_id)
            if latest is None:
                raise KernelError(scope_mismatch("promotion claim disappeared before observation"))
            if latest.state in {"completed", "failed"}:
                return
            head = self.store.get_head(_PROMOTION_TYPE, object_id, "current")
            ref = h.records.append_revision(
                _PROMOTION_TYPE,
                object_id,
                updated.to_dict(),
                _PROMOTION_SCHEMA,
                parent_ref=ObjectRef(
                    self.store.project_id, _PROMOTION_TYPE, object_id, head["revision_id"]
                ),
            )
            h.records.publish_head(ref, "current", str(head["head_version"]))
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = current.operation_id
            h.audit(
                "knowledge.promotion_observed",
                updated.to_dict(),
                _PROMOTION_SCHEMA,
                [ref.to_dict()],
            )

        self._execute(
            scope,
            key,
            {
                "command": "knowledge.promote.observe",
                "operation_id": current.operation_id,
                "effect_status": effect_status,
                "shared_ref": shared_ref,
            },
            settle,
        )
        result = self._promotion_task(object_id)
        return result if result is not None else current

    # -- scoring -------------------------------------------------------------
    def score(self) -> ScoreRecord:
        uses = [UseEvent.from_dict(e["payload"]) for e in self._list_events(_USE_TYPE)]
        outcomes = [OutcomeEvent.from_dict(e["payload"]) for e in self._list_events(_OUTCOME_TYPE)]
        return self.engine.score(uses, outcomes)

    # -- internals -----------------------------------------------------------
    def _ref(self, object_id: str, revision_id: str) -> ObjectRef:
        return ObjectRef(self.store.project_id, _KNOWLEDGE_TYPE, object_id, revision_id)

    def _execute(
        self, scope: ResolvedScope, key: str, input_payload: dict[str, Any], callback: Any
    ) -> None:
        ctx = CommandContext(
            scope=scope,
            command_id="cmd-" + uuid.uuid4().hex,
            idempotency_key=key,
            input_hash=sha256_digest(input_payload),
        )
        receipt = UnitOfWork(
            self.store, ctx, input_payload.get("command", "knowledge.command")
        ).execute(callback)
        if receipt.status == "rejected" and receipt.error is not None:
            raise KernelError(receipt.error)
        return receipt

    def _append_unique(
        self,
        scope: ResolvedScope,
        obj_type: str,
        object_id: str,
        payload: dict[str, Any],
        schema: str,
        input_payload: dict[str, Any],
        audit_type: str,
    ) -> bool:
        """Append one immutable event; returns True when it was a duplicate."""
        if self.store.get_head(obj_type, object_id, "current") is not None:
            return True
        result: dict[str, Any] = {"duplicate": False}

        def _tx(h: Any) -> None:
            head = self.store.get_head(obj_type, object_id, "current")
            if head is not None:
                result["duplicate"] = True
                result["ref"] = ObjectRef(
                    self.store.project_id, obj_type, object_id, head["revision_id"]
                )
                return
            ref = h.records.append_revision(obj_type, object_id, payload, schema)
            h.records.publish_head(ref, "current", None)
            h.audit(audit_type, payload, "knowledge.v1", [ref.to_dict()])
            result["ref"] = ref

        self._execute(scope, _command_key(obj_type, object_id), input_payload, _tx)
        if not result:
            # command-level idempotent replay: callback did not run again
            return self.store.get_head(obj_type, object_id, "current") is not None
        return result["duplicate"]

    def _feedback(self, event_key: str, duplicate: bool) -> FeedbackReceipt:
        score = self.score()
        return FeedbackReceipt(
            event_key=event_key,
            score_version=self.score_config.score_version,
            new_score=score.score,
            causal_refs=score.causal_refs,
            duplicate=duplicate,
        )

    def _list_events(self, obj_type: str) -> list[dict[str, Any]]:
        return self.store.revision_payloads(obj_type)


class FeedbackConsumer:
    """Optional consumer of knowledge feedback events.

    Disabling never deletes records (they are immutable revisions); re-enabling
    replays idempotently - the score is always rebuilt from the full append-only
    ledger, so duplicate event keys never double-count and a restarted consumer
    reproduces the same score (AC34 / task acceptance #4).
    """

    def __init__(self, service: KnowledgeService, name: str):
        self.service = service
        self.name = name
        self.disabled = False
        self.seen_keys: set[str] = set()
        self._uses: list[UseEvent] = []
        self._outcomes: list[OutcomeEvent] = []
        self.score_record: ScoreRecord | None = None

    # -- lifecycle -----------------------------------------------------------
    def disable(self) -> None:
        self.disabled = True
        self._save_checkpoint()

    def enable(self) -> None:
        self.disabled = False

    def consume(self) -> list[dict[str, Any]]:
        if self.disabled:
            return []
        applied: list[dict[str, Any]] = []
        self._uses = []
        self._outcomes = []
        max_seq = 0
        for ev in self.service._list_events(_USE_TYPE):
            key = ev["payload"]["source_use_key"]
            max_seq = max(max_seq, ev["commit_seq"])
            if key not in self.seen_keys:
                self.seen_keys.add(key)
                applied.append({"type": "use", "key": key, "seq": ev["commit_seq"]})
            self._uses.append(UseEvent.from_dict(ev["payload"]))
        for ev in self.service._list_events(_OUTCOME_TYPE):
            key = ev["payload"]["source_outcome_key"]
            max_seq = max(max_seq, ev["commit_seq"])
            if key not in self.seen_keys:
                self.seen_keys.add(key)
                applied.append({"type": "outcome", "key": key, "seq": ev["commit_seq"]})
            self._outcomes.append(OutcomeEvent.from_dict(ev["payload"]))
        self.score_record = self.service.engine.score(self._uses, self._outcomes)
        if applied:
            self._save_checkpoint(max_seq)
        return applied

    # -- checkpoint (typed, append-only; never deletes) ------------------------
    def _checkpoint_id(self) -> str:
        return f"ckpt-{sha256_digest({'consumer': self.name})[:32]}"

    def _save_checkpoint(self, last_seq: int = 0) -> None:
        payload = {
            "consumer": self.name,
            "last_commit_seq": last_seq,
            "disabled": self.disabled,
            "event_count": len(self.seen_keys),
        }
        object_id = self._checkpoint_id()
        head = self.service.store.get_head(_CHECKPOINT_TYPE, object_id, "current")
        expected = None if head is None else str(head["head_version"])
        key = _command_key(_CHECKPOINT_TYPE, f"{object_id}-{sha256_digest(payload)[:24]}")

        def _tx(h: Any) -> None:
            ref = h.records.append_revision(
                _CHECKPOINT_TYPE, object_id, payload, _CHECKPOINT_SCHEMA
            )
            h.records.publish_head(ref, "current", expected)

        self.service._execute(
            self._scope(),
            key,
            {"command": "knowledge.checkpoint", "consumer": self.name, "payload": payload},
            _tx,
        )

    def _scope(self) -> ResolvedScope:
        return ResolvedScope(
            project_id=self.service.store.project_id,
            store_id=self.service.store.store_id,
            principal_id="system.ingest",
            capabilities=frozenset({"system.ingest"}),
            mode="test",
        )
