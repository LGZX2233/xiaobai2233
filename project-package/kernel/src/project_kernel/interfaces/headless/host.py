"""Trusted local machine-session composition and deterministic resource shutdown.

The OS launcher owns config and the private stdio channel. No human identities
are minted, and no provider is inferred or dynamically imported from config.
"""

from __future__ import annotations

import argparse
import inspect
import json
import sys
from copy import deepcopy
from pathlib import Path
from typing import Any
from uuid import uuid4

from ...application.design.service import DesignService
from ...application.security import require_project_write
from ...bootstrap import HOST_CAPABILITIES, build_server
from ...contracts import sha256_digest
from ...contracts.dto import CommandContext, ExpectedHead, ObjectRef, ResolvedScope
from ...contracts.enums import Mode
from ...contracts.errors import KernelError, required_fact_unknown
from ...data.identity.registry import IdentityRegistry
from ...data.store.store import Store
from ...evidence import ArtifactStorage
from ...evidence.archive import BundleExporter
from ...evidence.delivery_provider import BundleDeliveryProvider
from ...internal.environment_provider import PythonEnvironmentProbe
from ...knowledge.project_learning import ProjectLearning
from ...mode_policy import ModePolicy
from ..rpc.framing import decode_frame, encode_frame
from ..rpc.invocation import InvocationContextRegistry
from .artifact_capture import AttemptArtifactCapture, capture_enabled
from .client import HeadlessClient
from .deployment_resources import (
    delivery_configuration,
    describe_host_deployment,
    provision_delivery_target,
)
from .dispatch_confirmation import DispatchConfirmation
from .execution_host import checker_principals, compose_execution_host, compose_executor
from .integration_inputs import prepare_integration_inputs
from .project_experience import read_project_experience
from .project_impact import read_project_impact
from .task_resources import (
    prepare_task_resources,
    sqlite_control_paths,
    technical_configuration,
    with_native_task_strategies,
)


class _NativeExecutionBridge:
    """The session's three native activation operations."""

    def __init__(self, provider, require_write):
        self._provider = provider
        self._require_write = require_write

    def launch_marker(self, batch_id, branch_id):
        return self._provider.launch_marker(batch_id, branch_id)

    def claim(self, *, batch_id, branch_id, offer_token):
        self._require_write()
        return self._provider.claim(batch_id=batch_id, branch_id=branch_id, offer_token=offer_token)

    def report(self, *, activation_id, status, **details):
        self._require_write()
        return self._provider.report(activation_id=activation_id, status=status, **details)


