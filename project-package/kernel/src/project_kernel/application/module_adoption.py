"""模块级收敛：proposal → 人审 approval → adopt（fix-plan R3）。

"过程留存 ≠ 正式采用"在模块级成立：模块候选（R1 身份 + R4 判据）经过
显式 proposal、绑定 snapshot digest 的人类审批、以及具备五条拒绝路径的
adopt 之后，才把采用结果写回 module 对象。

与执行流采用（``execution_flow/candidates.py::adopt``）的关系（P6 词表冲突
的处理）：这是**同一收敛机制的两个对象域**。执行流链路与 delivery/attempt
工件（attempt、checker receipt、delivery snapshot、delivery apply）焊死，
模块候选包没有这些工件，因此本服务以独立的 ``module_adoption*`` 对象类型
实现同一纪律——五条拒绝路径逐条对应：陈旧 head 拒绝、snapshot 被换拒绝、
approval 非 pending 拒绝、重复 adopt 拒绝、批准前复查发现变化拒绝；外加
非人类调用拒绝。对外文档统一称"模块收敛"；既有 ``execution_flow_adoption*``
对象类型名保持不动。状态机复用 ``domain.flow.approval_transition``，与
delivery 审批同一状态语义；本服务不生产人类身份证明（``is_human`` 由可信
入口注入），测试用 test-only 可信操作员夹具，不产生产 human proof。

不做：不自动晋升；不让机器自批准；不绕过 approval 直达采用；不新增
delivery apply（模块采用没有外部写效果，"正式采用"是 Store 内的记录）。
"""

from __future__ import annotations

from pathlib import Path
from typing import Any, Mapping

from ..contracts import ApprovalStatus, sha256_digest
from ..contracts.dto import CommandContext, ExpectedHead, ObjectRef
from ..contracts.enums import ErrorCategory
from ..contracts.errors import (
    KernelError,
    approval_invalid,
    capability_unavailable,
    invalid_input,
    permission_denied,
    required_fact_unknown,
    stale_revision,
)
from ..data.store.uow import UnitOfWork
from ..domain import flow
from .attempt.service import _scope_snapshot
from .module_decoupling import FAIL, PENDING_RULE, assess_module_decoupling, assessment_digest
from .security import require_scope

PROPOSAL_SCHEMA = "module.adoption.v0.1.0"
PROPOSAL = "module_adoption_proposal"
ADOPTION = "module_adoption"
APPROVAL = "module_adoption_approval"


