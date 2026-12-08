"""Thin RPC client: the server owns authorization, receipts, state and effects.

A host injects a framed request/response transport and a trusted machine handle.
Timeout recovery reads the original receipt; it never starts another command.
No framework, session store, human approval tool or agent loop is created here.
"""

from __future__ import annotations

import json
import uuid
from copy import deepcopy
from typing import Any, Callable, Mapping

from ...contracts import (
    validate_command_payload,
    validate_context_render_result,
    validate_query_payload,
)
from ...contracts.resources import contracts_root
from ...contracts.validation import PROTOCOL_VERSION_V1_1, PROTOCOL_VERSION_V2
from ..rpc.framing import FrameError, decode_frame, encode_frame


def skill_manifest() -> dict[str, Any]:
    return json.loads(
        (contracts_root() / "headless/capability-matrix.v2.json").read_text(encoding="utf-8")
    )


class HeadlessError(RuntimeError):
    def __init__(self, error: Mapping[str, Any]):
        self.error = dict(error)
        super().__init__(str(error.get("message", "kernel request failed")))


class CommandRejected(HeadlessError):
    """A business rejection returned as ``receipt.status="rejected"``.

    The server answers a rejected command with a normal receipt (no JSON-RPC
    error), which callers easily misread as success. ``HeadlessClient.command``
    therefore raises this by default; pass ``raise_on_rejected=False`` to keep
    the raw-receipt behaviour, and read ``.receipt`` for the full receipt.
    """

    def __init__(self, receipt: Mapping[str, Any]):
        self.receipt = dict(receipt)
        error_block = receipt.get("error")
        error_block = error_block if isinstance(error_block, Mapping) else {}
        error = {
            "code": error_block.get("code") or "COMMAND_REJECTED",
            "message": error_block.get("message") or "command was rejected",
            "command": receipt.get("command"),
            "idempotency_key": receipt.get("idempotency_key"),
        }
        super().__init__(error)


class UnknownCommandOutcome(RuntimeError):
    def __init__(self, command: str, key: str, receipt=None):
        self.command = command
        self.idempotency_key = key
        self.receipt = receipt
        super().__init__(
            f"{command} outcome is unknown; inspect receipt for the original key {key}"
        )


