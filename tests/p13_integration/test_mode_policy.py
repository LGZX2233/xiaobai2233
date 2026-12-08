import ast
import inspect
from pathlib import Path
from typing import get_type_hints

import pytest
from p01_store.helpers import make_store
from project_kernel import bootstrap
from project_kernel.application.attempt.service import _scope_snapshot
from project_kernel.bootstrap import KernelServices, build_human_server, build_server
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.enums import EvidenceMode, Mode
from project_kernel.interfaces.headless import host as headless_host
from project_kernel.interfaces.rpc.framing import decode_frame, encode_frame
from project_kernel.interfaces.rpc.invocation import (
    CURRENT_MACHINE_CONTEXT,
    InvocationContextRegistry,
)
from project_kernel.mode_policy import ModePolicy


@pytest.mark.parametrize(
    ("mode", "test_only_allowed"),
    ((Mode.TEST, True), (Mode.PRODUCTION, False)),
)
def test_mode_policy_table(mode, test_only_allowed):
    assert ModePolicy.allows_legacy_import(mode) is test_only_allowed
    assert ModePolicy.allows_test_evidence(mode, EvidenceMode.TEST) is test_only_allowed
    assert ModePolicy.allows_test_evidence(mode, EvidenceMode.PRODUCTION) is True
    assert ModePolicy.allows_offline_store_replace(mode) is test_only_allowed
    assert ModePolicy.allows_effect_receipt_reconcile(mode) is test_only_allowed
    assert ModePolicy.allows_unstarted_executor(mode) is test_only_allowed
    assert ModePolicy.allows_appcontainer(mode) is test_only_allowed
    assert ModePolicy.allows_test_delivery_target(mode) is test_only_allowed
    assert ModePolicy.requires_os_enforced_provider(mode) is (mode is Mode.PRODUCTION)
    assert ModePolicy.requires_project_binding(mode) is (mode is Mode.PRODUCTION)
    assert ModePolicy.requires_provider_attestation(mode, "directory_only") is (
        mode is Mode.PRODUCTION
    )
    assert ModePolicy.requires_provider_attestation(mode, "os_enforced") is True


@pytest.mark.parametrize(
    ("value", "expected"),
    (("test", Mode.TEST), ("production", Mode.PRODUCTION)),
)
def test_mode_policy_parses_configuration_values(value, expected):
    assert ModePolicy.parse(value) is expected


def test_mode_policy_rejects_unknown_configuration_value():
    with pytest.raises(ValueError, match="mode"):
        ModePolicy.parse("prod")


def test_mode_policy_requires_enum_for_runtime_entrypoints():
    assert ModePolicy.require(Mode.TEST) is Mode.TEST
    with pytest.raises(TypeError, match="Mode"):
        ModePolicy.require("test")


@pytest.mark.parametrize(
    ("factory", "args", "kwargs"),
    (
        (KernelServices, (object(),), {}),
        (
            build_server,
            (None,),
            {"principal": "owner", "contexts": InvocationContextRegistry()},
        ),
        (
            build_human_server,
            (None,),
            {"principal": "owner", "contexts": InvocationContextRegistry()},
        ),
        (
            headless_host.MachineSession,
            (None,),
            {"principal": "owner", "capabilities": ()},
        ),
    ),
)
def test_mode_is_required_on_kernel_entrypoints(factory, args, kwargs):
    with pytest.raises(TypeError, match="mode"):
        factory(*args, **kwargs)


@pytest.mark.parametrize(
    ("factory", "args", "kwargs"),
    (
        (KernelServices, (object(),), {"mode": "test"}),
        (
            build_server,
            (None,),
            {
                "principal": "owner",
                "contexts": InvocationContextRegistry(),
                "mode": "test",
            },
        ),
        (
            build_human_server,
            (None,),
            {
                "principal": "owner",
                "contexts": InvocationContextRegistry(),
                "mode": "test",
            },
        ),
        (
            headless_host.MachineSession,
            (None,),
            {"principal": "owner", "capabilities": (), "mode": "test"},
        ),
    ),
)
def test_kernel_entrypoints_reject_string_mode(factory, args, kwargs):
    with pytest.raises(TypeError, match="Mode"):
        factory(*args, **kwargs)