class MachineSession:
    """Own one Store, machine handle and explicit source/provider finalizers.

    A flush failure yields unknown and is never retried by close(). Store closure
    still runs. The callbacks must persist authentic source facts themselves.
    """

    def __init__(
        self,
        store: Store,
        *,
        principal: str,
        capabilities,
        mode: Mode,
        session_id: str | None = None,
        enable_context_render_v2: bool = False,
        profile_root=None,
        final_flush=None,
        close_providers=None,
        deployment_config=None,
        artifact_capture=None,
        native_execution=None,
        native_preflight_principal=None,
        identity_registry=None,
        **providers,
    ):
        mode = ModePolicy.require(mode)
        capabilities = tuple(capabilities)
        # Every capability string is validated against HOST_CAPABILITIES, the
        # union of the frozen v1 enum and the additive 1.1.0 write-side strings
        # (knowledge.write, module.*, execution_flow.contract.write). The
        # canonical FULL grant for a negotiated session is
        # bootstrap.granted_capabilities(protocol_version); explicit subsets
        # stay allowed for least-privilege deployments.
        if not set(capabilities) <= HOST_CAPABILITIES:
            raise ValueError("unknown machine capability")
        self.store = store
        self._identity_registry = identity_registry
        self.contexts = InvocationContextRegistry()
        self._principal = principal
        self._mode = mode
        self._capabilities = capabilities
        capture_is_enabled = capture_enabled(
            artifact_capture, mode=mode.value, capabilities=capabilities,
            artifact_root=providers.get("artifact_root"),
        )
        if session_id is not None and (not isinstance(session_id, str) or not session_id):
            raise ValueError("session_id must be a non-empty trusted session identifier")
        self._session_id = session_id
        if not isinstance(enable_context_render_v2, bool):
            raise ValueError("enable_context_render_v2 must be a boolean")
        self._enable_context_render_v2 = enable_context_render_v2
        self._handle = self.contexts.mint(
            principal, capabilities, project_id=store.project_id, connection_id=session_id
        )
        self.server = build_server(
            store,
            principal=principal,
            capabilities=frozenset(capabilities),
            contexts=self.contexts,
            mode=mode,
            enable_context_render_v2=enable_context_render_v2,
            profile_root=profile_root,
            identity_registry=identity_registry,
            **providers,
        )
        self.client = HeadlessClient(
            self.request, project_id=store.project_id, invocation_context_id="host-bound"
        )
        # Launcher-only seam for MCP discovery. It does not add a mutable RPC,
        # leak executor plans/credentials, or let a model select its own roots.
        raw_deployment = deployment_config or {}
        self._task_resources = deepcopy(raw_deployment.get("task_resources"))
        self._technical_control_roots = _technical_control_roots(raw_deployment)
        self._native_preflight_principal = native_preflight_principal
        self._deployment_config = {
            key: deepcopy(raw_deployment[key])
            for key in ("delivery", "artifact_root", "environment") if key in raw_deployment
        }
        for key in ("executor", "execution_flow"):
            if isinstance(raw_deployment.get(key), dict):
                plans = raw_deployment[key].get("plans", {})
                self._deployment_config[key] = {"kind": raw_deployment[key].get("kind"),
                                                "strategies": sorted(plans) if isinstance(plans, dict) else []}
                if key == "execution_flow" and raw_deployment[key].get("consume_frozen_on_send"):
                    self._deployment_config[key]["managed_worker"] = raw_deployment[key]["principal"]
        bindings = getattr(providers.get("execution_flow_dispatch_adapter"), "dispatch_bindings", None)
        self._native_bindings = bindings
        if getattr(bindings, "batch_acceptance", False) and "execution_flow" in self._deployment_config:
            self._deployment_config["execution_flow"]["preflight"] = {
                "batch_acceptance": True,
                "independent_checker": "configured" if bindings.independent_checker else "not_configured",
                "before_snapshot": "required_for_exact_branch_root",
            }
            if bindings.integration_strategy_id is not None:
                self._deployment_config["execution_flow"]["preflight"]["integration_strategy_id"] = bindings.integration_strategy_id
        self.client.host_discovery = self.host_discovery
        if {"project.read", "knowledge.write"} <= set(capabilities):
            self.client.current_knowledge_head = lambda object_id: store.get_head("knowledge", object_id, "current")
        trusted_checkers = providers.get("execution_flow_trusted_checker_principals")
        artifact_root = providers.get("artifact_root")
        if trusted_checkers and artifact_root and {"project.read", "attempt.execute"} <= set(capabilities):
            from ...application.execution_flow.candidates import (
                CHECKED_CANDIDATE_CAPABILITY,
                ExecutionFlowCandidateService,
            )
            from ...evidence.artifact_store import read_only_artifact_verifier

            service = ExecutionFlowCandidateService(
                store, trusted_checker_principals=trusted_checkers,
                artifact_verifier=read_only_artifact_verifier(artifact_root),
            )
            checked_scope = ResolvedScope(store.project_id, store.store_id, principal,
                                          frozenset(capabilities) | {CHECKED_CANDIDATE_CAPABILITY},
                                          mode.value, session_id=session_id)

            def prepare_checked_candidate(payload, idempotency_key):
                self.require_project_write()
                context = CommandContext(checked_scope, f"checked-{uuid4().hex}", idempotency_key, sha256_digest(payload))
                return {"receipt": service.prepare_checked_candidate(context, payload).to_dict()}

            self.client.prepare_checked_candidate = prepare_checked_candidate
        if "project.read" in capabilities:
            self.client.read_project_experience = self.project_experience
            self.client.project_learning = self.project_learning
        if isinstance(self._task_resources, dict) and self._task_resources.get("enabled") is True:
            self.client.prepare_task_resources = self.prepare_task_resources
        if native_execution is not None:
            self.client.native_execution = _NativeExecutionBridge(native_execution, self.require_project_write)
            if "project.read" in capabilities:
                self.client.read_project_impact = self.project_impact
            if "project.read" in capabilities and {"dispatch.confirm", "design.write"}.intersection(capabilities):
                adapter = providers.get("execution_flow_dispatch_adapter")
                bindings = getattr(adapter, "dispatch_bindings", None)
                self.client.dispatch_confirmation = DispatchConfirmation(
                    store, validate_draft=getattr(bindings, "validate_draft", None),
                )
        if capture_is_enabled:
            scope = ResolvedScope(store.project_id, store.store_id, principal,
                                  frozenset(capabilities), mode.value)
            capture = AttemptArtifactCapture(store, providers["artifact_root"], scope)

            def capture_artifacts(attempt_ref, paths):
                self.require_project_write()
                return capture.capture(attempt_ref, paths)

            self.client.capture_artifacts = capture_artifacts
            if (getattr(bindings, "integration_strategy_id", None) is not None
                    and {"project.read", "design.write", "dispatch.confirm", "attempt.execute"} <= set(capabilities)):
                self._integration = (scope, bindings, capture.storage)
                self.client.prepare_integration_inputs = self.prepare_integration_inputs
        self._final_flush = final_flush
        self._close_providers = close_providers
        self._close_result = None
        self._closed = False

    def require_project_write(self) -> None:
        if self._closed:
            raise OSError("machine session is closed")
        require_project_write(self.store, self._identity_registry)

    def host_discovery(self, *, limit=100) -> dict:
        """Return current read-only deployment resources for this bound handle."""
        if self._closed:
            raise OSError("machine session is closed")
        scope = ResolvedScope(self.store.project_id, self.store.store_id, self._principal,
                              frozenset(self._capabilities), self._mode.value)
        return describe_host_deployment(self.store, scope, self._deployment_config, limit=limit)

    def project_impact(self, **selection) -> dict:
        if self._closed:
            raise OSError("machine session is closed")
        scope = ResolvedScope(self.store.project_id, self.store.store_id, self._principal,
                              frozenset(self._capabilities), self._mode.value)
        return read_project_impact(self.store, scope, **selection)

    def project_experience(self, **selection) -> dict:
        if self._closed:
            raise OSError("machine session is closed")
        scope = ResolvedScope(self.store.project_id, self.store.store_id, self._principal,
                              frozenset(self._capabilities), self._mode.value)
        return read_project_experience(self.store, scope, **selection)

    def project_learning(self, *, action, **payload) -> dict:
        if self._closed:
            raise OSError("machine session is closed")
        scope = ResolvedScope(self.store.project_id, self.store.store_id, self._principal,
                              frozenset(self._capabilities), self._mode.value)
        learning = ProjectLearning(self.store, scope)
        handler = {"recall": learning.recall, "draft": learning.draft, "deliver": learning.record_delivery,
                   "use": learning.record_use, "declare": learning.declare_use}[action]
        if action != "recall":
            self.require_project_write()
        return handler(**payload)

    def prepare_task_resources(self, *, task_ref=None) -> dict | None:
        """Trusted host entry point; no machine RPC may request preparation."""
        if self._closed:
            raise OSError("machine session is closed")
        if isinstance(self._task_resources, dict) and self._task_resources.get("enabled") is True:
            self.require_project_write()
        prepared = prepare_task_resources(self, self._task_resources, task_ref=task_ref,
                                          control_roots=self._technical_control_roots)
        if self._native_preflight_principal and task_ref is not None and prepared is not None:
            prepared["preflight_snapshots"] = {
                strategy: self._capture_before(root)
                for strategy, root in prepared.get("strategy_root_refs", {}).items()
                if strategy != self._native_bindings.integration_strategy_id
            }
        return prepared

    def prepare_integration_inputs(self, *, packet_ref, strategy_id, sources) -> dict:
        """Trusted local entry; no machine RPC authorizes filesystem preparation."""
        if self._closed:
            raise OSError("machine session is closed")
        if not hasattr(self, "_integration"):
            raise ValueError("native integration input preparation is unavailable for this session")
        self.require_project_write()
        result = prepare_integration_inputs(self.store, *self._integration,
                                            packet_ref=packet_ref, strategy_id=strategy_id, sources=sources)
        if self._native_preflight_principal:
            manifest = result["input_manifest_ref"]
            row = self.store.get_revision(ObjectRef.from_dict(manifest))
            result["preflight_snapshot"] = self._capture_before(row["payload"]["execution_root_ref"], manifest)
        return result

    def _capture_before(self, raw_root, input_manifest=None):
        row = self.store.get_revision(ObjectRef.from_dict(raw_root))
        if row is None:
            raise KernelError(required_fact_unknown("prepared root is missing before independent capture"))
        root = {**raw_root, "digest": row["digest"]}
        snapshot_id = "prepared-root-" + sha256_digest([root, input_manifest])
        scope = ResolvedScope(self.store.project_id, self.store.store_id, self._native_preflight_principal,
                              frozenset({"project.read", "verification.review"}), self._mode.value)
        payload = {"snapshot_id": snapshot_id, "execution_root_ref": root}
        ctx = CommandContext(scope, snapshot_id, snapshot_id, sha256_digest(payload))
        receipt = self._native_bindings.checker.capture_root(ctx, payload)
        if receipt.error is not None:
            raise KernelError(receipt.error)
        return receipt.object_refs[0].to_dict()

    def _publish_technical_rules(self, payload, key, digest, heads):
        self.require_project_write()
        scope = ResolvedScope(self.store.project_id, self.store.store_id, self._principal,
                              frozenset(self._capabilities), self._mode.value)
        expected = tuple(ExpectedHead(ObjectRef.from_dict(head["object_ref"]), head["pointer_name"],
                                      head["expected_head_version"]) for head in heads)
        # The launcher digest uses its own namespace. A machine RPC with the
        # same key cannot match it and invoke the normal approval-refresh hook.
        ctx = CommandContext(scope, key, key, digest, expected_heads=expected)
        return DesignService(self.store).publish_technical_rules(ctx, payload).to_dict()

    def request(self, frame: bytes) -> bytes:
        if self._closed:
            raise OSError("machine session is closed")
        request = decode_frame(frame)
        if request.get("method") in {"kernel.command", "kernel.query"} and isinstance(
            request.get("params"), dict
        ):
            if self.contexts.resolve(self._handle) is None:
                self._handle = self.contexts.mint(
                    self._principal, self._capabilities, project_id=self.store.project_id,
                    connection_id=self._session_id,
                )
            request["params"]["invocation_context_id"] = self._handle
        return self.server.handle_line(encode_frame(request))

    def close(self) -> dict:
        if self._close_result is not None:
            return deepcopy(self._close_result)
        result = {"status": "succeeded", "source_flush": "not_configured", "errors": []}
        # Set before callbacks: close is idempotent even if a callback re-enters.
        self._close_result = result
        for name, callback in (
            ("source_flush", self._final_flush),
            ("providers", self._close_providers),
        ):
            if callback is None:
                continue
            try:
                if inspect.iscoroutinefunction(callback):
                    raise TypeError("finalizers must be synchronous")
                observation = callback()
                if inspect.isawaitable(observation):
                    if inspect.iscoroutine(observation):
                        observation.close()
                    raise TypeError("finalizers must be synchronous")
                if observation is not None and (
                    not isinstance(observation, dict) or observation.get("status") != "succeeded"
                ):
                    raise RuntimeError("finalizer did not confirm success")
                result[name] = "succeeded"
            except Exception as exc:
                result[name] = "unknown"
                result["status"] = "unknown"
                result["errors"].append({"phase": name, "type": type(exc).__name__})
        self._closed = True
        self.contexts.revoke(self._handle)
        try:
            self.store.close()
        except Exception as exc:
            result["status"] = "unknown"
            result["errors"].append({"phase": "store", "type": type(exc).__name__})
        return deepcopy(result)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()