class ModuleAdoptionService:
    """Module-level convergence: propose / adopt with the adoption invariants."""

    def __init__(
        self, store, *, trusted_human_principals=(), assessment_repo_root: str | Path | None = None
    ):
        self.store = store
        self.trusted_human_principals = frozenset(trusted_human_principals)
        self.assessment_repo_root = (
            Path(assessment_repo_root).resolve() if assessment_repo_root is not None else None
        )

    # -- helpers -----------------------------------------------------------
    @staticmethod
    def _shape(payload, required):
        if not isinstance(payload, Mapping) or set(payload) != set(required):
            raise KernelError(invalid_input("invalid module adoption command shape"))

    def _exact_current(self, object_type: str, object_id: str) -> tuple[ExpectedHead, dict[str, Any]]:
        head = self.store.get_head(object_type, object_id, "current")
        if head is None:
            raise KernelError(stale_revision(f"{object_type}/{object_id} is not current"))
        ref = ObjectRef(self.store.project_id, object_type, object_id, head["revision_id"])
        row = self.store.get_revision(ref)
        if row is None:
            raise KernelError(stale_revision(f"{object_type}/{object_id} revision is unavailable"))
        return ExpectedHead(ref, "current", str(head["head_version"])), row

    @staticmethod
    def _heads(ctx: CommandContext, *heads: ExpectedHead) -> None:
        """Require a matching CAS guard for each current head read in the transaction."""
        expected = {(h.object_ref.object_type, h.object_ref.object_id): h for h in ctx.expected_heads}
        for head in heads:
            ref = head.object_ref
            if expected.get((ref.object_type, ref.object_id)) != head:
                raise KernelError(stale_revision("module adoption requires matching expected current heads"))

    def _require_current(self, expected: ExpectedHead, message: str) -> dict[str, Any]:
        ref = expected.object_ref
        current, row = self._exact_current(ref.object_type, ref.object_id)
        if current != expected:
            raise KernelError(stale_revision(message))
        return row

    @staticmethod
    def _verify_pending_approval_binding(
        proposal: Mapping[str, Any],
        approval_ref: ObjectRef,
        approval: Mapping[str, Any],
    ) -> None:
        """Rejection path 3: approval must belong to the proposal, be pending, unapplied, and match snapshot digest."""
        pending_ref = ObjectRef.from_dict(proposal["approval_ref"])
        if pending_ref.object_id != approval_ref.object_id:
            raise KernelError(invalid_input("proposal is bound to another approval"))
        if (
            approval.get("status") != ApprovalStatus.PENDING.value
            or approval.get("apply_started")
            or approval.get("operation_id")
            or approval.get("snapshot_digest") != proposal["snapshot_digest"]
        ):
            raise KernelError(approval_invalid("module adoption needs the pending approval for this snapshot"))
        if pending_ref != approval_ref:
            raise KernelError(stale_revision("the proposal's pending approval revision changed"))

    def _snapshot_digest(self, module_ref: ObjectRef, module_row: Mapping[str, Any], assessment: Mapping[str, Any]) -> str:
        return sha256_digest(
            {
                "module_ref": module_ref.to_dict(),
                "identity_digest": module_row["digest"],
                "assessment_digest": assessment_digest(assessment),
            }
        )

    def _human(self, ctx: CommandContext) -> None:
        require_scope(self.store, ctx.scope, "approval.decide")
        if ctx.scope.principal_id not in self.trusted_human_principals:
            raise KernelError(permission_denied("configured trusted human principal required"))

    def _assessment(self, payload: Mapping[str, Any]) -> dict[str, Any]:
        assessment = payload.get("assessment")
        if not isinstance(assessment, Mapping) or assessment.get("module_id") != payload["module_id"]:
            raise KernelError(invalid_input("assessment does not belong to this module"))
        if assessment.get("schema_version") != "module.decoupling.v0.1.0":
            raise KernelError(invalid_input("assessment schema is not module.decoupling.v0.1.0"))
        if payload.get("assessment_digest") != assessment_digest(assessment):
            raise KernelError(invalid_input("assessment digest differs from the supplied assessment"))
        status = assessment.get("status")
        if status == FAIL or status == "incompatible":
            raise KernelError(invalid_input("decoupling assessment is incompatible; adoption refused"))
        if status not in (PENDING_RULE, "consistent", "unknown"):
            raise KernelError(invalid_input("assessment status is not recognisable"))
        return dict(assessment)

    # -- propose -----------------------------------------------------------
    def propose(self, ctx: CommandContext, payload: Mapping[str, Any]) -> Any:
        require_scope(self.store, ctx.scope, "module.propose")
        self._shape(payload, ("proposal_id", "module_id", "assessment", "assessment_digest", "reason"))
        assessment = self._assessment(payload)
        approval_id = "mappr-" + sha256_digest(payload["proposal_id"])[:24]

        def write(h):
            if self.store.get_head(PROPOSAL, payload["proposal_id"], "current") is not None:
                raise KernelError(invalid_input("proposal id already exists"))
            module_head, module_row = self._exact_current("module", payload["module_id"])
            module_ref = module_head.object_ref
            snapshot_digest = self._snapshot_digest(module_ref, module_row, assessment)
            approval_body = {
                "schema_version": PROPOSAL_SCHEMA,
                "approval_id": approval_id,
                "approval_kind": "module",
                "status": ApprovalStatus.PENDING.value,
                "proposal_id": payload["proposal_id"],
                "module_ref": module_ref.to_dict(),
                "snapshot_digest": snapshot_digest,
                "proposed_by": ctx.scope.principal_id,
                "apply_started": None,
                "operation_id": None,
            }
            approval_ref = h.records.append_revision(APPROVAL, approval_id, approval_body, PROPOSAL_SCHEMA)
            h.records.publish_head(approval_ref, "current", "0")
            proposal_body = {
                "schema_version": PROPOSAL_SCHEMA,
                "proposal_id": payload["proposal_id"],
                "module_ref": module_ref.to_dict(),
                "module_head_version": module_head.expected_head_version,
                "assessment": assessment,
                "assessment_digest": assessment_digest(assessment),
                "snapshot_digest": snapshot_digest,
                "approval_ref": approval_ref.to_dict(),
                "status": "proposed",
                "proposed_by": ctx.scope.principal_id,
                "reason": payload["reason"],
            }
            proposal_ref = h.records.append_revision(PROPOSAL, payload["proposal_id"], proposal_body, PROPOSAL_SCHEMA)
            h.records.publish_head(proposal_ref, "current", "0")
            h.outcome.object_refs = (proposal_ref, approval_ref)
            h.audit("module.proposed", object_refs=[proposal_ref.to_dict(), approval_ref.to_dict()])

        return UnitOfWork(self.store, ctx, "module.propose").execute(write)

    # -- adopt -------------------------------------------------------------
    def adopt(self, ctx: CommandContext, payload: Mapping[str, Any]) -> Any:
        self._human(ctx)
        self._shape(payload, ("proposal_ref", "approval_ref"))
        proposal_ref = ObjectRef.from_dict(payload["proposal_ref"])
        approval_ref = ObjectRef.from_dict(payload["approval_ref"])
        adoption_id = "adopt-module-" + sha256_digest(payload["proposal_ref"])[:24]
        prepared: dict[str, Any] = {}

        def write(h):
            proposal_head, proposal_row = self._exact_current(PROPOSAL, proposal_ref.object_id)
            proposal = proposal_row["payload"]
            # Rejection path 4: one adoption intent per proposal, ever. Checked
            # before the snapshot recheck so an already-adopted proposal reports
            # the specific state instead of a stale-snapshot error.
            if self.store.get_head(ADOPTION, adoption_id, "current") is not None:
                raise KernelError(invalid_input("proposal already has an adoption intent; reconcile its original operation"))
            approval_head, approval_row = self._exact_current(APPROVAL, approval_ref.object_id)
            if proposal_head.object_ref != proposal_ref or approval_head.object_ref != approval_ref:
                raise KernelError(stale_revision("module adoption requires matching expected current heads"))
            module_ref = ObjectRef.from_dict(proposal["module_ref"])
            module_head, module_row = self._exact_current("module", module_ref.object_id)
            self._heads(ctx, proposal_head, approval_head, module_head)
            # Rejection path 2: the reviewed snapshot must still be the live one.
            recomputed = self._snapshot_digest(module_ref, module_row, proposal["assessment"])
            if (
                module_head.object_ref != module_ref
                or module_head.expected_head_version != proposal.get("module_head_version")
                or proposal["snapshot_digest"] != recomputed
            ):
                raise KernelError(stale_revision("module snapshot differs from the reviewed proposal"))
            self._verify_pending_approval_binding(proposal, approval_ref, approval_row["payload"])
            if self.assessment_repo_root is None:
                raise KernelError(capability_unavailable("trusted module assessment source is not configured"))
            body = {
                "schema_version": PROPOSAL_SCHEMA,
                "adoption_id": adoption_id,
                "adoption_kind": "module",
                "status": "intent",
                "proposal_ref": payload["proposal_ref"],
                "approval_ref": payload["approval_ref"],
                "module_ref": proposal["module_ref"],
                "snapshot_digest": proposal["snapshot_digest"],
                "human_principal": ctx.scope.principal_id,
            }
            ref = h.records.append_revision(ADOPTION, adoption_id, body, PROPOSAL_SCHEMA)
            published = h.records.publish_head(ref, "current", "0")
            h.outcome.object_refs = (ref,)
            h.audit("module.adoption_intent", object_refs=[ref.to_dict()])
            prepared.update(
                proposal=proposal,
                proposal_head=proposal_head,
                approval_head=approval_head,
                intent_head=ExpectedHead(ref, "current", str(published.head_version)),
                module_ref=proposal["module_ref"],
                snapshot_digest=proposal["snapshot_digest"],
                adoption_id=adoption_id,
                proposal_ref=payload["proposal_ref"],
                approval_ref=payload["approval_ref"],
            )

        bound_ctx = CommandContext(
            ctx.scope,
            ctx.command_id,
            ctx.idempotency_key,
            sha256_digest(
                {
                    "command": "module.adopt",
                    "payload": payload,
                    "scope": _scope_snapshot(ctx.scope),
                    "expected_heads": [h.to_dict() for h in ctx.expected_heads],
                }
            ),
            ctx.expected_heads,
        )
        receipt = UnitOfWork(self.store, bound_ctx, "module.adopt").execute(write)
        if not prepared:
            # Replay (idempotent key reuse) or a rejected receipt: nothing to drive.
            return receipt
        self._approve_and_finalize(ctx, prepared)
        return receipt

    def _approve_and_finalize(self, ctx: CommandContext, prepared: Mapping[str, Any]) -> None:
        decision = error_type = error_code = None
        settled_status = "unknown"
        try:
            approved_head = self._approve(ctx, prepared)
            decision = ApprovalStatus.APPROVED.value
            self._finalize(ctx, {**prepared, "approved_head": approved_head})
            settled_status = "adopted"
        except KernelError as exc:
            error_type = type(exc).__name__
            error_code = exc.error.code
            if not exc.error.retryable and exc.error.category != ErrorCategory.UNKNOWN.value:
                settled_status = "blocked"
        except Exception as exc:  # noqa: BLE001 - recorded, then surfaced via status
            error_type = type(exc).__name__
        self._settle(ctx, prepared, settled_status, decision, error_type, error_code)

    def _approve(self, ctx: CommandContext, prepared: Mapping[str, Any]) -> ExpectedHead:
        """Reuse the delivery approval state machine for the module approval."""
        pending_head = prepared["approval_head"]
        approval_id = pending_head.object_ref.object_id
        approved_head = None

        def write(h):
            nonlocal approved_head
            row = self._require_current(pending_head, "pending approval changed before the decision")
            approval = row["payload"]
            self._verify_pending_approval_binding(prepared["proposal"], pending_head.object_ref, approval)
            transition = flow.approval_transition(
                approval.get("status"), "approved", is_human=True, snapshot_eligible=True
            )
            if isinstance(transition, flow.Rejection):
                raise KernelError(transition.error)
            new = {
                **approval,
                "status": transition.to_state,
                "decision": "approved",
                "decided_by": ctx.scope.principal_id,
                "decided_human": True,
            }
            ref = h.records.append_revision(APPROVAL, approval_id, new, PROPOSAL_SCHEMA)
            published = h.records.publish_head(ref, "current", pending_head.expected_head_version)
            approved_head = ExpectedHead(ref, "current", str(published.head_version))
            h.audit("module.approval_decided", object_refs=[ref.to_dict()])

        adopt_ctx = self._derived(ctx, prepared["adoption_id"], "approve", {"approval_id": approval_id})
        receipt = UnitOfWork(self.store, adopt_ctx, "module.adopt.approve").execute(write)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)
        if approved_head is None:
            raise KernelError(stale_revision("the approval was already decided by another transaction"))
        return approved_head

    def _derived(self, ctx: CommandContext, adoption_id: str, step: str, payload: Mapping[str, Any]) -> CommandContext:
        return CommandContext(
            ctx.scope,
            ctx.command_id,
            adoption_id + ":" + step,
            sha256_digest({"step": step, "payload": payload, "scope": _scope_snapshot(ctx.scope)}),
        )

    def _preapply(self, ctx: CommandContext, prepared: Mapping[str, Any]) -> dict[str, Any]:
        """Recheck the precise reviewed state inside the transaction that publishes adoption."""
        proposal = prepared["proposal"]
        module_ref = ObjectRef.from_dict(prepared["module_ref"])
        expected_module = ExpectedHead(module_ref, "current", proposal["module_head_version"])
        module_row = self._require_current(expected_module, "module snapshot changed after approval, before adoption")
        recomputed = self._snapshot_digest(module_ref, module_row, proposal["assessment"])
        if recomputed != prepared["snapshot_digest"]:
            raise KernelError(stale_revision("module snapshot changed after approval, before adoption"))
        self._require_current(prepared["proposal_head"], "proposal changed before module adoption")
        approval_row = self._require_current(prepared["approved_head"], "trusted approval changed before module adoption")
        approval = approval_row["payload"]
        if (
            approval.get("status") != ApprovalStatus.APPROVED.value
            or approval.get("decided_by") != ctx.scope.principal_id
            or not approval.get("decided_human")
            or approval.get("snapshot_digest") != prepared["snapshot_digest"]
            or approval.get("apply_started")
            or approval.get("operation_id")
        ):
            raise KernelError(stale_revision("trusted approval changed before module adoption"))
        root = self.assessment_repo_root
        if root is None:
            raise KernelError(capability_unavailable("trusted module assessment source is not configured"))
        try:
            assessment = assess_module_decoupling(self.store, root, module_ref.object_id)
        except (OSError, ValueError) as exc:
            raise KernelError(required_fact_unknown("trusted module assessment could not be read")) from exc
        if assessment["checks"]["undeclared_dependency_probe"]["unknown"]:
            raise KernelError(required_fact_unknown("trusted module assessment has unreadable source entries"))
        if (
            assessment_digest(assessment) != proposal["assessment_digest"]
            or self._snapshot_digest(module_ref, module_row, assessment) != prepared["snapshot_digest"]
        ):
            raise KernelError(stale_revision("trusted module assessment differs from the reviewed proposal"))
        return module_row

    def _finalize(self, ctx: CommandContext, prepared: Mapping[str, Any]) -> None:
        module_ref = ObjectRef.from_dict(prepared["module_ref"])

        def write(h):
            module_row = self._preapply(ctx, prepared)
            new_identity = {
                **module_row["payload"],
                "adoption": {
                    "adoption_id": prepared["adoption_id"],
                    "proposal_ref": dict(ObjectRef.from_dict(prepared["proposal_ref"]).to_dict()),
                    "snapshot_digest": prepared["snapshot_digest"],
                    "adopted_by": ctx.scope.principal_id,
                },
            }
            ref = h.records.append_revision("module", module_ref.object_id, new_identity, "module.identity.v0.1.0")
            h.records.publish_head(ref, "current", prepared["proposal"]["module_head_version"])
            h.outcome.object_refs = (ref,)
            h.audit("module.adopted", object_refs=[ref.to_dict()])

        finalize_ctx = self._derived(ctx, prepared["adoption_id"], "finalize", {"module_ref": prepared["module_ref"]})
        receipt = UnitOfWork(self.store, finalize_ctx, "module.adopt.finalize").execute(write)
        if receipt.status == "rejected":
            raise KernelError(receipt.error)

    def _settle(
        self, ctx: CommandContext, prepared: Mapping[str, Any], settled_status: str,
        decision: str | None, error_type: str | None, error_code: str | None,
    ) -> None:
        adoption_id = prepared["adoption_id"]
        intent_head = prepared["intent_head"]
        body = {
            "schema_version": PROPOSAL_SCHEMA,
            "adoption_id": adoption_id,
            "adoption_kind": "module",
            "status": settled_status,
            "proposal_ref": prepared["proposal_ref"],
            "approval_ref": prepared["approval_ref"],
            "module_ref": prepared["module_ref"],
            "snapshot_digest": prepared["snapshot_digest"],
            "human_principal": ctx.scope.principal_id,
            "decision": decision,
            "error_type": error_type,
            "error_code": error_code,
        }

        def write(h):
            self._require_current(intent_head, "module adoption intent changed before settlement")
            ref = h.records.append_revision(ADOPTION, adoption_id, body, PROPOSAL_SCHEMA)
            h.records.publish_head(ref, "current", intent_head.expected_head_version)
            h.outcome.object_refs = (ref,)
            h.audit(
                "module.adoption_settled",
                {"status": settled_status, "error_code": error_code},
                object_refs=[ref.to_dict()],
            )

        settle_ctx = self._derived(ctx, adoption_id, "settle", {"status": settled_status})
        UnitOfWork(self.store, settle_ctx, "module.adopt.settle").execute(write)


__all__ = ["ADOPTION", "APPROVAL", "PROPOSAL", "PROPOSAL_SCHEMA", "ModuleAdoptionService"]