def test_kernel_entrypoint_annotations_use_mode_enum():
    entrypoints = (
        KernelServices.__init__,
        build_server,
        build_human_server,
        headless_host.MachineSession.__init__,
    )
    for entrypoint in entrypoints:
        assert inspect.signature(entrypoint).parameters["mode"].default is inspect.Parameter.empty
        assert get_type_hints(entrypoint)["mode"] is Mode


@pytest.mark.parametrize("mode", (Mode.TEST, Mode.PRODUCTION))
@pytest.mark.parametrize("factory", (build_server, build_human_server))
def test_initialize_mode_remains_a_json_string(factory, mode, tmp_path):
    store = make_store(tmp_path)
    try:
        server = factory(
            store,
            principal="host-owner",
            contexts=InvocationContextRegistry(),
            mode=mode,
        )
        result = server.initialize_result()
        assert type(result["mode"]) is str
        assert result["mode"] == mode.value
        assert decode_frame(encode_frame(result)) == result
    finally:
        store.close()


@pytest.mark.parametrize("mode", (Mode.TEST, Mode.PRODUCTION))
def test_request_scope_mode_remains_a_snapshot_json_string(mode, tmp_path):
    store = make_store(tmp_path)
    registry = InvocationContextRegistry()
    handle = registry.mint("host-owner", ("project.read",), project_id=store.project_id)
    token = CURRENT_MACHINE_CONTEXT.set(registry.resolve_required(handle))
    try:
        services = KernelServices(store, mode=mode)
        scope = bootstrap._request_scope(
            services,
            {"selector": {"project_id": store.project_id}},
            principal="ignored-builder-principal",
            capabilities=frozenset(),
        )
        assert services.mode is mode
        assert type(scope.mode) is str
        assert scope.mode == mode.value
        snapshot = _scope_snapshot(scope)
        assert sha256_digest(snapshot) == sha256_digest({**snapshot, "mode": mode.value})
    finally:
        CURRENT_MACHINE_CONTEXT.reset(token)
        store.close()


def test_runtime_mode_comparisons_are_centralized_in_policy():
    policy_path = Path(inspect.getfile(ModePolicy)).resolve()
    runtime_root = policy_path.parent
    violations = []
    for path in sorted(runtime_root.rglob("*.py")):
        if path == policy_path:
            continue
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Compare) and any(
                isinstance(value, ast.Constant) and value.value in ("test", "production")
                for value in ast.walk(node)
            ):
                violations.append(f"{path.relative_to(runtime_root)}:{node.lineno}")
    assert violations == [], f"Mode comparisons must use ModePolicy: {violations}"


def test_open_session_parses_mode_string_before_building_session(monkeypatch, tmp_path):
    captured = {}
    fake_store = object()
    config = {
        "store_path": str(tmp_path / "project.sqlite"),
        "project_id": "project-a",
        "store_id": "store-a",
        "principal": "host-owner",
        "capabilities": ["project.read"],
        "mode": "test",
    }
    monkeypatch.setattr(
        headless_host.Store,
        "open_project",
        lambda *_args: fake_store,
    )
    monkeypatch.setattr(
        headless_host,
        "MachineSession",
        lambda _store, **kwargs: captured.update(kwargs) or "session",
    )

    assert headless_host.open_session(config) == "session"
    assert captured["mode"] is Mode.TEST


def test_open_session_rejects_unknown_mode_before_opening_store(monkeypatch, tmp_path):
    opened = []
    config = {
        "store_path": str(tmp_path / "project.sqlite"),
        "project_id": "project-a",
        "store_id": "store-a",
        "principal": "host-owner",
        "capabilities": ["project.read"],
        "mode": "prod",
    }
    monkeypatch.setattr(
        headless_host.Store,
        "open_project",
        lambda *_args: opened.append(True),
    )

    with pytest.raises(ValueError, match="mode"):
        headless_host.open_session(config)
    assert opened == []
