"""Composition root (P13).

Builds the protocol servers wired to the real P02/P03/P04/P06/P09 services and to
the P10 protocol boundary. The trusted principal, capabilities, invocation handle
and receipt ledger come from the deploy-time composition, never from the payload.

Two entries, per design 04:

* :func:`build_server` — the *machine* surface. v1 commands are gated by
  :data:`MACHINE_COMMAND_ALLOWLIST`; additive 1.1.0 machine commands are gated
  by ``supported_commands_v1_1`` instead. It can never serve a human-only command.
* :func:`build_human_server` — the *trusted human* surface for
  ``approval.decide`` / ``approval.revoke`` / ``verification.record_review`` /
  ``dataset.review`` / ``decision.record`` with verified human interaction.

Registered commands enforce configured providers at execution. Missing providers
return CAPABILITY_UNAVAILABLE; omitted identity/knowledge/legacy adapters return
UNSUPPORTED_COMMAND. Corpus commands are omitted unless explicitly enabled.
See docs/acceptance/G2-round4/limitations.md for deployment and acceptance limits.
"""

from __future__ import annotations

import json
import uuid
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping

from .application.attempt.service import AttemptService
from .application.context_render import ContextRenderService
from .application.delivery.service import DeliveryService
from .application.design.batch import RecordsBatchService
from .application.design.service import BATCH_REUSABLE_COMMANDS, DesignService
from .application.environment_service import EnvironmentService
from .application.evidence_service import EvidenceService
from .application.execution_flow.candidates import ExecutionFlowCandidateService
from .application.execution_flow.dispatch import ExecutionFlowDispatchService
from .application.execution_flow.service import ExecutionFlowContractService
from .application.execution_flow.task_form import BranchTaskFormService
from .application.execution_flow.workflow import task_workflow
from .application.legacy_service import LegacyImportEntry
from .application.module_adoption import ModuleAdoptionService
from .application.module_identity import ModuleIdentityService
from .application.project_service import ProjectBindingService
from .application.security import require_project_write, require_scope
from .application.semantic_records import SemanticRecordService
from .application.semantic_records.query_surface import skills_relevant
from .contracts.dto import CommandContext, Cursor, ExpectedHead, ObjectRef, ResolvedScope
from .contracts.enums import ALL_CAPABILITIES, Mode
from .contracts.errors import (
    KernelError,
    as_of_unavailable,
    capability_unavailable,
    human_identity_unavailable,
    invalid_input,
    permission_denied,
    reference_not_found,
    scope_mismatch,
    stale_revision,
    unsupported_command,
)
from .contracts.resources import contracts_root
from .contracts.validation import PROTOCOL_VERSION_V1_1, PROTOCOL_VERSION_V2
from .corpus import CorpusService
from .data.queries.evidence_read import evidence_read
from .data.queries.execution_records import execution_records
from .data.queries.service import QueryService
from .data.queries.sync import build_sync
from .data.store.store import Store
from .evidence import ArtifactStorage, ScopedArtifactStorage
from .evidence.archive import BundleExporter
from .evidence.delivery_provider import BundleDeliveryProvider
from .evidence.provider import FileEvidenceProvider
from .interfaces.rpc.commands import compute_input_hash
from .interfaces.rpc.headless import resolve_context as resolve_headless_context
from .interfaces.rpc.identity_server import build_identity_server
from .interfaces.rpc.ingest import SourceIngestBridge
from .interfaces.rpc.invocation import InvocationContextRegistry, current_machine_context
from .interfaces.rpc.policy import HUMAN_ONLY_COMMANDS
from .interfaces.rpc.protocol import Limits, ProtocolServer
from .interfaces.rpc.source_service import SourceIngestService
from .internal.capabilities import collect_provider_capabilities, read_provider_capabilities
from .internal.delivery_provider_ports import DeliveryProvider
from .knowledge import KnowledgeService
from .knowledge.search import search_knowledge
from .mode_policy import ModePolicy

#: Machine callers may invoke v1 commands in this allowlist (plus the 19
#: additive 1.1.0 machine commands gated by ``supported_commands_v1_1``).
#: Human-only commands (approval.decide, approval.revoke, decision.record,
#: verification.record_review, dataset.review, knowledge.promote) are
#: intentionally absent and reachable only through the separate trusted human
#: entry, never through the machine RPC registry.
MACHINE_COMMAND_ALLOWLIST = frozenset(
    {
        "task.create",
        "requirement.save",
        "requirement.confirm",
        "design.save",
        "design.confirm",
        "dispatch.draft",
        "dispatch.confirm",
        "dispatch.revoke",
        "attempt.start",
        "attempt.cancel",
        "attempt.settle",
        "verification.run",
        "delivery.request",
        "delivery.apply",
        "delivery.reconcile",
        "task.close",
        "task.terminate",
        "attempt.select",
        "dataset.export",
        "artifact.register",
        "archive.export",
        "archive.repair",
        "backup.create",
        "restore.plan",
        "restore.apply",
        "source.ingest",
        "legacy.import",
        "rules.save",
        "rules.publish",
        "rules.preview",
        "environment.probe",
        "knowledge.record_use",
        "knowledge.record_outcome",
        "dataset.build",
        "artifacts.plan_cleanup",
        "project.provision",
        "project.reconcile",
        "project.bind",
    }
)
# v1.1-only machine commands (19 in total, e.g. attempt.reconcile,
# attempt.register_candidate, knowledge.record/revise, module.register/revise/
# propose, execution_flow.* writes) are deliberately NOT in this allowlist: the
# frozen catalog cannot name them, and the 1.1.0 dispatch path is gated by
# supported_commands_v1_1 instead — the same pattern as the human-only
# delivery.attest_absent increment.

#: Commands this composition root really serves on the machine surface.
MACHINE_COMMANDS: tuple[str, ...] = (
    "attempt.cancel",
    "attempt.select",
    "attempt.start",
    "artifacts.plan_cleanup",
    "dataset.build",
    "dataset.export",
    "delivery.reconcile",
    "delivery.request",
    "delivery.apply",
    "environment.probe",
    "artifact.register",
    "archive.export",
    "archive.repair",
    "backup.create",
    "restore.plan",
    "restore.apply",
    "source.ingest",
    "design.save",
    "design.confirm",
    "dispatch.revoke",
    "rules.save",
    "rules.preview",
    "rules.publish",
    "attempt.settle",
    "dispatch.confirm",
    "dispatch.draft",
    "requirement.confirm",
    "requirement.save",
    "knowledge.record_use",
    "knowledge.record_outcome",
    "task.close",
    "task.create",
    "task.terminate",
    "verification.run",
    # --- v1.1 increments (no frozen v1 catalog entry) -----------------------
    "task.complete_scoped",
    # They are served by this build, so they belong in MACHINE_COMMANDS; the v1
    # advertisement filters them out by catalog membership instead of keeping a
    # second hand-maintained list that can drift.
    "resources.save",
    "attempt.reconcile",
    "attempt.register_candidate",
    "execution_flow.compare",
    "execution_flow.capture_root",
    "execution_flow.check",
    "execution_flow.task_form.freeze",
    "execution_flow.dispatch.create",
    "execution_flow.dispatch.send",
    "execution_flow.dispatch.reconcile",
    "execution_flow.host.consume",
    # --- v1.1 write-side entries (20261028-frontend-design-vs-wiring) --------
    # knowledge / module read surfaces existed without any command that could
    # create their objects; these additive commands close the broken chains
    # (wiring-audit A1/A6, backend-gaps G4/G5) without touching the frozen v1
    # catalog. execution_flow contract saves close G6 the same way.
    "knowledge.record",
    "knowledge.revise",
    "module.register",
    "module.revise",
    "module.propose",
    "execution_flow.baseline.save",
    "execution_flow.module.save",
    "execution_flow.acceptance.save",
    "execution_flow.comparability.save",
)

#: Commands only the trusted human entry serves: the frozen human-only set.
#: ``dataset.export`` stays a *machine* command: it is authorized by an existing
#: verified human decision revision for the same digest, exactly like
#: ``delivery.apply`` is authorized by an approval.
HUMAN_ENTRY_COMMANDS: tuple[str, ...] = tuple(sorted(HUMAN_ONLY_COMMANDS))

QUERY_NAMES: tuple[str, ...] = (
    "approvals.queue",
    "archive.status",
    "attempts.compare",
    "command.receipt",
    "dataset.preview",
    "environment.report",
    "events.read",
    "operation.status",
    "project.overview",
    "project.timeline",
    "project.trace",
    "requirements.coverage",
    "context.resolve",
    "knowledge.search",
)


_V1_CATALOG = json.loads(
    (contracts_root() / "v1/command-catalog.json").read_text(encoding="utf-8")
)

COMMAND_CAPABILITIES = {row["name"]: row["capability"] for row in _V1_CATALOG["commands"]}