def _absolute_dir(value: Any, label: str) -> Path:
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label} must be a non-empty absolute path string")
    path = Path(value)
    if not path.is_absolute():
        raise ValueError(f"{label} must be an absolute path")
    return path


def _technical_control_roots(config):
    roots = [config[key] for key in ("artifact_root", "profile_root", "dataset_sink_root")
             if config.get(key) is not None]
    for section, key in (("delivery", "exports_root"), ("identity_registry", "data_root")):
        block = config.get(section)
        if isinstance(block, dict) and block.get(key) is not None:
            roots.append(block[key])
    return tuple(roots)


def _build_config_providers(config: dict) -> dict:
    """Construct only the kernel's built-in providers from explicit config.

    No dynamic import and no inference: each optional key maps to exactly one
    shipped class so the documented entry can reach the execution segments
    (delivery target, artifact storage, environment probe) without writing
    Python composition. Custom executors/checkers stay a ``MachineSession``
    integrator concern; the built-in execution-flow worker is selected by a
    separate explicit, test-only configuration.
    """
    providers: dict = {}
    artifact_root = config.get("artifact_root")
    if artifact_root is not None:
        providers["artifact_root"] = _absolute_dir(artifact_root, "artifact_root")
    ttl = config.get("approval_ttl_seconds")
    if ttl is not None:
        if not isinstance(ttl, int) or isinstance(ttl, bool) or ttl <= 0:
            raise ValueError("approval_ttl_seconds must be a positive integer")
        providers["approval_ttl_seconds"] = ttl
    environment = config.get("environment")
    if environment is not None:
        if environment != {"kind": "python"}:
            raise ValueError('environment supports only {"kind": "python"}')
        providers["environment_provider"] = PythonEnvironmentProbe()
    delivery = config.get("delivery")
    if delivery is not None:
        settings = delivery_configuration(delivery, ModePolicy.parse(config["mode"]))
        if artifact_root is None:
            raise ValueError("delivery requires artifact_root for bundle byte storage")
        exports_root = Path(settings["exports_root"])
        exporter = BundleExporter(
            exports_root, ArtifactStorage(_absolute_dir(artifact_root, "artifact_root"))
        )
        providers["delivery_provider"] = BundleDeliveryProvider(exporter)
    # G12/G13: corpus and identity binding become config-addressable through
    # shipped classes only; structured policies/purposes stay integrator-only.
    if config.get("enable_corpus") is not None:
        if not isinstance(config["enable_corpus"], bool):
            raise ValueError("enable_corpus must be a boolean")
        providers["enable_corpus"] = config["enable_corpus"]
    if config.get("dataset_sink_root") is not None:
        providers["dataset_sink_root"] = _absolute_dir(
            config["dataset_sink_root"], "dataset_sink_root"
        )
    registry = config.get("identity_registry")
    if registry is not None:
        if (
            not isinstance(registry, dict)
            or set(registry) != {"data_root"}
            or not isinstance(registry["data_root"], str)
        ):
            raise ValueError('identity_registry supports only {"data_root": <absolute path>}')
        providers["identity_registry"] = IdentityRegistry(
            _absolute_dir(registry["data_root"], "identity_registry.data_root")
        )
    return providers


