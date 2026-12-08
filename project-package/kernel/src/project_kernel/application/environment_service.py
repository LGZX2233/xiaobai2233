"""Environment facts from an explicitly configured provider; no installation."""

import inspect
import uuid
from collections.abc import Mapping

from ..contracts import ObjectRef, sha256_digest
from ..contracts.dto import CommandContext
from ..contracts.errors import KernelError, capability_unavailable, invalid_input, stale_revision
from ..data.store.uow import UnitOfWork
from ..internal.environment_provider import (
    PythonEnvironmentProbe,  # noqa: F401  # compatibility re-export
)
from ..internal.provider_ports import EnvironmentProbe
from .design.references import checked_payload, exact, validate_refs
from .security import require_scope

_PROBE_RESULT_FIELDS = frozenset(
    {
        "status",
        "facts",
        "runtime_path",
        "checked_at",
        "probed_at",
        "probe_error",
        "state",
        "error",
    }
)


class _ProbeResultEncodingError(Exception):
    """The record encoder hit its nesting limit while appending the probe result."""


def _unknown_probe_result(error):
    # A diagnostic can itself contain characters the JSON encoder cannot store.
    error = error.encode("utf-8", errors="backslashreplace").decode("utf-8")
    facts = {"status": "unknown", "probe_error": error, "facts": []}
    return facts, sha256_digest(facts)


def _unserializable_probe_result(exc):
    return _unknown_probe_result(
        f"{type(exc).__name__}: environment probe result is not canonicalizable: {exc}"
    )


def _validate_probe_result(result):
    if not isinstance(result, Mapping):
        return _unknown_probe_result(
            f"TypeError: environment probe returned {type(result).__name__}, expected mapping"
        )
    try:
        facts = dict(result.items())
        return facts, sha256_digest(facts)
    except Exception as exc:
        return _unserializable_probe_result(exc)


def _adapt_probe(provider):
    """Bind the provider's call shape at composition without calling it."""
    if provider is None:
        return None
    probe = getattr(provider, "probe", None)
    if not callable(probe):
        raise ValueError("environment provider must expose a callable probe()")
    try:
        signature = inspect.signature(probe)
    except (TypeError, ValueError) as exc:
        raise ValueError("environment provider probe() must expose an inspectable signature") from exc
    try:
        full = signature.bind(None, None, None, None)
    except TypeError:
        full = None
    try:
        signature.bind(None)
    except TypeError:
        recipes_only = False
    else:
        recipes_only = True

    # If both forms bind, only the explicit frozen parameter mapping
    # selects the full port. Optional recipe-probe arguments keep their defaults.
    full_names = ("scope", "execution_root_ref", "requirement_refs", "recipe_refs")
    if full is not None and (not recipes_only or tuple(full.arguments) == full_names):
        return lambda recipes, *, scope, execution_root_ref, requirement_refs: probe(
            scope, execution_root_ref, requirement_refs, recipes
        )
    if recipes_only:
        return lambda recipes, **_context: probe(recipes)
    raise ValueError(
        "environment provider probe must accept probe(recipes) or the frozen "
        "EnvironmentPort shape probe(scope, execution_root_ref, requirement_refs, recipe_refs)"
    )


class EnvironmentService:
    def __init__(self, store, provider: EnvironmentProbe | None = None):
        self.store = store
        self.provider = provider
        self._probe = _adapt_probe(provider)

    def _read_probe_result(self, receipt, output):
        """Project the original operation's observation without replacing its receipt."""
        if not isinstance(output, dict) or receipt.status != "accepted" or not receipt.operation_id:
            return
        head = self.store.get_head("environment_probe", receipt.operation_id, "current")
        if head is None:
            return
        ref = ObjectRef(self.store.project_id, "environment_probe", receipt.operation_id, head["revision_id"])
        row = self.store.get_revision(ref)
        if row is None:
            return
        body = row["payload"]
        status = body.get("status", "unknown")
        output.update(status=status, result_ref=ref.to_dict())
        if status == "ready":
            output["environment_ref"] = ref.to_dict()
        if body.get("probe_error"):
            output["probe_error"] = body["probe_error"]

    def environment_probe(self, ctx, payload, *, probe_out=None):
        require_scope(self.store, ctx.scope, "attempt.execute")
        prepared = {}

        def cb(h):
            data = checked_payload("environment.probe", payload)
            validate_refs(self.store, data)
            exact(self.store, data["task_ref"], "task")
            root = exact(self.store, data["execution_root_ref"], "execution_root")[1]["payload"]
            if root.get("task_ref") != data["task_ref"]:
                raise KernelError(invalid_input("environment root is bound to a different exact task revision"))
            if self._probe is None:
                raise KernelError(capability_unavailable("environment provider is not configured"))
            recipes = [exact(self.store, r, "recipe")[1]["payload"] for r in data["recipe_refs"]]
            oid = "env-" + uuid.uuid4().hex[:16]
            ref = h.records.append_revision(
                "environment_probe",
                oid,
                {**data, "status": "pending", "mode": ctx.scope.mode},
                "environment_probe.v1",
            )
            h.records.publish_head(ref, "current")
            h.outcome.object_refs = (ref,)
            h.outcome.operation_id = oid
            prepared.update(data=data, recipes=recipes)

        uow = UnitOfWork(self.store, ctx, "environment.probe")
        receipt = uow.execute(cb)
        if receipt.status != "accepted" or not uow.did_commit:
            self._read_probe_result(receipt, probe_out)
            return receipt
        try:
            result = self._probe(
                prepared["recipes"],
                scope=ctx.scope,
                execution_root_ref=prepared["data"]["execution_root_ref"],
                requirement_refs=prepared["data"].get("requirement_refs", ()),
            )
        except Exception as exc:
            facts, result_digest = _unknown_probe_result(f"{type(exc).__name__}: {exc}")
        else:
            facts, result_digest = _validate_probe_result(result)

        def settle_result(facts, result_digest):
            def settle(h):
                oid = receipt.operation_id
                head = self.store.get_head("environment_probe", oid, "current")
                pending = receipt.object_refs[0]
                if head is None or head["revision_id"] != pending.revision_id:
                    raise KernelError(
                        stale_revision("original pending environment probe changed before its result")
                    )
                observations = {
                    key: value for key, value in facts.items() if key in _PROBE_RESULT_FIELDS
                }
                body = {
                    **prepared["data"],
                    **observations,
                    "mode": ctx.scope.mode,
                    "provider_result": facts,
                }
                try:
                    ref = h.records.append_revision(
                        "environment_probe", oid, body, "environment_probe.v1", parent_ref=pending
                    )
                except RecursionError as exc:
                    raise _ProbeResultEncodingError from exc
                h.records.publish_head(ref, "current", str(head["head_version"]))
                h.outcome.object_refs = (ref,)

            return UnitOfWork(
                self.store,
                CommandContext(
                    ctx.scope, ctx.command_id, receipt.operation_id + ":result", result_digest
                ),
                "environment.result",
            ).execute(settle)

        try:
            settled = settle_result(facts, result_digest)
        except _ProbeResultEncodingError as exc:
            # UnitOfWork rolls back the failed callback before propagating this error.
            unknown, digest = _unserializable_probe_result(exc.__cause__)
            settled = settle_result(unknown, digest)
        if settled.status == "rejected":
            raise KernelError(settled.error)
        self._read_probe_result(receipt, probe_out)
        return receipt