#: Names registered in the frozen v1 catalog. The v1 ``initialize`` surface is
#: derived from this set, not from a hand-maintained exclusion list: a v1.1-only
#: command that leaks into a v1 answer is one the frozen envelope cannot even
#: name, so the protocol would be advertising something it cannot accept.
V1_COMMAND_NAMES: frozenset[str] = frozenset(
    row["name"] for row in _V1_CATALOG["commands"]
)
COMMAND_CAPABILITIES["delivery.attest_absent"] = "delivery.apply"
# v1.1 increments: no frozen v1 catalog entry, so the capability policy is
# declared here exactly like delivery.attest_absent above.
COMMAND_CAPABILITIES["attempt.reconcile"] = "attempt.execute"
COMMAND_CAPABILITIES["attempt.register_candidate"] = "attempt.execute"
COMMAND_CAPABILITIES["resources.save"] = "design.write"
COMMAND_CAPABILITIES["task.complete_scoped"] = "dispatch.confirm"
# attempt.settle_unobserved (v1.1, human entry): the only managed exit for an
# attempt that has no durable handle and can never be observed again. It settles
# under the execution capability because it closes an execution fact, while the
# trust gate stays a constructor-level settlement whitelist plus the human entry.
COMMAND_CAPABILITIES["attempt.settle_unobserved"] = "attempt.execute"
# execution_flow.compare: v1.1 float of the zero-side-effect candidate
# comparison; judged under the execution capability like attempt.reconcile.
COMMAND_CAPABILITIES["execution_flow.compare"] = "attempt.execute"
# execution_flow.capture_root / execution_flow.check: v1.1 float of the
# independent checker chain; judged under the verification.review capability
# (the checker re-examines execution results, like verification.run). The real
# trust separation stays the constructor-level trusted_checker_principals
# whitelist plus the non-executor rule enforced inside the service.
COMMAND_CAPABILITIES["execution_flow.capture_root"] = "verification.review"
COMMAND_CAPABILITIES["execution_flow.check"] = "verification.review"
COMMAND_CAPABILITIES["execution_flow.task_form.freeze"] = "design.write"
COMMAND_CAPABILITIES["execution_flow.dispatch.create"] = "dispatch.confirm"
COMMAND_CAPABILITIES["execution_flow.dispatch.send"] = "dispatch.confirm"
COMMAND_CAPABILITIES["execution_flow.dispatch.reconcile"] = "dispatch.confirm"
COMMAND_CAPABILITIES["execution_flow.host.consume"] = "attempt.execute"
# module.adopt (v1.1, human-only): module convergence is an approval decision,
# judged under the approval.decide capability on the trusted human entry.
COMMAND_CAPABILITIES["module.adopt"] = "approval.decide"
# --- additive 1.1.0 write-side policy (20261028-frontend-design-vs-wiring) ---
COMMAND_CAPABILITIES["knowledge.record"] = "knowledge.write"
COMMAND_CAPABILITIES["knowledge.revise"] = "knowledge.write"
COMMAND_CAPABILITIES["module.register"] = "module.register"
COMMAND_CAPABILITIES["module.revise"] = "module.register"
COMMAND_CAPABILITIES["module.propose"] = "module.propose"
COMMAND_CAPABILITIES["execution_flow.baseline.save"] = "execution_flow.contract.write"
COMMAND_CAPABILITIES["execution_flow.module.save"] = "execution_flow.contract.write"
COMMAND_CAPABILITIES["execution_flow.acceptance.save"] = "execution_flow.contract.write"
COMMAND_CAPABILITIES["execution_flow.comparability.save"] = "execution_flow.contract.write"

#: Commands served only under protocol 1.1.0 (the frozen v1 envelope cannot
#: name them). Derived from the two authoritative sources instead of repeated by
#: hand: whichever machine command has no v1 catalog row is by definition a 1.1
#: increment.
V1_1_EXTRA_COMMANDS: tuple[str, ...] = tuple(
    command for command in MACHINE_COMMANDS if command not in V1_COMMAND_NAMES
)

#: Queries served under protocol 1.1.0 in addition to the v1 query names.
#: The sync trio goes through the aggregate index+delta+body engine; the rest
#: are plain name-dispatched reads. Keeping the two groups separate matters:
#: build_sync only accepts purpose-bearing payloads, so routing plain queries
#: through it would make them unreachable (20261026 R5 dispatch defect, fixed
#: by 20261027-phase1-evidence-review).
V1_1_SYNC_QUERIES: tuple[str, ...] = (
    "context.sync",
    "records.changed_since",
    "records.get",
)
V1_1_EXTRA_QUERIES: tuple[str, ...] = (
    *V1_1_SYNC_QUERIES,
    "module.describe",
    "module.validate",
    "execution.records",
    "execution_flow.task_workflow",
    # evidence.read (B4): read-only artifact bytes/metadata, ≤720 KiB raw inline,
    # too_large -> archive.export instead of truncation.
    "evidence.read",
    # 20261028-frontend-design-vs-wiring (G2/G10): capability state with
    # reason codes, and the bounded skill/error semantic-record read. The
    # profile read (G11) is appended only when a profile_root is configured.
    "capabilities.describe",
    "skills.relevant",
    # Supervisor read surface (P1): the kernel's own error observations, so a
    # host can see what the kernel already noticed instead of parsing logs.
    "supervisor.report",
    "supervisor.events",
)

#: Additive 1.1.0 capability strings. They are intentionally NOT part of the
#: frozen v1 ``Capability`` enum: a v1 handle can never carry them, and the
#: v1 initialize surface never names them. Host config validation accepts the
#: union so a trusted 1.1.0 deployment can grant them explicitly.
V1_1_CAPABILITIES: tuple[str, ...] = (
    "knowledge.write",
    "module.register",
    "module.propose",
    "execution_flow.contract.write",
)
HOST_CAPABILITIES: frozenset[str] = frozenset(ALL_CAPABILITIES) | set(V1_1_CAPABILITIES)


def granted_capabilities(protocol_version: str = PROTOCOL_VERSION_V1_1) -> frozenset[str]:
    """The canonical capability grant for one trusted host session.

    Single entry point for "what capabilities should a host grant a machine
    session" (20261101-kernel-interface-packaging, handover breakpoint 1):
    before this function the grant surface was defined in three places that
    did not reference each other — ``contracts.ALL_CAPABILITIES`` (the frozen
    v1 enum, 12 strings), ``V1_1_CAPABILITIES`` and ``HOST_CAPABILITIES``.
    A host that granted only ``ALL_CAPABILITIES`` on a 1.1.0 negotiation saw
    the 8 additive write-side commands reported unavailable even though the
    server could serve them.

    v1.0.0 sessions get exactly the frozen v1 enum; any negotiated 1.1.0/2.0.0
    session additionally gets the additive write-side strings. Least-privilege
    deployments may still grant an explicit subset — ``host.MachineSession``
    validates against :data:`HOST_CAPABILITIES` as before.
    """
    if protocol_version == "1.0.0":
        return frozenset(ALL_CAPABILITIES)
    if protocol_version in (PROTOCOL_VERSION_V1_1, PROTOCOL_VERSION_V2):
        return HOST_CAPABILITIES
    raise ValueError(f"unsupported protocol version {protocol_version!r}")