class HeadlessClient:
    def __init__(
        self,
        transport: Callable[[bytes], bytes],
        *,
        project_id: str,
        invocation_context_id: str,
        telemetry=None,
    ):
        self.transport = transport
        self.project_id = project_id
        self._context_id = invocation_context_id
        self._manifest = skill_manifest()
        # Phase 0: optional counter. Every RPC is recorded and behavior is
        # unchanged when no telemetry object is supplied.
        self.telemetry = telemetry

    def _request(self, method, params, *, name=None):
        if self.telemetry is not None:
            try:
                self.telemetry.record_rpc(method, name, layer="kernel")
            except Exception:  # noqa: BLE001 - counters must never break an RPC
                pass
        rpc_id = "headless-" + uuid.uuid4().hex
        request = {"jsonrpc": "2.0", "id": rpc_id, "method": method, "params": params}
        response = decode_frame(self.transport(encode_frame(request)))
        if response.get("jsonrpc") != "2.0" or response.get("id") != rpc_id:
            raise FrameError("response does not match the request")
        if "error" in response:
            raise HeadlessError(response["error"].get("data", response["error"]))
        if not isinstance(response.get("result"), Mapping):
            raise FrameError("kernel response is missing an object result")
        return response["result"]

    def initialize(self):
        return self._request(
            "kernel.initialize",
            # Offering both lets a 1.1.0-enabled server advertise its
            # incremental surface (authorized_commands etc.); a v1-only server
            # still negotiates 1.0.0 exactly as before.
            {
                "client_id": "kernel-headless",
                "supported_protocol_versions": ["1.0.0", "1.1.0"],
            },
            name="initialize",
        )

    def _params(self):
        return {
            "protocol_version": "1.0.0",
            "selector": {"project_id": self.project_id},
            "invocation_context_id": self._context_id,
        }

    def _params_v1_1(self):
        """Envelope params for the additive protocol 1.1.0 transport surface."""
        return {
            "protocol_version": "1.1.0",
            "selector": {"project_id": self.project_id},
            "invocation_context_id": self._context_id,
        }

    def _params_v2(self):
        """Envelope params for explicitly enabled v2 host-internal queries."""
        return {
            "protocol_version": PROTOCOL_VERSION_V2,
            "selector": {"project_id": self.project_id},
            "invocation_context_id": self._context_id,
        }

    def query(self, skill, query, payload, *, as_of_seq=None, page_token=None):
        self._allow(skill, "queries", query)
        validate_query_payload(query, payload)
        params = {**self._params(), "query": query, "payload": deepcopy(payload)}
        if as_of_seq is not None:
            params["as_of_seq"] = str(as_of_seq)
        if page_token is not None:
            params["page_token"] = page_token
        return self._request("kernel.query", params, name=query)

    def query_v1_1(self, skill, query, payload, *, as_of_seq=None, page_token=None):
        """Send one additive 1.1.0 query through its skill manifest entry.

        ``query`` still goes through the skill manifest and the v1.1 payload
        schema, but travels in the 1.1.0 envelope — the frozen v1 envelope
        cannot name these queries (``capabilities.describe``, ``module.describe``,
        ``execution_flow.task_workflow``…), so :meth:`query` would send a
        1.0.0 negotiation the server must refuse. The dedicated sync-trio
        methods (:meth:`query_sync`, :meth:`changed_since`, :meth:`get_record`)
        remain the blessed path for their purpose-bearing payloads.
        """
        self._allow(skill, "queries", query)
        validate_query_payload(query, payload, PROTOCOL_VERSION_V1_1)
        params = {
            **self._params_v1_1(),
            "query": query,
            "payload": deepcopy(dict(payload)),
        }
        if as_of_seq is not None:
            params["as_of_seq"] = str(as_of_seq)
        if page_token is not None:
            params["page_token"] = page_token
        return self._request("kernel.query", params, name=query)

    def context_render(self, payload, *, as_of_seq=None):
        """Call the opt-in v2 renderer from trusted host code, not an MCP tool."""
        if not isinstance(payload, Mapping):
            raise ValueError("context.render payload must be a mapping")
        validate_query_payload("context.render", payload, PROTOCOL_VERSION_V2)
        params = {
            **self._params_v2(),
            "query": "context.render",
            "payload": deepcopy(dict(payload)),
        }
        if as_of_seq is not None:
            params["as_of_seq"] = str(as_of_seq)
        result = self._request("kernel.query", params, name="context.render")
        validate_context_render_result(result.get("data"))
        return result

    def query_sync(self, payload, *, as_of_seq=None):
        """Send one v1.1 ``context.sync`` query; the kernel validates the payload.

        This is a host-internal trusted call: it intentionally bypasses the v1
        skill manifest and v1 payload validators so the v1.1 contract (owned by
        the kernel surface) stays the single source of truth.
        """
        return self._query_v1_1("context.sync", payload, as_of_seq=as_of_seq)

    def changed_since(self, payload, *, as_of_seq=None):
        """Read one resumable delta page without an index or object bodies."""
        return self._query_v1_1("records.changed_since", payload, as_of_seq=as_of_seq)

    def get_record(self, object_ref, *, known_digest=None, as_of_seq=None,
                   purpose="pull required body", max_body_bytes=65536):
        """PULL one exact record; matching digest returns zero body bytes."""
        payload = {"purpose": purpose, "object_ref": deepcopy(object_ref),
                   "max_body_bytes": max_body_bytes}
        if known_digest is not None:
            payload["known_digest"] = known_digest
        return self._query_v1_1("records.get", payload, as_of_seq=as_of_seq)

    def search_knowledge(self, query, *, allow_shared=False, limit=10, as_of_seq=None):
        """Run the frozen v1 ``knowledge.search`` query from trusted host code.

        The v1 skill manifest maps this query to the ``knowledge.curate``
        skill, but trusted hosts call it directly; the frozen payload schema
        remains the single source of truth. ``allow_shared`` is reported back
        by the kernel when no shared sink is configured, instead of silently
        returning project-only results as if they were complete.

        Returns the flat result body — ``{"query", "allow_shared", "limit",
        "hits", "total", "truncated", "gaps"}`` — so callers read
        ``result["hits"]`` directly. The full read envelope (watermarks,
        freshness, completeness) is available from
        :meth:`search_knowledge_envelope`.
        """
        envelope = self.search_knowledge_envelope(
            query, allow_shared=allow_shared, limit=limit, as_of_seq=as_of_seq
        )
        data = envelope.get("data")
        if not isinstance(data, Mapping):
            raise FrameError("knowledge.search response is missing a result body")
        return data

    def search_knowledge_envelope(self, query, *, allow_shared=False, limit=10, as_of_seq=None):
        """Full read envelope for ``knowledge.search`` (see :meth:`search_knowledge`)."""
        if not isinstance(query, str) or not query:
            raise ValueError("query must be a non-empty string")
        payload = {"query": query, "allow_shared": bool(allow_shared), "limit": int(limit)}
        validate_query_payload("knowledge.search", payload)
        params = {**self._params(), "query": "knowledge.search", "payload": payload}
        if as_of_seq is not None:
            params["as_of_seq"] = str(as_of_seq)
        return self._request("kernel.query", params, name="knowledge.search")

    def _query_v1_1(self, query, payload, *, as_of_seq=None):
        if not isinstance(payload, Mapping):
            raise ValueError(f"{query} payload must be a mapping")
        params = {
            **self._params_v1_1(),
            "query": query,
            "payload": deepcopy(dict(payload)),
        }
        if as_of_seq is not None:
            params["as_of_seq"] = str(as_of_seq)
        return self._request("kernel.query", params, name=query)

    def command_batch(self, items, *, idempotency_key, expected_heads=()):
        """Send one v1.1 ``records.commit_batch`` command (one UoW, one receipt)."""
        if isinstance(items, (str, bytes)) or not isinstance(items, (list, tuple)):
            raise ValueError("items must be an array of batch items")
        params = {
            **self._params_v1_1(),
            "command": "records.commit_batch",
            "payload": {"items": deepcopy(list(items))},
            "idempotency_key": idempotency_key,
            "expected_heads": deepcopy(list(expected_heads)),
        }
        try:
            return self._request("kernel.command", params, name="records.commit_batch")
        except (OSError, FrameError) as exc:
            try:
                receipt = self.receipt(idempotency_key)
            except (OSError, FrameError, HeadlessError):
                receipt = None
            if receipt is not None:
                return {"receipt": receipt, "recovered_by": "command.receipt"}
            raise UnknownCommandOutcome("records.commit_batch", idempotency_key) from exc

    def receipt(self, idempotency_key):
        result = self.query(
            "records.reconcile",
            "command.receipt",
            {"receipt_domain": "project", "idempotency_key": idempotency_key},
        )
        data = result.get("data")
        return data.get("receipt") if isinstance(data, Mapping) else None

    def command(
        self,
        skill,
        command,
        payload,
        *,
        idempotency_key,
        expected_heads=(),
        raise_on_rejected=True,
        protocol="1.0.0",
    ):
        """Send one command and return ``{"receipt": ...}``.

        A business rejection used to come back as a normal result (the receipt
        carries ``status="rejected"``), which callers misread as success. The
        default now raises :class:`CommandRejected`; pass
        ``raise_on_rejected=False`` for the raw result. ``protocol="1.1.0"``
        reaches the incremental command surface (e.g. ``attempt.reconcile``,
        ``attempt.register_candidate``).
        """
        self._allow(skill, "commands", command)
        validate_command_payload(
            command, payload, PROTOCOL_VERSION_V1_1 if protocol == "1.1.0" else "1.0.0"
        )
        envelope = self._params_v1_1() if protocol == "1.1.0" else self._params()
        params = {
            **envelope,
            "command": command,
            "payload": deepcopy(payload),
            "idempotency_key": idempotency_key,
            "expected_heads": deepcopy(list(expected_heads)),
        }
        try:
            result = self._request("kernel.command", params, name=command)
        except (OSError, FrameError) as exc:
            try:
                receipt = self.receipt(idempotency_key)
            except (OSError, FrameError, HeadlessError):
                receipt = None
            if receipt is not None:
                result = {"receipt": receipt, "recovered_by": "command.receipt"}
            else:
                raise UnknownCommandOutcome(command, idempotency_key) from exc
        receipt = result.get("receipt") if isinstance(result, Mapping) else None
        if (
            raise_on_rejected
            and isinstance(receipt, Mapping)
            and receipt.get("status") == "rejected"
        ):
            raise CommandRejected(receipt)
        return result

    def skill_for(self, field, name):
        """Name of the declared skill that exposes ``name`` in ``field``."""
        for skill, descriptor in self._manifest["skills"].items():
            if name in descriptor.get(field, ()):
                return skill
        raise HeadlessError(
            {"code": "UNSUPPORTED_COMMAND", "message": f"no skill exposes {name}"}
        )

    def _allow(self, skill, field, name):
        descriptor = self._manifest["skills"].get(skill)
        if descriptor is None or name not in descriptor.get(field, ()):
            raise HeadlessError(
                {"code": "UNSUPPORTED_COMMAND", "message": f"{skill} does not expose {name}"}
            )