def open_session(config: dict) -> MachineSession:
    required = {"store_path", "project_id", "store_id", "principal", "capabilities", "mode"}
    optional = {
        "enable_context_render_v2",
        "artifact_root",
        "approval_ttl_seconds",
        "environment",
        "delivery",
        "enable_corpus",
        "dataset_sink_root",
        "identity_registry",
        "profile_root",
        "execution_flow",
        "execution_flow_checker_principals",
        "executor",
        "artifact_capture",
        "task_resources",
        "require_persisted_identity",
        "workbench_capabilities",
    }
    if (
        not isinstance(config, dict)
        or not required <= set(config)
        or not set(config) <= required | optional
        or not isinstance(config["capabilities"], list)
        or config.get("workbench_capabilities", []) not in ([], ["verification.review"])
        or ("enable_context_render_v2" in config and not isinstance(config["enable_context_render_v2"], bool))
        or ("enable_corpus" in config and not isinstance(config["enable_corpus"], bool))
        or ("require_persisted_identity" in config and not isinstance(config["require_persisted_identity"], bool))
    ):
        raise ValueError(
            "host config requires store_path/project_id/store_id/principal/capabilities/mode; "
            "optional enable_context_render_v2, artifact_root, approval_ttl_seconds, "
            'environment ({"kind": "python"}), delivery ({"kind": "bundle", "exports_root": ..., '
            '"provision_target"?: bool, "target_id"?: str}), '
            "enable_corpus, dataset_sink_root, identity_registry ({\"data_root\": ...}), profile_root, "
            "execution_flow, executor, artifact_capture, execution_flow_checker_principals, task_resources "
            "require_persisted_identity or workbench_capabilities"
        )
    mode = ModePolicy.parse(config["mode"])
    if (
        not all(
            isinstance(value, str) and value
            for key, value in config.items()
            if key not in {"capabilities", "workbench_capabilities", "mode", "enable_context_render_v2", "enable_corpus",
                           "identity_registry", "environment", "delivery", "approval_ttl_seconds",
                           "execution_flow", "execution_flow_checker_principals", "executor",
                           "artifact_capture", "task_resources", "require_persisted_identity"}
        )
        or not all(
            isinstance(value, str) and value in HOST_CAPABILITIES for value in config["capabilities"]
        )
    ):
        raise ValueError("invalid host identity, capability or mode")
    path = Path(config["store_path"])
    if not path.is_absolute():
        raise ValueError("store_path must be absolute")
    config = with_native_task_strategies(config)
    technical = technical_configuration(
        config.get("task_resources"), control_roots=(*sqlite_control_paths(path), *_technical_control_roots(config))
    )
    if technical["enabled"] and (mode != Mode.TEST or not {"project.read", "design.write", "rules.publish"}
                                 <= set(config["capabilities"])):
        raise ValueError("task_resources requires test mode and project.read, design.write, rules.publish capabilities")
    profile_root = config.get("profile_root")
    if profile_root is not None:
        profile_root = _absolute_dir(profile_root, "profile_root")
        if not profile_root.is_dir():
            raise ValueError("profile_root must be an existing directory")
    store_options = {"require_identity": True} if config.get("require_persisted_identity") else {}
    store = Store.open_project(path, config["project_id"], config["store_id"], **store_options)
    identity_registry = close_providers = None
    session = None

    def close_resources():
        try:
            if close_providers is not None:
                return close_providers()
        finally:
            if identity_registry is not None:
                identity_registry.close()

    try:
        providers = _build_config_providers(config)
        identity_registry = providers.get("identity_registry")
        trusted_checkers = checker_principals(config.get("execution_flow_checker_principals", []))
        composition = compose_execution_host(store, config, mode, technical=technical) or compose_executor(store, config, mode)
        close_providers = composition.pop("close_providers", None)
        session = MachineSession(
            store,
            principal=config["principal"],
            capabilities=config["capabilities"],
            mode=mode,
            enable_context_render_v2=config.get("enable_context_render_v2", False),
            profile_root=profile_root,
            execution_flow_trusted_checker_principals=trusted_checkers,
            deployment_config=config,
            artifact_capture=config.get("artifact_capture"),
            close_providers=close_resources if identity_registry is not None else close_providers,
            **providers,
            **composition,
        )
        if technical["enabled"]:
            session.prepare_task_resources()
        delivery = config.get("delivery")
        if isinstance(delivery, dict) and delivery.get("provision_target") is True:
            session.require_project_write()
            provision_delivery_target(
                store, ResolvedScope(store.project_id, store.store_id, config["principal"],
                                     frozenset(config["capabilities"]), mode.value),
                config, providers.get("delivery_provider"),
            )
        return session
    except BaseException:
        if session is not None:
            session.close()
        else:
            try:
                close_resources()
            finally:
                store.close()
        raise


def main(argv=None):
    parser = argparse.ArgumentParser(description="Explicitly configured private machine stdio host")
    parser.add_argument("--config", required=True, type=Path)
    args = parser.parse_args(argv)
    session = open_session(json.loads(args.config.read_text(encoding="utf-8")))
    try:
        while frame := sys.stdin.buffer.readline(session.server.limits.max_frame_bytes + 1):
            if not frame.endswith(b"\n"):
                raise ValueError("oversized or incomplete host request")
            sys.stdout.buffer.write(session.request(frame))
            sys.stdout.buffer.flush()
    finally:
        result = session.close()
        print(json.dumps({"kernel_host_close": result}), file=sys.stderr, flush=True)
    return 0 if result["status"] == "succeeded" else 1


if __name__ == "__main__":
    raise SystemExit(main())