class KernelServices:
    """The real services behind the protocol surface, bound to one project store."""

    def __init__(
        self,
        store: Store,
        *,
        mode: Mode,
        executor: Any | None = None,
        delivery_provider: DeliveryProvider | None = None,
        bundle_exporter: BundleExporter | None = None,
        artifact_root: Path | str | None = None,
        dataset_sink_root: Path | str | None = None,
        dataset_policies: Mapping[str, Any] | None = None,
        dataset_purposes: Mapping[str, str] | None = None,
        check_provider: Callable | None = None,
        enable_corpus: bool = False,
        environment_provider=None,
        evidence_config: Mapping[str, Any] | None = None,
        source_bindings: Mapping[str, Any] | None = None,
        trusted_provider_principals: Mapping[str, Iterable[str]] | None = None,
        legacy_config: Mapping[str, Any] | None = None,
        identity_registry=None,
        knowledge_shared_sink: Any | None = None,
        approval_ttl_seconds: int | None = None,
        execution_flow_trusted_checker_principals: Iterable[str] | None = None,
        execution_flow_dispatch_adapter: Any | None = None,
        execution_flow_trusted_host_principals: Mapping[str, Mapping[str, str]] | None = None,
        require_latest_dispatch_draft: bool = False,
        module_trusted_human_principals: Iterable[str] | None = None,
        module_assessment_repo_root: Path | str | None = None,
        delivery_trusted_human_check_principals: Iterable[str] | None = None,
        attempt_settlement_principals: Iterable[str] | None = None,
    ):
        mode = ModePolicy.require(mode)
        if delivery_provider is not None and bundle_exporter is not None:
            raise ValueError("configure delivery_provider or bundle_exporter, not both")
        if bundle_exporter is not None:
            delivery_provider = BundleDeliveryProvider(bundle_exporter)
        if approval_ttl_seconds is not None and (
            not isinstance(approval_ttl_seconds, int) or approval_ttl_seconds <= 0
        ):
            raise ValueError("approval_ttl_seconds must be a positive integer or None")
        self.store = store
        self.identity_registry = identity_registry
        self.mode = mode
        self.executor = executor
        self.check_provider = check_provider
        self.enable_corpus = enable_corpus
        self.approval_ttl_seconds = approval_ttl_seconds
        self.source_bindings = {
            principal_id: frozenset(streams)
            for principal_id, streams in (source_bindings or {}).items()
        }
        self.trusted_provider_principals = {
            principal_id: tuple(provider_ids)
            for principal_id, provider_ids in (trusted_provider_principals or {}).items()
        }
        self.environment = EnvironmentService(store, environment_provider)
        dispatch_bindings = getattr(execution_flow_dispatch_adapter, "dispatch_bindings", None)
        self.design = DesignService(
            store, dispatch_draft_guard=getattr(dispatch_bindings, "validate_draft", None),
            require_latest_dispatch_draft=require_latest_dispatch_draft,
        )
        self.queries = QueryService(store)
        # Context resolution is a read-only projection over the same ledger.
        # It intentionally owns no transport/session state and never writes.
        self.knowledge = KnowledgeService(store)
        self.knowledge_shared_sink = knowledge_shared_sink
        self.artifacts = (
            ScopedArtifactStorage(ArtifactStorage(Path(artifact_root)), project_id=store.project_id)
            if artifact_root is not None
            else None
        )
        self.attempt = AttemptService(
            store,
            executor=executor,
            artifact_storage=self.artifacts.storage if self.artifacts is not None else None,
            trusted_result_principals=tuple(self.source_bindings),
            trusted_provider_principals=self.trusted_provider_principals,
            trusted_settlement_principals=tuple(attempt_settlement_principals or ()),
        )
        self.delivery = DeliveryService(
            store,
            provider=delivery_provider,
            artifact_storage=self.artifacts.storage if self.artifacts is not None else None,
            approval_ttl_seconds=approval_ttl_seconds,
            trusted_human_check_principals=tuple(delivery_trusted_human_check_principals or ()),
        )
        # v1.1 float of the checker chain and the zero-side-effect candidate
        # comparison (E1 B'): constructed unconditionally. compare only reads
        # existing records and writes its own comparison records; capture_root
        # and check additionally gate on the trusted_checker_principals
        # whitelist (an integrator-supplied concern, deliberately not
        # config-addressable through open_session) plus the non-executor rule.
        self.execution_flow_candidates = ExecutionFlowCandidateService(
            store,
            self.delivery,
            trusted_checker_principals=tuple(execution_flow_trusted_checker_principals or ()),
        )
        self.execution_flow_task_forms = BranchTaskFormService(
            store, branch_form_guard=getattr(dispatch_bindings, "validate_form", None),
            batch_acceptance=getattr(dispatch_bindings, "batch_acceptance", False),
        )
        self.execution_flow_dispatch = ExecutionFlowDispatchService(
            store, dispatch_adapter=execution_flow_dispatch_adapter,
            trusted_host_principals=execution_flow_trusted_host_principals,
        )
        # R1/R3: L1 module identity plus module-level convergence. The adoption
        # service reuses the delivery approval state machine but owns separate
        # module_adoption* records (no delivery/attempt artifacts exist for a
        # module candidate); its trusted-human whitelist is an integrator
        # concern exactly like the checker whitelist above.
        self.module_identity = ModuleIdentityService(store)
        self.module_adoption = ModuleAdoptionService(
            store,
            trusted_human_principals=tuple(module_trusted_human_principals or ()),
            assessment_repo_root=module_assessment_repo_root,
        )
        # Standalone contract-write entry (G6): the dispatch service owns its
        # own instance for pinned verification; this one serves the additive
        # execution_flow.*.save commands. Both are stateless store adapters.
        self.execution_flow_contracts = ExecutionFlowContractService(store)
        # Experimental semantic records (G10): only the bounded read query is
        # exposed; writes stay with the canonical external owner.
        self.semantic_records = SemanticRecordService(store)
        evidence_options = dict(evidence_config or {})
        evidence_provider = evidence_options.pop("provider", None)
        trusted_staging_principals = evidence_options.pop("trusted_staging_principals", ())
        if evidence_provider is None:
            evidence_provider = FileEvidenceProvider(
                store,
                artifact_storage=self.artifacts.storage if self.artifacts else None,
                **evidence_options,
            )
        elif evidence_options:
            raise ValueError("evidence_config cannot combine provider with provider options")
        self.evidence = EvidenceService(
            store, provider=evidence_provider, trusted_staging_principals=trusted_staging_principals
        )
        self.project_binding = (
            ProjectBindingService(store, identity_registry)
            if identity_registry is not None
            else None
        )
        self.legacy = None
        if legacy_config is not None:
            if not ModePolicy.allows_legacy_import(mode):
                raise ValueError("legacy import configuration is test-mode only")
            options = dict(legacy_config)
            try:
                snapshot_provider = options.pop("snapshot_provider")
                trusted_snapshot_producers = options.pop("trusted_snapshot_producers")
            except KeyError as exc:
                raise ValueError(
                    "legacy_config requires snapshot_provider and trusted_snapshot_producers"
                ) from exc
            if options:
                raise ValueError("legacy_config contains unsupported options")
            self.legacy = LegacyImportEntry(
                store,
                snapshot_provider=snapshot_provider,
                trusted_snapshot_producers=trusted_snapshot_producers,
            )
        self.corpus = CorpusService(
            store,
            policies=dataset_policies,
            purposes=dataset_purposes,
            sink_root=dataset_sink_root,
            queries=self.queries,
        )
        self.evidence_capabilities = read_provider_capabilities(evidence_provider)
        self.environment_capabilities = read_provider_capabilities(environment_provider)
        self.executor_capabilities = read_provider_capabilities(executor)
        self.provider_capabilities = collect_provider_capabilities(
            delivery_provider,
            check_provider,
            knowledge_shared_sink,
            declarations=(
                self.evidence_capabilities,
                self.environment_capabilities,
                self.executor_capabilities,
            ),
        )


def _request_scope(
    services: KernelServices,
    params: Mapping[str, Any],
    *,
    principal: str,
    capabilities: frozenset[str],
) -> ResolvedScope:
    resolved = current_machine_context()
    selected = params["selector"]["project_id"]
    if selected != services.store.project_id:
        raise KernelError(scope_mismatch("selector does not match the bound project store"))
    if resolved is not None:
        if resolved.project_id != selected:
            raise KernelError(scope_mismatch("invocation handle belongs to another project"))
        if ModePolicy.requires_project_binding(services.mode) and resolved.project_id is None:
            raise KernelError(permission_denied("a project-bound invocation handle is required"))
        principal = resolved.principal_id
        capabilities = frozenset(resolved.capabilities)
    else:
        raise KernelError(permission_denied("a trusted invocation context is required"))
    scope = ResolvedScope(
        project_id=selected,
        store_id=services.store.store_id,
        principal_id=principal,
        capabilities=capabilities,
        mode=services.mode.value,
        session_id=resolved.connection_id,
    )
    require_scope(services.store, scope)
    return scope


def _trusted_request_context(
    services: KernelServices,
    params: Mapping[str, Any],
    command: str,
    *,
    principal: str,
    capabilities: frozenset[str],
) -> CommandContext:
    scope = _request_scope(services, params, principal=principal, capabilities=capabilities)
    capability = COMMAND_CAPABILITIES.get(command)
    if command == "records.commit_batch":
        # Protocol 1.1.0 batch: the batch adds no capability of its own
        # (design §2.4 "批本身不扩大 capability"). Every item is re-checked
        # against COMMAND_CAPABILITIES by the batch service; the outer envelope
        # still requires a resolved, project-bound trusted scope.
        capability = None
    if command == "decision.record":
        capability = {
            "restore.apply": "project.admin",
            "knowledge.promote": "knowledge.share",
            "dataset.export": "dataset.export",
        }.get(params["payload"].get("action"))
    if capability is None:
        if command != "records.commit_batch":
            raise KernelError(permission_denied("command has no configured capability policy"))
    else:
        require_scope(services.store, scope, capability)
    expected = tuple(
        ExpectedHead(
            ObjectRef.from_dict(e["object_ref"]), e["pointer_name"], e["expected_head_version"]
        )
        for e in params.get("expected_heads", ())
    )
    for item in expected:
        if item.object_ref.project_id != scope.project_id:
            raise KernelError(scope_mismatch("expected head belongs to another project"))
    return CommandContext(
        scope=scope,
        command_id="cmd-" + uuid.uuid4().hex[:12],
        idempotency_key=params["idempotency_key"],
        input_hash=compute_input_hash(
            command, params.get("selector"), params.get("expected_heads"), params.get("payload")
        ),
        expected_heads=expected,
    )


def _human_verified() -> bool:
    resolved = current_machine_context()
    return resolved is not None and bool(resolved.human_verified)


def _authorize_project_command(services, command, params, *, principal, capabilities):
    _trusted_request_context(
        services, params, command, principal=principal, capabilities=capabilities
    )
    require_project_write(services.store, services.identity_registry)
    return {"authorized": True}


def _payload_handler(
    method: Callable[[CommandContext, Mapping[str, Any]], Any],
    context: Callable[[Mapping[str, Any], str], CommandContext],
) -> Callable[[str, dict[str, Any]], dict[str, Any]]:
    def handler(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = method(context(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    return handler


def _machine_handlers(
    services: KernelServices, principal: str, capabilities: frozenset[str]
) -> dict[str, Callable[[str, dict[str, Any]], dict[str, Any]]]:
    def ctx(params: Mapping[str, Any], command: str) -> CommandContext:
        return _trusted_request_context(
            services, params, command, principal=principal, capabilities=capabilities
        )

    direct = {
        "task.create": services.design.create_task,
        "requirement.save": services.design.requirement_save,
        "requirement.confirm": services.design.requirement_confirm,
        "design.save": services.design.design_save,
        "design.confirm": services.design.design_confirm,
        "dispatch.revoke": services.design.dispatch_revoke,
        "rules.save": services.design.rules_save,
        "rules.preview": services.design.rules_preview,
        "rules.publish": services.design.rules_publish,
        "attempt.settle": services.attempt.attempt_settle,
        "delivery.request": services.delivery.delivery_request,
        "delivery.apply": services.delivery.delivery_apply,
        "environment.probe": services.environment.environment_probe,
        "artifact.register": services.evidence.artifact_register,
        "archive.export": services.evidence.archive_export,
        "archive.repair": services.evidence.archive_repair,
        "backup.create": services.evidence.backup_create,
        "restore.plan": services.evidence.restore_plan,
        "restore.apply": services.evidence.restore_apply,
        "dispatch.draft": services.design.dispatch_draft,
        "dispatch.confirm": services.design.dispatch_confirm,
        "attempt.start": services.attempt.attempt_start,
        "attempt.cancel": services.attempt.attempt_cancel,
        "dataset.build": services.corpus.build,
        "dataset.export": services.corpus.export,
        "artifacts.plan_cleanup": services.corpus.plan_cleanup,
    }
    handlers = {command: _payload_handler(method, ctx) for command, method in direct.items()}

    def decisive_publish(command: str, params: dict[str, Any]) -> dict[str, Any]:
        request_context = ctx(params, command)
        receipt = direct[command](request_context, params["payload"])
        if receipt.status == "committed":
            services.delivery.refresh_approvals(request_context)
        return {"receipt": receipt.to_dict()}

    decisive_commands = {"requirement.confirm", "design.confirm", "dispatch.confirm", "rules.publish"}
    for command in decisive_commands:
        handlers[command] = decisive_publish

    def attempt_select(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.select_attempt(
            ctx(params, command),
            payload["attempt_ref"],
            payload.get("comparison_refs", ()),
            payload["purpose"],
            payload["reason"],
        )
        return {"receipt": receipt.to_dict()}

    def verification_run(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.verification_run(
            ctx(params, command),
            ObjectRef.from_dict(payload["attempt_ref"]),
            ObjectRef.from_dict(payload["candidate_manifest_ref"]),
            acceptance_refs=payload.get("acceptance_refs", ()),
            check_provider=services.check_provider,
            evidence_mode=services.mode.value,
            # C2 trustee channel: the service refuses this unless the caller is
            # on the composition-time trusted_human_check_principals whitelist
            # (empty by default, so a machine actor can never claim "I looked").
            human_attested_check_ids=payload.get("human_attested_check_ids", ()),
        )
        return {"receipt": receipt.to_dict()}

    def delivery_reconcile(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.delivery.delivery_reconcile(
            ctx(params, command), params["payload"]["operation_id"]
        )
        return {"receipt": receipt.to_dict()}

    def task_close(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.task_close(
            ctx(params, command), payload["task_ref"], payload["applied_operation_ref"]
        )
        return {"receipt": receipt.to_dict()}

    def task_terminate(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.task_terminate(
            ctx(params, command),
            payload["task_ref"],
            payload["outcome"],
            payload["reason"],
            payload.get("unsettled_refs", ()),
        )
        return {"receipt": receipt.to_dict()}

    def task_complete_scoped(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.delivery.task_complete_scoped(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def knowledge_record_use(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.knowledge.record_use_command(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    def knowledge_record_outcome(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.knowledge.record_outcome_command(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    handlers.update(
        {
            "attempt.select": attempt_select,
            "verification.run": verification_run,
            "delivery.reconcile": delivery_reconcile,
            "task.close": task_close,
            "task.terminate": task_terminate,
            "task.complete_scoped": task_complete_scoped,
            "knowledge.record_use": knowledge_record_use,
            "knowledge.record_outcome": knowledge_record_outcome,
        }
    )

    def environment_probe(command: str, params: dict[str, Any]) -> dict[str, Any]:
        probe_out: dict[str, Any] = {}
        receipt = services.environment.environment_probe(
            ctx(params, command), params["payload"], probe_out=probe_out
        )
        result = {"receipt": receipt.to_dict()}
        if probe_out:
            result["probe"] = probe_out
        return result

    def attempt_reconcile(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.attempt.attempt_reconcile(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def attempt_register_candidate(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.attempt.attempt_register_candidate(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    def resources_save(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.design.resource_save(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def execution_flow_compare(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.execution_flow_candidates.compare(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    def execution_flow_capture_root(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.execution_flow_candidates.checker.capture_root(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    def execution_flow_check(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.execution_flow_candidates.checker.check(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    handlers.update(
        {
            "attempt.reconcile": attempt_reconcile,
            "attempt.register_candidate": attempt_register_candidate,
            "resources.save": resources_save,
            "execution_flow.compare": execution_flow_compare,
            "execution_flow.capture_root": execution_flow_capture_root,
            "execution_flow.check": execution_flow_check,
        }
    )

    def execution_flow_task_form_freeze(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.execution_flow_task_forms.freeze(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def execution_flow_dispatch_create(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.execution_flow_dispatch.create_batch_from_forms(
            ctx(params, command), params["payload"]
        )
        return {"receipt": receipt.to_dict()}

    handlers.update(
        {
            "execution_flow.task_form.freeze": execution_flow_task_form_freeze,
            "execution_flow.dispatch.create": execution_flow_dispatch_create,
            "execution_flow.dispatch.send": _payload_handler(services.execution_flow_dispatch.send_command, ctx),
            "execution_flow.dispatch.reconcile": _payload_handler(services.execution_flow_dispatch.reconcile_command, ctx),
            "execution_flow.host.consume": _payload_handler(services.execution_flow_dispatch.consume_command, ctx),
        }
    )

    def knowledge_record(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.knowledge.record_command(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def knowledge_revise(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.knowledge.revise_command(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def execution_flow_contract_save(kind: str):
        def handler(command: str, params: dict[str, Any]) -> dict[str, Any]:
            payload = params["payload"]
            receipt = services.execution_flow_contracts.save(
                ctx(params, command),
                kind,
                payload["contract"],
                expected_head_version=payload["expected_head_version"],
            )
            return {"receipt": receipt.to_dict()}

        return handler

    handlers.update(
        {
            "knowledge.record": knowledge_record,
            "knowledge.revise": knowledge_revise,
            "module.register": _payload_handler(services.module_identity.register, ctx),
            "module.revise": _payload_handler(services.module_identity.revise, ctx),
            "module.propose": _payload_handler(services.module_adoption.propose, ctx),
            "execution_flow.baseline.save": execution_flow_contract_save("baseline"),
            "execution_flow.module.save": execution_flow_contract_save("module"),
            "execution_flow.acceptance.save": execution_flow_contract_save("acceptance"),
            "execution_flow.comparability.save": execution_flow_contract_save("comparability"),
        }
    )
    handlers["environment.probe"] = environment_probe

    def source_ingest(command, params):
        context = ctx(params, command)
        if services.artifacts is None:
            raise KernelError(capability_unavailable("source artifact storage unavailable"))
        delegate = SourceIngestService(
            services.store,
            scope_resolver=lambda request: context.scope,
            bindings=services.source_bindings,
            artifact_storage=services.artifacts.storage,
            trusted_provider_principals=services.trusted_provider_principals,
        )
        return SourceIngestBridge(delegate).handle(command, params)

    handlers["source.ingest"] = source_ingest
    if services.project_binding is not None:
        handlers["project.bind"] = _payload_handler(services.project_binding.project_bind, ctx)
    if services.legacy is not None:
        handlers["legacy.import"] = _payload_handler(services.legacy.import_legacy, ctx)

    # Protocol 1.1.0: one atomic batch over the design op set. Registered here
    # (the composition root) but only reachable through the v1.1 command set.
    batch = RecordsBatchService(
        services.store,
        services.design,
        command_capabilities=COMMAND_CAPABILITIES,
        batch_commands=BATCH_REUSABLE_COMMANDS,
    )

    def records_commit_batch(command: str, params: dict[str, Any]) -> dict[str, Any]:
        outer = ctx(params, command)
        result = batch.commit_batch(outer, params["payload"])
        if result["receipt"]["status"] == "committed":
            commands = {item["command"] for item in params["payload"]["items"]}
            publications = commands & decisive_commands
            # Batch replay can return a historical receipt to the same principal
            # after its grants changed. The derived write still requires the
            # capabilities of the decisive items.
            if publications and all(
                outer.scope.has(COMMAND_CAPABILITIES[name]) for name in publications
            ):
                services.delivery.refresh_approvals(outer)
        return result

    handlers["records.commit_batch"] = records_commit_batch
    supervisor = _build_supervisor(services, handlers)
    services.supervisor = supervisor
    return {name: supervisor.guard(name, fn) for name, fn in handlers.items()}


#: Queries that are wired but only advertised when their provider is configured
#: (context.render needs the v2 render provider, profile.view needs a profile
#: root). Declaring them keeps the catalog audit honest instead of reporting
#: them as drift on every start.
CONDITIONAL_QUERIES: tuple[str, ...] = ("context.render", "profile.view")

#: Commands registered only when a deployment option is configured. They are
#: declared here so the supervisor's D6 audit does not report them as drift when
#: that option is on (2026-11-01 defect-remediation W-04).
CONDITIONAL_COMMANDS: tuple[str, ...] = ("project.bind", "legacy.import")


def _build_supervisor(services: "KernelServices", handlers: Mapping[str, Any]):
    """Compose the error supervisor over the machine command surface."""
    from .application.supervisor import Supervisor

    declared_commands = (
        set(MACHINE_COMMANDS) | set(V1_1_EXTRA_COMMANDS)
        | {"records.commit_batch"} | set(CONDITIONAL_COMMANDS)
    )
    declared_queries = (set(QUERY_NAMES) | set(V1_1_EXTRA_QUERIES)
                        | set(V1_1_SYNC_QUERIES) | set(CONDITIONAL_QUERIES))
    wired_queries = (set(QUERY_NAMES) | set(V1_1_EXTRA_QUERIES)
                     | set(V1_1_SYNC_QUERIES) | set(CONDITIONAL_QUERIES))
    return Supervisor(declared_commands=declared_commands, declared_queries=declared_queries,
                      wired_commands=set(handlers), wired_queries=wired_queries)


def _human_handlers(
    services: KernelServices, principal: str, capabilities: frozenset[str]
) -> dict[str, Callable[[str, dict[str, Any]], dict[str, Any]]]:
    def ctx(params: Mapping[str, Any], command: str) -> CommandContext:
        return _trusted_request_context(
            services, params, command, principal=principal, capabilities=capabilities
        )

    def approval_decide(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.decide_approval(
            ctx(params, command),
            payload["approval_id"],
            payload["decision"],
            payload["snapshot_digest"],
            is_human=_human_verified(),
            reason=payload["reason"],
        )
        return {"receipt": receipt.to_dict()}

    def approval_revoke(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.approval_revoke(
            ctx(params, command),
            payload["approval_id"],
            payload["snapshot_digest"],
            is_human=_human_verified(),
            reason=payload["reason"],
        )
        return {"receipt": receipt.to_dict()}

    def verification_record_review(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.record_review(
            ctx(params, command),
            ObjectRef.from_dict(payload["verification_ref"]),
            payload["check_id"],
            payload["candidate_digest"],
            payload["result"],
            payload.get("evidence_refs", ()),
            payload["reason"],
            is_human=_human_verified(),
        )
        return {"receipt": receipt.to_dict()}

    def dataset_review(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.corpus.review(
            ctx(params, command), params["payload"], is_human=_human_verified()
        )
        return {"receipt": receipt.to_dict()}

    def decision_record(command: str, params: dict[str, Any]) -> dict[str, Any]:
        receipt = services.delivery.decision_record(
            ctx(params, command), params["payload"], is_human=_human_verified()
        )
        return {"receipt": receipt.to_dict()}

    def knowledge_promote(command: str, params: dict[str, Any]) -> dict[str, Any]:
        if not _human_verified():
            raise KernelError(human_identity_unavailable())
        payload = params["payload"]
        request_context = ctx(params, command)
        for expected in request_context.expected_heads:
            head = services.store.get_head(
                expected.object_ref.object_type,
                expected.object_ref.object_id,
                expected.pointer_name,
            )
            actual = "0" if head is None else str(head["head_version"])
            if actual != expected.expected_head_version:
                raise KernelError(
                    stale_revision(
                        f"expected {expected.object_ref.object_type}/"
                        f"{expected.object_ref.object_id} head {expected.expected_head_version}, "
                        f"actual {actual}"
                    )
                )
        task = services.knowledge.promote(
            request_context.scope,
            ObjectRef.from_dict(payload["knowledge_ref"]),
            payload["reviewed_scope"],
            ObjectRef.from_dict(payload["human_decision_ref"]),
            shared_sink=services.knowledge_shared_sink,
        )
        return {
            "receipt": services.knowledge.promotion_receipt(request_context, task).to_dict(),
            "promotion": task.to_dict(),
        }

    def delivery_attest_absent(command: str, params: dict[str, Any]) -> dict[str, Any]:
        payload = params["payload"]
        receipt = services.delivery.attest_absence(
            ctx(params, command),
            payload["operation_id"],
            reason=payload["reason"],
            is_human=_human_verified(),
        )
        return {"receipt": receipt.to_dict()}

    def module_adopt(command: str, params: dict[str, Any]) -> dict[str, Any]:
        if not _human_verified():
            raise KernelError(human_identity_unavailable())
        receipt = services.module_adoption.adopt(ctx(params, command), params["payload"])
        return {"receipt": receipt.to_dict()}

    def attempt_settle_unobserved(command: str, params: dict[str, Any]) -> dict[str, Any]:
        """Close an attempt that can never be observed again, with a reason.

        Human-only command; ``_human_verified()`` additionally requires the
        interaction evidence this server already demands for decisions, so a
        bare handle cannot declare an execution failed.
        """
        receipt = services.attempt.attempt_settle_unobserved(
            ctx(params, command), params["payload"], is_human=_human_verified()
        )
        return {"receipt": receipt.to_dict()}

    return {
        "approval.decide": approval_decide,
        "approval.revoke": approval_revoke,
        "verification.record_review": verification_record_review,
        "dataset.review": dataset_review,
        "decision.record": decision_record,
        "knowledge.promote": knowledge_promote,
        "delivery.attest_absent": delivery_attest_absent,
        "module.adopt": module_adopt,
        "attempt.settle_unobserved": attempt_settle_unobserved,
    }


def _query_handler(
    services: KernelServices,
    principal: str,
    capabilities: frozenset[str],
    *,
    capability_describe: Callable[[ResolvedScope], dict[str, Any]] | None = None,
    profile_reader=None,
) -> Callable[[str, dict[str, Any]], dict[str, Any]]:
    queries = services.queries

    def handler(query: str, params: dict[str, Any]) -> dict[str, Any]:
        scope = _request_scope(services, params, principal=principal, capabilities=capabilities)
        require_scope(services.store, scope, READ_CAPABILITY)
        payload = params["payload"]
        requested = params.get("as_of_seq")
        page = params.get("page_token")
        if requested is not None and query in {
            "capabilities.describe", "supervisor.report", "supervisor.events",
        }:
            # Runtime configuration and process telemetry have no Store history.
            raise KernelError(as_of_unavailable())
        if page is not None and query not in {"project.timeline", "approvals.queue"}:
            raise KernelError(invalid_input(f"{query} does not support page_token"))
        with queries._read_tx():
            env = queries._envelope(snapshot_only=requested is not None or page is not None)
            as_of = env.resolve_as_of(requested)
            if query in V1_1_SYNC_QUERIES:
                # Protocol 1.1.0 aggregate read: one fixed as_of, set-based
                # index+delta+body reads, explicit budget gaps. The outer
                # envelope keeps the frozen v1 freshness/completeness shape.
                sync_payload = dict(payload)
                if query == "records.changed_since":
                    sync_payload.update(inline="none", mandatory_refs=[])
                elif query == "records.get":
                    ref = payload["object_ref"]
                    known = [{**{key: ref[key] for key in ("object_type", "object_id", "revision_id")},
                              "digest": payload["known_digest"]}] if "known_digest" in payload else []
                    sync_payload = {
                        "purpose": payload["purpose"], "inline": "mandatory",
                        "mandatory_refs": [ref], "known_digests": known,
                        "watermark": {"commit_seq": str(as_of), "event_index": 0},
                        "max_body_bytes": payload.get("max_body_bytes", 65536),
                    }
                data, required_missing = build_sync(
                    services.store.conn, services.store.project_id, sync_payload,
                    as_of=as_of, include_index=query == "context.sync",
                    session_id=scope.session_id,
                )
                data["manifest"]["query"] = query
                envelope = env.finalize(
                    query,
                    {},
                    as_of_seq=as_of,
                    extra_gaps=data["gaps"],
                    required_missing=required_missing,
                    legacy_keys=False,
                )
                envelope["data"] = data
                return envelope
            if query == "project.overview":
                return queries.project_overview(as_of_seq=requested, session_id=scope.session_id)
            if query == "project.timeline":
                return queries.project_timeline(
                    payload.get("object_type"), as_of_seq=requested, page_token=page,
                    session_id=scope.session_id,
                )
            if query == "project.trace":
                return queries.project_trace(
                    payload["root_ref"], payload["direction"], payload["max_depth"],
                    as_of_seq=requested, session_id=scope.session_id,
                )
            if query == "requirements.coverage":
                return queries.requirements_coverage(
                    payload.get("requirement_refs"), as_of_seq=requested
                )
            if query == "attempts.compare":
                return queries.attempts_compare(payload["task_ref"], as_of_seq=requested)
            if query == "approvals.queue":
                return queries.approvals_queue(
                    payload.get("status"), as_of_seq=requested, page_token=page
                )
            if query == "environment.report":
                return queries.environment_report(payload["task_ref"], as_of_seq=requested)
            if query == "archive.status":
                return queries.archive_status(payload["manifest_ref"], as_of_seq=requested)
            if query == "command.receipt":
                if payload["receipt_domain"] != "project":
                    raise KernelError(
                        capability_unavailable("identity receipt store is not configured")
                    )
                data = queries.command_receipt(
                    scope.principal_id, payload["idempotency_key"],
                    as_of_seq=as_of, session_id=scope.session_id,
                )
            elif query == "operation.status":
                data = queries.operation_status(payload["operation_id"], as_of_seq=as_of)
            elif query == "events.read":
                after = payload["after"]
                data = queries.events_read(
                    Cursor(str(after["commit_seq"]), int(after["event_index"])),
                    as_of_seq=as_of,
                    limit=int(payload["limit"]),
                    session_id=scope.session_id,
                )
            elif query == "context.resolve":
                data = resolve_headless_context(
                    services.store, services.knowledge, payload, as_of_seq=as_of,
                    session_id=scope.session_id,
                )
            elif query == "knowledge.search":
                data = search_knowledge(
                    services.store,
                    payload,
                    as_of_seq=as_of,
                    shared_configured=services.knowledge_shared_sink is not None,
                )
                envelope = env.finalize(
                    query, {}, as_of_seq=as_of, extra_gaps=list(data["gaps"])
                )
                envelope["data"] = data
                return envelope
            elif query == "context.render":
                data = ContextRenderService(
                    services.store, services.knowledge.meter, session_id=scope.session_id,
                ).render(payload, as_of_seq=as_of)
            elif query == "dataset.preview":
                data = services.corpus.preview(scope, payload, as_of_seq=as_of)
            elif query == "module.describe":
                data = services.module_identity.describe(payload["module_id"], as_of_seq=as_of)
            elif query == "module.validate":
                from .application.execution_flow.architecture_dependency import (
                    ArchitectureBridgeError,
                )
                from .application.module_decoupling import assess_module_decoupling

                # The repository files and registry used by the analyzer have
                # no historical mapping to project Store commits.
                if requested is not None:
                    raise KernelError(as_of_unavailable())
                try:
                    data = assess_module_decoupling(
                        services.store, payload["repo_root"], payload["module_id"]
                    )
                except (ArchitectureBridgeError, FileNotFoundError) as exc:
                    raise KernelError(
                        reference_not_found(
                            f"module.validate requires project-package/docs/modules/registry.json under repo_root ({exc})"
                        )
                    ) from exc
                except ValueError as exc:
                    raise KernelError(reference_not_found(str(exc))) from exc
            elif query == "execution.records":
                data = execution_records(
                    services.store,
                    record_types=payload.get("record_types"),
                    limit=payload.get("limit", 100),
                    as_of_seq=as_of,
                )
            elif query == "execution_flow.task_workflow":
                data = task_workflow(services, scope, payload, as_of_seq=as_of,
                                     snapshot_only=requested is not None)
            elif query == "evidence.read":
                data = evidence_read(
                    services.store,
                    payload,
                    provider=getattr(services.evidence, "provider", None),
                    as_of_seq=as_of if requested is not None else None,
                )
            elif query == "capabilities.describe":
                if capability_describe is None:
                    raise KernelError(
                        unsupported_command("query 'capabilities.describe' not wired")
                    )
                data = capability_describe(scope)
            elif query == "skills.relevant":
                data = skills_relevant(services.semantic_records, scope, payload, as_of_seq=as_of)
            elif query == "profile.view":
                if profile_reader is None:
                    raise KernelError(
                        unsupported_command("query 'profile.view' requires a configured profile_root")
                    )
                data = profile_reader.view(scope, as_of_seq=requested)
            elif query == "supervisor.report":
                supervisor = getattr(services, "supervisor", None)
                if supervisor is None:
                    raise KernelError(unsupported_command("query 'supervisor.report' is not wired"))
                data = supervisor.report()
            elif query == "supervisor.events":
                supervisor = getattr(services, "supervisor", None)
                if supervisor is None:
                    raise KernelError(unsupported_command("query 'supervisor.events' is not wired"))
                events = supervisor.events()
                data = {"events": events, "total": len(events)}
            else:
                raise KernelError(unsupported_command(f"query {query!r} not wired"))
            envelope = env.finalize(query, {}, as_of_seq=as_of)
            envelope["data"] = data
            return envelope

    return handler


#: Read capability required by the query surface.
READ_CAPABILITY = "project.read"

_CORPUS_CONDITIONAL_COMMANDS = frozenset(
    {"dataset.build", "dataset.export", "artifacts.plan_cleanup", "dataset.review"}
)
_EXPERIMENTAL_NAMES = frozenset(V1_1_EXTRA_COMMANDS) | {
    "execution_flow.task_workflow",
    "capabilities.describe",
    "skills.relevant",
    "profile.view",
}


def _provider_supports(provider, *methods: str) -> bool:
    return all(callable(getattr(provider, method, None)) for method in methods)


def _command_dependencies(services: KernelServices) -> tuple[dict, dict]:
    """Describe dependencies that do not require a command's payload or record heads."""
    attempt = services.attempt
    executor, caps = attempt.executor, services.executor_capabilities or {}
    actions = set(caps.get("supported_actions", ()))
    start_port = _provider_supports(executor, "start", "poll") and (
        not actions or bool({"start", "attempt.start"} & actions)
    )
    legacy_run = (ModePolicy.allows_unstarted_executor(services.mode)
                  and not hasattr(executor, "start") and _provider_supports(executor, "run"))
    start_configured = bool(caps) and (start_port or legacy_run)
    if ModePolicy.requires_os_enforced_provider(services.mode):
        start_configured = start_configured and caps.get("supported_sandbox_level") == "os_enforced"
    delivery = services.delivery.provider
    delivery_target = bool(getattr(delivery, "sink_ids", None)) and _provider_supports(delivery, "target_matches")
    dispatch = services.execution_flow_dispatch
    adapter = dispatch.dispatch_adapter
    trusted_hosts = any(host.get("host_id") and host.get("provider_id")
                        for host in dispatch.trusted_host_principals.values())
    send_observation = trusted_hosts and _provider_supports(adapter, "query_send")
    branch_observation = _provider_supports(adapter, "observe")
    attempt_observation = _provider_supports(adapter, "reconcile")
    trusted_sources = any(services.trusted_provider_principals.get(principal)
                          for principal in attempt.trusted_result_principals)
    checker = services.check_provider
    check_configured = _provider_supports(checker, "run") if hasattr(checker, "run") else callable(checker)
    requirements = {
        "attempt.start": (start_configured and attempt.artifact_storage is not None,
                          "attempt start requires an executor and artifact storage"),
        "attempt.settle": (trusted_sources, "no trusted source result producer is configured"),
        "source.ingest": (services.artifacts is not None, "source artifact storage is not configured"),
        "delivery.apply": (delivery_target and _provider_supports(delivery, "apply"),
                           "delivery publication provider and target are not configured"),
        "execution_flow.dispatch.send": (trusted_hosts and _provider_supports(adapter, "send"),
                                         "send requires a dispatch adapter and trusted target host binding"),
        "execution_flow.dispatch.reconcile": (
            send_observation or branch_observation or attempt_observation,
            "no trusted send, branch or attempt observation method is configured",
        ),
        "dataset.export": (services.corpus.sink_root is not None, "dataset sink is not configured"),
    }
    if services.legacy is not None:
        requirements["legacy.import"] = (
            _provider_supports(services.legacy.snapshot_provider, "read_snapshot")
            and any(services.legacy.trusted_snapshot_producers.values()),
            "legacy import requires a snapshot provider and trusted snapshot producer",
        )
    variants = {
        "attempt.cancel": {
            "record_intent": (True, None),
            "cancel_provider_execution": (caps.get("can_cancel") and _provider_supports(executor, "cancel"),
                                          "executor cancellation is not configured"),
        },
        "attempt.reconcile": {
            "without_provider_handle": (True, None),
            "observe_provider_handle": (bool(caps) and _provider_supports(executor, "reconcile"),
                                        "executor observation is not configured"),
        },
        "verification.run": {
            "optional_checks": (True, None),
            "required_checks": (check_configured, "required checks need a configured check provider"),
        },
        "delivery.request": {
            "without_required_artifacts": (True, None),
            "with_required_artifacts": (services.delivery.artifact_storage is not None,
                                       "required delivery artifacts need artifact storage"),
        },
        "delivery.apply": {
            "without_required_artifacts": (True, None),
            "with_required_artifacts": (services.delivery.artifact_storage is not None,
                                       "required delivery artifacts need artifact storage"),
        },
        "delivery.reconcile": {
            "recorded_evidence": (True, None),
            "observe_provider": (delivery_target and _provider_supports(delivery, "observe"),
                                 "delivery effect observation provider and target are not configured"),
        },
        "execution_flow.dispatch.reconcile": {
            "pending_send": (send_observation, "send observation needs query_send and a trusted target host binding"),
            "branch_observation": (branch_observation, "dispatch adapter does not implement observe"),
            "bound_attempt_observation": (attempt_observation, "dispatch adapter does not implement reconcile"),
        },
    }
    blockers = {name: reason for name, (ready, reason) in requirements.items() if not ready}
    return blockers, variants


def _describe_variant(available: bool, reason: str | None) -> dict[str, Any]:
    if available:
        return {"state": "available", "reason_code": "ok"}
    return {"state": "unavailable", "reason_code": "not_configured", "reason": reason}


def _capability_describe_factory(
    services: KernelServices,
    *,
    enabled_commands: list[str],
    context_render_v2: bool,
    profile_view_enabled: bool,
    new_contracts: bool = True,
) -> Callable[[ResolvedScope], dict[str, Any]]:
    """Build the G2 capability-describe snapshot for one composed server.

    ``reason_code`` is the single source the frontend renders; it is derived
    from composition facts only (registration flags, configured providers,
    granted capabilities) — never from a static frontend catalog. Availability
    is evaluated for this handle; input, head and external evidence checks stay
    with execution.
    """

    enabled = frozenset(enabled_commands)
    corpus_ok = services.enable_corpus
    # Conditional commands still belong to the describe universe so their
    # absence is explainable.
    commands = sorted(
        set(MACHINE_COMMANDS)
        | set(HUMAN_ENTRY_COMMANDS)
        | {"project.bind", "legacy.import", "records.commit_batch"}
    )
    queries = sorted(
        set(QUERY_NAMES)
        | set(V1_1_EXTRA_QUERIES)
        | set(CONDITIONAL_QUERIES)
    )

    evidence = services.evidence.provider
    restore_target = getattr(evidence, "restore_target_info", None)
    provider_requirements = {
        "environment.probe": (
            services.environment_capabilities,
            services.environment.provider is not None,
            "environment provider is not configured",
        ),
        "artifact.register": (
            services.evidence_capabilities,
            bool(getattr(evidence, "artifact_available", False))
            and _provider_supports(evidence, "register_artifact")
            and bool(services.evidence.trusted_staging_principals),
            "artifact storage and a trusted staging producer are required",
        ),
        "archive.export": (
            services.evidence_capabilities,
            bool(getattr(evidence, "sink_ids", None)) and _provider_supports(evidence, "archive"),
            "archive sink is not configured",
        ),
        "archive.repair": (
            services.evidence_capabilities,
            bool(getattr(evidence, "sink_ids", None)) and _provider_supports(evidence, "archive"),
            "archive sink is not configured",
        ),
        "backup.create": (
            services.evidence_capabilities,
            bool(getattr(evidence, "backup_available", False)) and _provider_supports(evidence, "backup"),
            "backup root is not configured",
        ),
        "restore.apply": (
            services.evidence_capabilities,
            ModePolicy.allows_offline_store_replace(services.mode)
            and bool(getattr(evidence, "backup_available", False))
            and restore_target is not None
            and restore_target.get("restore_mode") != "controlled_replacement"
            and _provider_supports(evidence, "restore"),
            "Disaster recovery requires test mode, backup storage and an isolated restore target",
        ),
    }
    provider_blockers = {}
    for name, (declared, configured, reason) in provider_requirements.items():
        if not configured:
            provider_blockers[name] = reason
        elif declared is not None and name not in declared["supported_actions"]:
            provider_blockers[name] = f"the configured provider does not declare support for {name}"
    # Business-revision restore is a ledger operation. Only disaster
    # recovery uses the evidence provider and target.
    disaster_recovery_blocker = provider_blockers.pop("restore.apply", None)
    command_blockers, variants = _command_dependencies(services) if enabled else ({}, {})
    variants["restore.plan"] = {
        "business_revision": (True, None),
        "disaster_recovery": (ModePolicy.allows_offline_store_replace(services.mode) and restore_target is not None,
                              "disaster recovery planning requires test mode and a configured restore target"),
    }
    variants["restore.apply"] = {
        "business_revision": (True, None),
        "disaster_recovery": (disaster_recovery_blocker is None, disaster_recovery_blocker),
    }
    query_variants = {
        "evidence.read": {
            "metadata": (True, None),
            "verified_bytes": (
                bool(getattr(evidence, "artifact_available", False))
                and isinstance(getattr(evidence, "storage", None), ArtifactStorage),
                "verified byte access requires configured artifact storage",
            ),
        },
        "command.receipt": {
            "project": (True, None),
            "identity": (False, "read identity receipts through the standalone identity server"),
        },
    }

    def invocation_blocker(name: str, scope: ResolvedScope) -> tuple[str, str] | None:
        if name in {"execution_flow.capture_root", "execution_flow.check"}:
            if scope.principal_id not in services.execution_flow_candidates.checker.trusted_checker_principals:
                return "not_authorized", "invocation principal is not a trusted checker"
        elif name == "source.ingest" and not services.source_bindings.get(scope.principal_id):
            return "not_authorized", "invocation principal is not bound to a source stream"
        elif name == "execution_flow.host.consume":
            return services.execution_flow_dispatch.consume_unavailability(scope)
        return None

    def command_entry(name: str, scope: ResolvedScope, write_blocker: str | None) -> dict[str, Any]:
        entry: dict[str, Any] = {"name": name, "kind": "command"}
        if name in _CORPUS_CONDITIONAL_COMMANDS and not corpus_ok:
            code, reason = "not_configured", "corpus is disabled in this deployment"
        elif name == "project.bind" and services.project_binding is None:
            code, reason = "not_configured", "identity_registry is not configured"
        elif name == "legacy.import" and services.legacy is None:
            code, reason = "not_configured", "legacy_config is not configured (test-only import)"
        elif name in enabled:
            capability = COMMAND_CAPABILITIES.get(name)
            if capability is not None and not scope.has(capability):
                code, reason = "not_authorized", f"capability {capability!r} is required"
            elif name == "records.commit_batch" and not any(
                scope.has(COMMAND_CAPABILITIES[item]) for item in BATCH_REUSABLE_COMMANDS
            ):
                code, reason = "not_authorized", "batch requires a grant for at least one reusable command"
            elif write_blocker is not None:
                code, reason = "not_authorized", write_blocker
            elif name in command_blockers:
                code, reason = "not_configured", command_blockers[name]
            elif name in provider_blockers:
                code, reason = "not_configured", provider_blockers[name]
            else:
                code, reason = invocation_blocker(name, scope) or ("ok", None)
            if capability is not None:
                entry["capability"] = capability
        elif name in HUMAN_ONLY_COMMANDS:
            code, reason = "not_authorized", "human-only command; use the trusted human entry"
        else:
            code, reason = "not_registered", None
        entry["state"] = "available" if code == "ok" else "unavailable"
        entry["reason_code"] = code
        if reason is not None:
            entry["reason"] = reason
        if name in variants and (code == "ok" or name == "execution_flow.dispatch.reconcile"
                                 and code == "not_configured"):
            entry["variants"] = {
                variant: _describe_variant(ready, detail)
                for variant, (ready, detail) in variants[name].items()
            }
            if name == "restore.apply" and disaster_recovery_blocker is not None:
                entry["reason"] = f"Business revision restore is available. {disaster_recovery_blocker}"
        if name in _EXPERIMENTAL_NAMES:
            entry["experimental"] = True
        return entry

    def query_entry(name: str, granted: frozenset[str]) -> dict[str, Any]:
        entry: dict[str, Any] = {"name": name, "kind": "query"}
        v1_registered = name in QUERY_NAMES and (name != "dataset.preview" or corpus_ok)
        v1_1_registered = new_contracts and (
            name in V1_1_EXTRA_QUERIES
            or (name == "profile.view" and profile_view_enabled)
            or (name == "context.render" and context_render_v2)
        )
        if not v1_registered and not v1_1_registered:
            if name == "dataset.preview":
                code, reason = "not_configured", "corpus is disabled in this deployment"
            elif name == "context.render":
                code, reason = "not_configured", "enable_context_render_v2 is false"
            elif name == "profile.view":
                code, reason = "not_configured", "profile_root is not configured"
            elif not new_contracts:
                code, reason = "not_registered", "protocol 1.1.0 is not enabled on this server"
            else:
                code, reason = "not_registered", None
        elif "project.read" not in granted:
            code, reason = "not_authorized", "capability 'project.read' is required"
        else:
            code, reason = "ok", None
        entry["state"] = "available" if code == "ok" else "unavailable"
        entry["reason_code"] = code
        if reason is not None:
            entry["reason"] = reason
        if code == "ok" and name in query_variants:
            entry["variants"] = {
                variant: _describe_variant(ready, detail)
                for variant, (ready, detail) in query_variants[name].items()
            }
        if name in _EXPERIMENTAL_NAMES:
            entry["experimental"] = True
        return entry

    def describe(scope: ResolvedScope) -> dict[str, Any]:
        write_blocker = None
        if enabled:
            try:
                require_project_write(services.store, services.identity_registry)
            except KernelError as exc:
                write_blocker = exc.error.message
        capabilities_list = [command_entry(name, scope, write_blocker) for name in commands]
        capabilities_list += [query_entry(name, scope.capabilities) for name in queries]
        available = sum(1 for item in capabilities_list if item["state"] == "available")
        return {
            "schema": "capabilities.describe/1",
            "project_id": services.store.project_id,
            "protocol_version": "1.1.0",
            "capabilities": capabilities_list,
            "counts": {"available": available, "total": len(capabilities_list)},
        }

    return describe


def build_server(
    store: Store,
    *,
    principal: str,
    capabilities: frozenset[str] = frozenset(),
    mode: Mode,
    executor: Any | None = None,
    delivery_provider: DeliveryProvider | None = None,
    bundle_exporter: BundleExporter | None = None,
    contexts: InvocationContextRegistry | None = None,
    artifact_root: Path | str | None = None,
    dataset_sink_root: Path | str | None = None,
    dataset_policies: Mapping[str, Any] | None = None,
    dataset_purposes: Mapping[str, str] | None = None,
    receipt_ledger: Any | None = None,
    limits: Limits | None = None,
    check_provider: Callable | None = None,
    enable_corpus: bool = False,
    environment_provider=None,
    evidence_config: Mapping[str, Any] | None = None,
    source_bindings: Mapping[str, Any] | None = None,
    trusted_provider_principals: Mapping[str, Iterable[str]] | None = None,
    legacy_config: Mapping[str, Any] | None = None,
    identity_registry=None,
    knowledge_shared_sink: Any | None = None,
    new_contracts: bool = True,
    enable_context_render_v2: bool = False,
    approval_ttl_seconds: int | None = None,
    execution_flow_trusted_checker_principals: Iterable[str] | None = None,
    execution_flow_dispatch_adapter: Any | None = None,
    execution_flow_trusted_host_principals: Mapping[str, Mapping[str, str]] | None = None,
    require_latest_dispatch_draft: bool = False,
    module_trusted_human_principals: Iterable[str] | None = None,
    delivery_trusted_human_check_principals: Iterable[str] | None = None,
    attempt_settlement_principals: Iterable[str] | None = None,
    profile_root: Path | str | None = None,
) -> ProtocolServer:
    """Machine entry with explicitly configured delivery effects.

    ``delivery_provider`` supplies the sink port. ``bundle_exporter`` configures
    its filesystem implementation; the two options are mutually exclusive.
    Omitting both leaves delivery application unavailable.

    Trust whitelists are per-integration inputs and are forwarded verbatim:
    ``delivery_trusted_human_check_principals`` (who may attest a human review
    check), ``execution_flow_trusted_checker_principals`` (who may run the
    floated checker chain), ``module_trusted_human_principals`` (who may adopt a
    module) and ``attempt_settlement_principals`` (who may close an unobservable
    attempt as failed). Each defaults to empty, which means "nobody": the
    corresponding action stays available but refuses every caller.

    ``new_contracts`` enables the co-deployed protocol 1.1.0 surface
    (``records.commit_batch`` + ``context.sync``) on top of the unchanged v1
    surface. It defaults to ``True``; ``False`` leaves both 1.1.0 capability
    lists empty so every 1.1.0 request is UNSUPPORTED_COMMAND. The v1
    ``initialize`` output is a strict subset of the frozen catalog either way,
    because v1.1-only commands are filtered out of the v1 answer.

    ``enable_context_render_v2`` explicitly enables the additive 2.0.0 query
    surface. It defaults off and does not change the frozen v1 initialize result.
    """
    mode = ModePolicy.require(mode)
    if contexts is None:
        raise ValueError("a trusted InvocationContextRegistry is required")
    services = KernelServices(
        store,
        mode=mode,
        executor=executor,
        delivery_provider=delivery_provider,
        bundle_exporter=bundle_exporter,
        artifact_root=artifact_root,
        dataset_sink_root=dataset_sink_root,
        dataset_policies=dataset_policies,
        dataset_purposes=dataset_purposes,
        check_provider=check_provider,
        enable_corpus=enable_corpus,
        environment_provider=environment_provider,
        evidence_config=evidence_config,
        source_bindings=source_bindings,
        trusted_provider_principals=trusted_provider_principals,
        legacy_config=legacy_config,
        identity_registry=identity_registry,
        knowledge_shared_sink=knowledge_shared_sink,
        approval_ttl_seconds=approval_ttl_seconds,
        execution_flow_trusted_checker_principals=execution_flow_trusted_checker_principals,
        execution_flow_dispatch_adapter=execution_flow_dispatch_adapter,
        execution_flow_trusted_host_principals=execution_flow_trusted_host_principals,
        require_latest_dispatch_draft=require_latest_dispatch_draft,
        module_trusted_human_principals=module_trusted_human_principals,
        delivery_trusted_human_check_principals=delivery_trusted_human_check_principals,
        attempt_settlement_principals=attempt_settlement_principals,
    )
    context_resolver = contexts.resolve if contexts is not None else None
    # Everything this build can serve, before any version filtering.
    enabled_commands = [
        c
        for c in MACHINE_COMMANDS
        if enable_corpus or c not in {"dataset.build", "dataset.export", "artifacts.plan_cleanup"}
    ]
    if services.project_binding is not None:
        enabled_commands.append("project.bind")
    if services.legacy is not None:
        enabled_commands.append("legacy.import")
    # The v1 answer advertises only names the frozen v1 envelope can express;
    # v1.1-only commands stay on the 1.1 list below.
    supported_commands = [c for c in enabled_commands if c in V1_COMMAND_NAMES]
    supported_queries = sorted(
        q for q in QUERY_NAMES if enable_corpus or q != "dataset.preview"
    )

    # Protocol 1.1.0 is an incremental transport surface over the same server.
    # One canonical, de-duplicated list feeds the advertisement below and the
    # capability breakdown inside initialize_extras, so the two cannot disagree.
    v1_1_commands = list(
        dict.fromkeys([*enabled_commands, "records.commit_batch", *V1_1_EXTRA_COMMANDS])
    )

    def initialize_extras(protocol_version: str) -> dict[str, Any]:
        """Additive 1.1.0 initialize fields: what this session may really call.

        The frozen v1 result is unchanged; a 1.1.0 negotiation additionally
        reports the registered commands/queries filtered by the session's
        configured capabilities, so a host with only ``project.read`` no longer
        has to discover ``capability 'design.write' is required`` by calling.
        Missing execution providers still surface as CAPABILITY_UNAVAILABLE at
        call time; this list is capability-based, not provider-based.
        """
        if protocol_version != PROTOCOL_VERSION_V1_1:
            return {}
        granted = frozenset(capabilities)
        authorized_commands = []
        for command in v1_1_commands:
            capability = COMMAND_CAPABILITIES.get(command)
            if capability is None:  # records.commit_batch adds no capability
                authorized_commands.append(command)
            elif capability in granted:
                authorized_commands.append(command)
        unavailable_commands = sorted(set(v1_1_commands) - set(authorized_commands))
        # The negotiated 1.1.0 result swaps the top-level supported_queries to
        # the additive surface (protocol.initialize_result), so the
        # authorized/unavailable breakdown must be computed over that same
        # full set. Computing it over the v1-only list left the ten additive
        # queries in neither list — supported but neither authorized nor
        # unavailable (20261101-kernel-interface-packaging, breakpoint 6).
        query_surface = list(dict.fromkeys([*supported_queries, *V1_1_EXTRA_QUERIES]))
        if profile_reader is not None:
            query_surface.append("profile.view")
        if new_contracts:
            authorized_queries = [q for q in query_surface if "project.read" in granted]
            unavailable_queries = sorted(set(query_surface) - set(authorized_queries))
        else:
            authorized_queries = []
            unavailable_queries = []
        # Machine-readable unavailability reasons, so a host can tell WHICH
        # capability to grant instead of probing. Additive negotiation fields
        # (negotiation_v1 schema extended by 20261101-kernel-interface-packaging).
        unavailable_command_details = []
        for name in unavailable_commands:
            detail: dict[str, Any] = {"name": name, "reason_code": "not_authorized"}
            capability = COMMAND_CAPABILITIES.get(name)
            if capability is not None:
                detail["capability"] = capability
            unavailable_command_details.append(detail)
        unavailable_query_details = [
            {
                "name": name,
                "reason_code": "not_authorized",
                "reason": "capability 'project.read' is required",
            }
            for name in unavailable_queries
        ]
        return {
            "authorized_commands": sorted(authorized_commands),
            "unavailable_commands": unavailable_commands,
            "unavailable_command_details": unavailable_command_details,
            "authorized_queries": sorted(authorized_queries),
            "unavailable_queries": unavailable_queries,
            "unavailable_query_details": unavailable_query_details,
        }

    # Protocol 1.1.0 is an incremental transport surface over the same server.
    # Default empty lists mean "not enabled" and preserve pre-1.1 behavior.
    supported_commands_v1_1: list[str] = []
    supported_queries_v1_1: list[str] = []
    supported_queries_v2: list[str] = []
    if new_contracts:
        supported_commands_v1_1 = list(v1_1_commands)
        # Globally sorted so the negotiated top-level list and the
        # authorized/unavailable breakdown cannot disagree by ordering alone.
        supported_queries_v1_1 = sorted(
            dict.fromkeys([*supported_queries, *V1_1_EXTRA_QUERIES])
        )
    if enable_context_render_v2:
        supported_queries_v2 = [*supported_queries, "context.render"]

    # G11: the profile read exists only when the deployment explicitly trusts
    # this kernel with the claim-ledger root. No configured root means the
    # query is not registered at all (fail closed, no empty projection).
    profile_reader = None
    if profile_root is not None:
        from .profile.view import ProfileLedgerReader

        profile_reader = ProfileLedgerReader(profile_root, store=store)
    if new_contracts and profile_reader is not None:
        supported_queries_v1_1 = [*supported_queries_v1_1, "profile.view"]

    capability_describe = _capability_describe_factory(
        services,
        enabled_commands=supported_commands_v1_1,
        context_render_v2=enable_context_render_v2,
        profile_view_enabled=profile_reader is not None,
        new_contracts=new_contracts,
    )
    return ProtocolServer(
        mode=mode.value,
        provider_capabilities=services.provider_capabilities,
        supported_commands=supported_commands,
        supported_queries=supported_queries,
        supported_commands_v1_1=supported_commands_v1_1,
        supported_queries_v1_1=supported_queries_v1_1,
        supported_queries_v2=supported_queries_v2,
        initialize_extras=initialize_extras,
        allowlist=MACHINE_COMMAND_ALLOWLIST,
        human_only_commands=HUMAN_ONLY_COMMANDS,
        context_resolver=context_resolver,
        receipt_ledger=receipt_ledger,
        store_replay_commands={"delivery.apply"},
        command_authorizer=lambda command, params: _authorize_project_command(
            services, command, params, principal=principal, capabilities=capabilities
        ),
        limits=limits,
        command_handlers=_machine_handlers(services, principal, frozenset(capabilities)),
        query_handler=_query_handler(
            services,
            principal,
            frozenset(capabilities),
            capability_describe=capability_describe,
            profile_reader=profile_reader,
        ),
    )


def build_human_server(
    store: Store,
    *,
    principal: str,
    capabilities: frozenset[str] = frozenset(),
    mode: Mode,
    executor: Any | None = None,
    delivery_provider: DeliveryProvider | None = None,
    bundle_exporter: BundleExporter | None = None,
    contexts: InvocationContextRegistry | None = None,
    artifact_root: Path | str | None = None,
    dataset_sink_root: Path | str | None = None,
    dataset_policies: Mapping[str, Any] | None = None,
    dataset_purposes: Mapping[str, str] | None = None,
    limits: Limits | None = None,
    check_provider: Callable | None = None,
    enable_corpus: bool = False,
    environment_provider=None,
    evidence_config: Mapping[str, Any] | None = None,
    source_bindings: Mapping[str, Any] | None = None,
    trusted_provider_principals: Mapping[str, Iterable[str]] | None = None,
    identity_registry=None,
    knowledge_shared_sink: Any | None = None,
    module_trusted_human_principals: Iterable[str] | None = None,
    module_assessment_repo_root: Path | str | None = None,
    attempt_settlement_principals: Iterable[str] | None = None,
    delivery_trusted_human_check_principals: Iterable[str] | None = None,
) -> ProtocolServer:
    """Trusted human entry: only the human-decision commands, never machine ones.

    Every request requires a project-bound handle from the trusted registry.
    Human decisions additionally require verified interaction evidence.
    Delivery providers use the same explicit configuration as ``build_server``.
    Module adoption recomputes assessment evidence from ``module_assessment_repo_root``.

    The two human-only convergence actions need their whitelists *here*: a
    module adoption (``module.adopt``) and an unobservable-attempt settlement
    (``attempt.settle_unobserved``) are dispatched by this server, so the
    integrator must be able to name the humans allowed to perform them. Without
    these parameters the entries were callable-but-always-refused — the machine
    entry could configure the whitelist but never reach the handler.
    """
    mode = ModePolicy.require(mode)
    if contexts is None:
        raise ValueError("a trusted InvocationContextRegistry is required")
    services = KernelServices(
        store,
        mode=mode,
        executor=executor,
        delivery_provider=delivery_provider,
        bundle_exporter=bundle_exporter,
        artifact_root=artifact_root,
        dataset_sink_root=dataset_sink_root,
        dataset_policies=dataset_policies,
        dataset_purposes=dataset_purposes,
        check_provider=check_provider,
        enable_corpus=enable_corpus,
        environment_provider=environment_provider,
        evidence_config=evidence_config,
        source_bindings=source_bindings,
        trusted_provider_principals=trusted_provider_principals,
        identity_registry=identity_registry,
        knowledge_shared_sink=knowledge_shared_sink,
        module_trusted_human_principals=module_trusted_human_principals,
        module_assessment_repo_root=module_assessment_repo_root,
        attempt_settlement_principals=attempt_settlement_principals,
        delivery_trusted_human_check_principals=delivery_trusted_human_check_principals,
    )
    # v1 answers stay inside the frozen catalog; module.adopt and
    # attempt.settle_unobserved are 1.1-only and are advertised below instead.
    human_v1_commands = [
        c
        for c in HUMAN_ENTRY_COMMANDS
        if c in V1_COMMAND_NAMES
        and c != "delivery.attest_absent"
        and (enable_corpus or c != "dataset.review")
    ]
    return ProtocolServer(
        mode=mode.value,
        provider_capabilities=services.provider_capabilities,
        supported_commands=human_v1_commands,
        supported_queries=[],
        allowlist=frozenset(HUMAN_ENTRY_COMMANDS),
        human_only_commands=frozenset(),
        context_resolver=contexts.resolve if contexts is not None else None,
        command_authorizer=lambda command, params: _authorize_project_command(
            services, command, params, principal=principal, capabilities=capabilities
        ),
        limits=limits,
        command_handlers=_human_handlers(services, principal, frozenset(capabilities)),
        supported_commands_v1_1=[
            c for c in HUMAN_ENTRY_COMMANDS if enable_corpus or c != "dataset.review"
        ],
        supported_queries_v1_1=[],
        query_handler=None,
    )


__all__ = [
    "HUMAN_ENTRY_COMMANDS",
    "HUMAN_ONLY_COMMANDS",
    "InvocationContextRegistry",
    "KernelServices",
    "MACHINE_COMMAND_ALLOWLIST",
    "MACHINE_COMMANDS",
    "QUERY_NAMES",
    "build_human_server",
    "build_identity_server",
    "build_server",
    "granted_capabilities",
]
