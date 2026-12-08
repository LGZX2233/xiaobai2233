"""Host-side call aggregation over the headless kernel client (CALL-AMP-FIX-20261019).

One model step is a *host epoch*. By default the host may make at most one
aggregate ``sync``, one aggregate ``commit_batch`` and three body ``pull`` calls
(design §3.1; defaults in :data:`DEFAULT_BUDGET`). Overruns return an explicit
``CALL_BUDGET_EXCEEDED`` / ``BATCH_TOO_LARGE`` result, are counted in telemetry
and are never dropped silently.

When the kernel serves protocol ``1.1.0`` (``context.sync`` /
``records.commit_batch``) one aggregate call is exactly one RPC and a batch is
atomic. A v1-only kernel is served by composing existing v1 queries/commands;
that path is explicitly marked ``degraded`` and ``atomic: false``. The fallback
is selected by the kernel's ``UNSUPPORTED_COMMAND`` verdict, so the same host
code works before and after the v1.1 surface is enabled.

Uncertain writes stay in ``_pending``. Recovery reads the original receipt;
neither a new batch nor shutdown can overwrite or automatically replay them.
"""

from __future__ import annotations

import hashlib
import json
import time
from copy import deepcopy
from typing import Any

from .client import HeadlessError, UnknownCommandOutcome
from .telemetry import CallTelemetry

#: Per-epoch call budget and per-batch size limits (decisions table row 5).
DEFAULT_BUDGET = {
    "sync": 1,
    "commit": 1,
    "pull": 3,
    "recovery": 1,
    "max_items": 100,
    "max_bytes": 262144,
}

CALL_BUDGET_EXCEEDED = "CALL_BUDGET_EXCEEDED"
BATCH_TOO_LARGE = "BATCH_TOO_LARGE"
INVALID_INPUT = "INVALID_INPUT"
UNKNOWN_WRITE_CODES = frozenset({"UNKNOWN_OUTCOME", "COMMIT_OUTCOME_UNKNOWN", "EXTERNAL_OUTCOME_UNKNOWN"})

DEFAULT_PURPOSE = "assemble bounded agent context"
DEFAULT_PULL_PURPOSE = "pull required bodies only"
DEFAULT_MAX_ROWS = 200
DEFAULT_MAX_BODY_BYTES = 65536
DEFAULT_TOKEN_BUDGET = 4096
DEFAULT_MODEL_CONTEXT_LIMIT = 8192
DEFAULT_OUTPUT_RESERVE = 1024
EVENT_READ_LIMIT = 200
DECISIVE_OBJECT_TYPES = frozenset({"requirement", "acceptance", "approval", "decision"})
_EPOCH_KINDS = ("sync", "commit", "pull", "recovery")
_OBJECT_REF_FIELDS = ("project_id", "object_type", "object_id", "revision_id")


def _sha256(value: Any) -> str:
    material = json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def _error_dict(exc: Exception) -> dict[str, Any]:
    error = getattr(exc, "error", None)
    if isinstance(error, dict):
        return dict(error)
    return {"code": "CALL_FAILED", "message": type(exc).__name__}


def _budget_result(kind: str, budget: dict[str, Any]) -> dict[str, Any]:
    return {
        "ok": False,
        "error": {
            "code": CALL_BUDGET_EXCEEDED,
            "message": f"{kind} call budget exhausted for host epoch {budget['epoch']}",
            "kind": kind,
            "budget": budget,
        },
        "budget": budget,
    }


def _closed_result() -> dict[str, Any]:
    return {"ok": False, "error": {"code": "HOST_CLOSED", "message": "aggregator is closed"}}


class HostCallBudget:
    """Per-epoch call budget and per-batch limits for :class:`HostAggregator`."""

    def __init__(self, config=None):
        if config is None:
            config = {}
        if not isinstance(config, dict):
            raise ValueError("call_budget must be a mapping")
        unknown = sorted(set(config) - set(DEFAULT_BUDGET))
        if unknown:
            raise ValueError("unknown call_budget keys: " + ", ".join(unknown))
        limits = dict(DEFAULT_BUDGET)
        limits.update(config)
        for key, value in limits.items():
            if isinstance(value, bool) or not isinstance(value, int) or value < 0:
                raise ValueError(f"call_budget {key!r} must be a non-negative integer")
        if limits["max_items"] < 1 or limits["max_bytes"] < 1:
            raise ValueError("call_budget max_items and max_bytes must be positive")
        self.limits = limits
        self._epoch = 0
        self._used = {kind: 0 for kind in _EPOCH_KINDS}
        self._rejected = {kind: 0 for kind in _EPOCH_KINDS}

    @property
    def epoch(self) -> int:
        return self._epoch

    def new_epoch(self) -> int:
        """Start a new host epoch and reset the per-epoch counters."""
        self._epoch += 1
        self._used = {kind: 0 for kind in _EPOCH_KINDS}
        return self._epoch

    def take(self, kind: str) -> bool:
        """Consume one call of ``kind``; ``False`` means the budget is exhausted."""
        if kind not in self._used:
            raise ValueError(f"unknown call budget kind: {kind!r}")
        if self._used[kind] >= self.limits[kind]:
            return False
        self._used[kind] += 1
        return True

    def refund(self, kind: str) -> None:
        """Return an unsuccessful attempt so a recovery retry stays possible."""
        if kind not in self._used:
            raise ValueError(f"unknown call budget kind: {kind!r}")
        self._used[kind] = max(0, self._used[kind] - 1)

    def reject(self, kind: str) -> None:
        if kind not in self._rejected:
            raise ValueError(f"unknown call budget kind: {kind!r}")
        self._rejected[kind] += 1

    def check_batch(self, items: list[dict[str, Any]]) -> dict[str, Any] | None:
        """Return ``BATCH_TOO_LARGE`` when a batch exceeds item/byte limits."""
        if len(items) > self.limits["max_items"]:
            return {
                "code": BATCH_TOO_LARGE,
                "message": (
                    f"batch has {len(items)} items; the limit is {self.limits['max_items']}"
                ),
                "detail": {"max_items": self.limits["max_items"]},
            }
        size = len(
            json.dumps({"items": list(items)}, ensure_ascii=False, separators=(",", ":")).encode(
                "utf-8"
            )
        )
        if size > self.limits["max_bytes"]:
            return {
                "code": BATCH_TOO_LARGE,
                "message": (
                    f"batch serializes to {size} bytes; the limit is {self.limits['max_bytes']}"
                ),
                "detail": {"max_bytes": self.limits["max_bytes"], "actual_bytes": size},
            }
        return None

    def snapshot(self) -> dict[str, Any]:
        return {
            "epoch": self._epoch,
            "limits": dict(self.limits),
            "used": dict(self._used),
            "rejected": dict(self._rejected),
        }

    def restore(self, snapshot: dict[str, Any]) -> None:
        """Restore one persisted budget, rejecting incompatible or invalid state."""
        if not isinstance(snapshot, dict):
            raise ValueError("checkpoint budget must be an object")
        if snapshot.get("limits") != self.limits:
            raise ValueError("checkpoint budget limits do not match this host")
        epoch = snapshot.get("epoch")
        if isinstance(epoch, bool) or not isinstance(epoch, int) or epoch < 0:
            raise ValueError("checkpoint budget epoch must be a non-negative integer")

        restored: dict[str, dict[str, int]] = {}
        for field in ("used", "rejected"):
            values = snapshot.get(field)
            if not isinstance(values, dict) or set(values) != set(_EPOCH_KINDS):
                raise ValueError(f"checkpoint budget {field} must contain every call kind")
            if any(
                isinstance(value, bool) or not isinstance(value, int) or value < 0
                for value in values.values()
            ):
                raise ValueError(f"checkpoint budget {field} values must be non-negative integers")
            restored[field] = dict(values)
        if any(restored["used"][kind] > self.limits[kind] for kind in _EPOCH_KINDS):
            raise ValueError("checkpoint budget usage exceeds a configured limit")

        self._epoch = epoch
        self._used = restored["used"]
        self._rejected = restored["rejected"]


class HostAggregator:
    """Aggregate sync / commit / pull over one trusted :class:`HeadlessClient`."""

    def __init__(
        self, client, telemetry=None, *, new_contracts=True, budget=None, debounce_ms=300,
        on_decisive_change=None,
    ):
        self.client = client
        self._telemetry = telemetry if telemetry is not None else CallTelemetry()
        self.new_contracts = bool(new_contracts)
        self.budget = budget if isinstance(budget, HostCallBudget) else HostCallBudget(budget)
        self._contracts_available: bool | None = None
        self._as_of_seq = None
        self._watermark = None
        self._pending: dict[str, Any] | None = None
        self._pending_unknown = False
        self._queued_edits: list[dict[str, Any]] = []
        self._queued_batch_key: str | None = None
        self._queue_generation = 0
        if isinstance(debounce_ms, bool) or not isinstance(debounce_ms, int) or debounce_ms < 0:
            raise ValueError("debounce_ms must be a non-negative integer")
        self._debounce_ms = debounce_ms
        self._on_decisive_change = on_decisive_change
        self._notice_cursor: tuple[int, int] | None = None
        self._step_id = None
        self._boundary_step_id = None
        self._boundary_budget = None
        self._host_flushing = False
        self._known_digests = {}
        self._index_digest = None
        self._index_rows: list[dict[str, Any]] = []
        self._sync_scope = None
        self._closed = False
        self._close_result: dict[str, Any] | None = None
        # Phase 0: count every kernel RPC once, without changing client behavior.
        if getattr(client, "telemetry", None) is None:
            try:
                client.telemetry = self._telemetry
            except Exception:  # noqa: BLE001 - a foreign client may be read-only
                pass

    # -- introspection -----------------------------------------------------
    def telemetry(self) -> dict[str, Any]:
        """Return the Phase 0 counter snapshot collected by this aggregator."""
        return self._telemetry.snapshot()

    def budget_snapshot(self) -> dict[str, Any]:
        return self.budget.snapshot()

    def invalidate_read_snapshot(self) -> None:
        """Forget a pinned read after a trusted, definite ledger write receipt.

        This is not a step/epoch boundary or a claim that an external effect
        succeeded. Keep budgets, cursors and every unresolved write intact.
        """
        self._ensure_open()
        self._as_of_seq = None

    # -- aggregate read ----------------------------------------------------
    def sync(self, args: dict[str, Any] | None = None, *, new_epoch: bool = False) -> dict:
        """One bounded-epoch sync: v1.1 ``context.sync`` or a v1 composition."""
        self._ensure_open()
        args = dict(args or {})
        if "new_epoch" in args:
            raise ValueError("new_epoch is a trusted host option, not a model argument")
        if new_epoch:
            self.before_step(f"epoch-{self.budget.epoch + 1}")
        if self._boundary_step_id is not None:
            return self._step_not_ready()
        denied = self._take("sync")
        if denied is not None:
            return denied
        if self._v11_available():
            payload = self._sync_payload(args)
            as_of_seq = self._as_of_seq if self._as_of_seq is not None else args.get("as_of_seq")
            try:
                result = self._query_sync(payload, as_of_seq=as_of_seq)
            except HeadlessError as exc:
                if not self._degrade(exc):
                    raise
            else:
                view = self._sync_view(result)
                self._sync_scope = tuple(payload["object_types"])
                consumed = self._cursor_value(self._watermark)
                if self._notice_cursor is not None and consumed[0] >= self._notice_cursor[0]:
                    self._notice_cursor = None
                view["pending_notice"] = self._notice_cursor is not None
                return view
        return self._fallback_sync(args)

    # -- aggregate write ---------------------------------------------------
    def commit_batch(self, args: dict[str, Any] | None = None) -> dict:
        """Commit all edits of one epoch as one batch (atomic on v1.1)."""
        self._ensure_open()
        if self._boundary_step_id is not None and not self._host_flushing:
            return self._step_not_ready()
        args = dict(args or {})
        batch_key = args.get("batch_key")
        if not isinstance(batch_key, str) or not batch_key:
            return {
                "ok": False,
                "error": {
                    "code": INVALID_INPUT,
                    "message": "batch_key must be a non-empty string",
                },
            }
        items = args.get("items")
        if not isinstance(items, list) or not items:
            return {
                "ok": False,
                "error": {"code": INVALID_INPUT, "message": "items must be a non-empty array"},
            }
        normalized = self._normalize_items(items)
        if self._pending is not None:
            return {
                "ok": False,
                "error": {"code": "PENDING_BATCH", "message": "reconcile the original batch first"},
                "pending": True,
                "batch_key": self._pending["batch_key"],
            }
        overflow = self.budget.check_batch(normalized)
        if overflow is not None:
            self._telemetry.record_budget_rejection("batch", detail=overflow)
            return {
                "ok": False,
                "error": overflow,
                "receipt": None,
                "items": [],
                "batch_size": len(normalized),
                "budget": self.budget.snapshot(),
            }
        denied = self._take("commit")
        if denied is not None:
            return denied
        batch = {"batch_key": batch_key, "items": normalized}
        self._pending = deepcopy(batch)
        try:
            outcome = self._submit(batch)
        except UnknownCommandOutcome as exc:
            self._pending_unknown = True
            return {
                "ok": False,
                "error": {"code": "UNKNOWN_OUTCOME", "message": str(exc)},
                "pending": True,
                "batch_key": batch_key,
                "budget": self.budget.snapshot(),
            }
        except HeadlessError as exc:
            error = _error_dict(exc)
            # Outcome uncertain (retryable): keep the pending batch so flush can
            # retry the same stable keys. A deterministic refusal (invalid input,
            # permission, stale head) settles the batch and must not be retried.
            retryable = bool(error.get("retryable")) or error.get("code") in UNKNOWN_WRITE_CODES | {
                "TEMPORARY_UNAVAILABLE",
            }
            if error.get("code") in UNKNOWN_WRITE_CODES:
                self._pending_unknown = True
            if not retryable:
                self._pending = None
                self._pending_unknown = False
            return {
                "ok": False,
                "error": error,
                "receipt": None,
                "items": [],
                "atomic": self._v11_available(),
                "batch_size": len(normalized),
                "pending": retryable,
                "budget": self.budget.snapshot(),
            }
        if outcome.get("ok"):
            self._pending = None
            self._pending_unknown = False
            self._finish_commit(outcome)
        else:
            self._pending = None
            self._pending_unknown = False
            outcome.setdefault("receipt", None)
        outcome["batch_size"] = len(normalized)
        outcome["budget"] = self.budget.snapshot()
        return outcome

    # -- body pull ---------------------------------------------------------
    def pull(self, args: dict[str, Any] | None = None) -> dict:
        """Pull bodies for exact refs only; at most ``pull`` times per epoch."""
        self._ensure_open()
        if self._boundary_step_id is not None:
            return self._step_not_ready()
        args = dict(args or {})
        denied = self._take("pull")
        if denied is not None:
            return denied
        refs = self._normalize_refs(args.get("mandatory_refs"))
        if not refs:
            return {
                "ok": False,
                "error": {
                    "code": INVALID_INPUT,
                    "message": "mandatory_refs must contain at least one object ref",
                },
                "budget": self.budget.snapshot(),
            }
        if self._v11_available():
            payload = self._pull_payload(args, refs)
            as_of_seq = (
                self._as_of_seq if self._as_of_seq is not None else args.get("as_of_seq")
            )
            try:
                result = self._query_sync(payload, as_of_seq=as_of_seq)
            except HeadlessError as exc:
                if not self._degrade(exc):
                    raise
            else:
                return self._pull_view(result)
        return self._fallback_pull(args, refs)

    # -- lifecycle ---------------------------------------------------------
    def before_step(self, step_id: str) -> dict:
        """Advance only on a trusted, distinct host step; fail closed on pending writes."""
        self._ensure_open()
        if not isinstance(step_id, str) or not step_id:
            raise ValueError("step_id must be a non-empty string")
        if self._boundary_step_id is not None and step_id != self._boundary_step_id:
            raise HeadlessError(self._step_not_ready()["error"])
        if step_id == self._step_id and self._boundary_step_id is None:
            return {"status": "succeeded", "step_id": step_id, "reentered": True}
        previous_budget = self.budget
        if self._boundary_budget is not None:
            self.budget = self._boundary_budget
        try:
            flushed = self.flush()
        finally:
            self.budget = previous_budget
        if self._boundary_step_id is None:
            incoming = self.budget.snapshot()
            incoming["epoch"] += 1
            incoming["used"] = {kind: 0 for kind in _EPOCH_KINDS}
            self._boundary_budget = HostCallBudget(self.budget.limits)
            self._boundary_budget.restore(incoming)
            self._boundary_step_id = step_id
        previous_budget = self.budget
        self.budget = self._boundary_budget
        self._host_flushing = True
        try:
            if self._queued_edits:
                result = self.flush_edits()
                if not result.get("ok"):
                    raise HeadlessError(result.get("error") or {
                        "code": "FLUSH_FAILED", "message": "queued edits did not commit"
                    })
                flushed = {**flushed, "queued_edits": result}
        except Exception:
            self.budget = previous_budget
            raise
        finally:
            self._host_flushing = False
        self._boundary_budget = None
        self._boundary_step_id = None
        self._telemetry.record_step()
        self._as_of_seq = None
        self._step_id = step_id
        return {"status": "succeeded", "step_id": step_id, "reentered": False,
                "flush": flushed}

    def pending_snapshot(self) -> dict | None:
        """Exact unresolved input for a host journal; contains no minted authority."""
        return {"batch": deepcopy(self._pending), "unknown": self._pending_unknown,
                "queued_edits": deepcopy(self._queued_edits),
                "queued_batch_key": self._queued_batch_key}

    def checkpoint(self) -> dict:
        """JSON-safe host journal snapshot for reconnect without cursor loss."""
        return {
            "project_id": self.client.project_id,
            "step_id": self._step_id,
            "boundary_step_id": self._boundary_step_id,
            "boundary_budget": self._boundary_budget.snapshot() if self._boundary_budget else None,
            "as_of_seq": self._as_of_seq,
            "watermark": deepcopy(self._watermark),
            "index_digest": self._index_digest,
            "index": deepcopy(self._index_rows),
            "sync_scope": list(self._sync_scope) if self._sync_scope is not None else None,
            "known_digests": deepcopy(list(self._known_digests.values())),
            "notice_cursor": (
                {"commit_seq": str(self._notice_cursor[0]), "event_index": self._notice_cursor[1]}
                if self._notice_cursor is not None else None
            ),
            "pending": self.pending_snapshot(),
            "budget": self.budget.snapshot(),
        }

    def restore_checkpoint(self, checkpoint: dict) -> None:
        """Restore cursor/cache state; unresolved writes must be reconciled first."""
        if not isinstance(checkpoint, dict):
            raise ValueError("checkpoint must be an object")
        if checkpoint.get("project_id") != self.client.project_id:
            raise ValueError("checkpoint belongs to a different project")
        if self.checkpoint() == checkpoint:
            return
        if self._step_id is not None or any(self.budget.snapshot()["used"].values()):
            raise ValueError("restore requires a fresh host; live budget cannot be rewound")
        pending = checkpoint.get("pending")
        if not isinstance(pending, dict):
            raise ValueError("checkpoint pending state must be an object")
        batch = pending.get("batch") if isinstance(pending, dict) else None
        queued_edits = pending.get("queued_edits", [])
        queued_batch_key = pending.get("queued_batch_key")
        if batch is not None and not isinstance(batch, dict):
            raise ValueError("checkpoint batch must be an object or null")
        if not isinstance(queued_edits, list):
            raise ValueError("checkpoint queued_edits must be an array")
        if queued_edits and (not isinstance(queued_batch_key, str) or not queued_batch_key):
            raise ValueError("checkpoint queued edits require a batch key")
        if self._pending is not None and self._pending != batch:
            raise ValueError("cannot replace a different pending batch")
        if self._queued_edits and self._queued_edits != queued_edits:
            raise ValueError("cannot replace different queued edits")
        self.budget.restore(checkpoint.get("budget"))
        self._boundary_step_id = checkpoint.get("boundary_step_id")
        self._boundary_budget = None
        if self._boundary_step_id is not None:
            self._boundary_budget = HostCallBudget(self.budget.limits)
            self._boundary_budget.restore(checkpoint.get("boundary_budget"))
        self._pending = deepcopy(batch)
        self._pending_unknown = bool(pending.get("unknown")) if batch is not None else False
        self._queued_edits = deepcopy(queued_edits)
        self._queued_batch_key = queued_batch_key if queued_edits else None
        self._step_id = checkpoint.get("step_id")
        self._as_of_seq = checkpoint.get("as_of_seq")
        self._watermark = deepcopy(checkpoint.get("watermark"))
        self._index_digest = checkpoint.get("index_digest")
        self._index_rows = deepcopy(checkpoint.get("index") or [])
        self._sync_scope = tuple(checkpoint["sync_scope"]) if checkpoint.get("sync_scope") is not None else None
        self._known_digests = {
            tuple(entry[field] for field in _OBJECT_REF_FIELDS[1:]): deepcopy(entry)
            for entry in checkpoint.get("known_digests", [])
            if isinstance(entry, dict) and all(field in entry for field in _OBJECT_REF_FIELDS[1:])
        }
        self._notice_cursor = None
        cursor = checkpoint.get("notice_cursor")
        if cursor is not None:
            self.notify_delta(cursor)

    def queue_edit(self, item: dict, *, batch_key: str, schedule) -> dict:
        """Buffer an edit and schedule one debounced flush on the host event loop.

        ``schedule(delay_ms, callback)`` must enqueue the callback on the owning
        host loop; it must never execute kernel I/O on a timer thread.
        """
        self._ensure_open()
        if self._pending is not None:
            return {"ok": False, "error": {"code": "PENDING_BATCH",
                    "message": "reconcile the original batch first"},
                    "batch_key": self._pending["batch_key"]}
        if not isinstance(batch_key, str) or not batch_key:
            raise ValueError("batch_key must be a non-empty string")
        normalized = self._normalize_items([item])[0]
        if self._queued_batch_key not in (None, batch_key):
            raise HeadlessError({"code": "PENDING_BATCH",
                                 "message": "flush queued edits before changing batch_key"})
        self._queued_batch_key = batch_key
        previous = self._queued_edits[-1] if self._queued_edits else None
        # Only adjacent edits with identical CAS may collapse; transitions and
        # changed head expectations remain ordered operations.
        if (
            previous is not None
            and normalized["command"].endswith(".save")
            and normalized["payload"].get("object_id")
            and normalized["command"] == previous["command"]
            and normalized["payload"].get("object_id") == previous["payload"].get("object_id")
            and normalized.get("expected_heads") == previous.get("expected_heads")
        ):
            self._queued_edits[-1] = normalized
        else:
            self._queued_edits.append(normalized)
        self._queue_generation += 1
        generation = self._queue_generation
        try:
            schedule(self._debounce_ms, lambda: self._debounce_flush(generation))
        except Exception as exc:
            return {"ok": False, "error": {"code": "DEBOUNCE_SCHEDULE_FAILED",
                    "message": type(exc).__name__}, "pending": len(self._queued_edits),
                    "batch_key": batch_key}
        return {"ok": True, "status": "pending", "pending": len(self._queued_edits),
                "batch_key": batch_key, "debounce_ms": self._debounce_ms}

    def _debounce_flush(self, generation: int) -> dict:
        if generation != self._queue_generation:
            return {"ok": True, "status": "superseded", "pending": len(self._queued_edits)}
        return self.flush_edits()

    def flush_edits(self) -> dict:
        """Submit buffered edits as one aggregate commit, retaining failures."""
        if not self._queued_edits:
            return {"ok": True, "status": "empty", "pending": 0}
        batch_key = self._queued_batch_key
        items = deepcopy(self._queued_edits)
        result = self.commit_batch({"batch_key": batch_key, "items": items})
        if result.get("ok") or (result.get("pending") and result.get("error", {}).get("code") != "PENDING_BATCH"):
            self._queued_edits.clear()
            self._queued_batch_key = None
            self._queue_generation += 1
        return result

    def discard_queued_edits(self, *, reason: str) -> dict:
        """Explicitly discard queued edits only after a deterministic refusal."""
        if not isinstance(reason, str) or not reason.strip():
            raise ValueError("discard reason is required")
        if self._pending is not None:
            raise HeadlessError({"code": "UNKNOWN_OUTCOME",
                                 "message": "reconcile pending write before discarding"})
        count, batch_key = len(self._queued_edits), self._queued_batch_key
        self._queued_edits.clear()
        self._queued_batch_key = None
        self._queue_generation += 1
        return {"status": "discarded", "count": count, "batch_key": batch_key,
                "reason": reason}

    def notify_delta(self, cursor: dict, *, decisive: bool = False) -> dict:
        """Accept trusted host/outbox notice; actual delta is read at next sync."""
        if not isinstance(cursor, dict):
            raise ValueError("cursor must be an object")
        try:
            value = (int(cursor["commit_seq"]), int(cursor["event_index"]))
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError("cursor requires integer commit_seq and event_index") from exc
        if value[0] < 0 or value[1] < 0:
            raise ValueError("cursor values must be non-negative")
        if self._watermark is not None and value[0] <= self._cursor_value(self._watermark)[0]:
            return {"status": "duplicate", "pending": self._notice_cursor is not None}
        if self._notice_cursor is not None and value <= self._notice_cursor:
            return {"status": "duplicate", "pending": True}
        self._notice_cursor = value
        self._telemetry.record_decisive_changes(1) if decisive else None
        if decisive and self._on_decisive_change is not None:
            self._on_decisive_change({"commit_seq": str(value[0]), "event_index": value[1]})
        return {"status": "pending", "cursor": {"commit_seq": str(value[0]),
                "event_index": value[1]}, "decisive": bool(decisive)}

    def flush(self) -> dict:
        """Best-effort commit of the pending batch; failures raise explicitly."""
        start = time.monotonic()
        if self._pending is None:
            self._telemetry.record_flush(time.monotonic() - start)
            return {"status": "succeeded", "pending": 0, "flushed": False}
        batch = self._pending
        denied = self._take("recovery")
        if denied is not None:
            raise HeadlessError(denied["error"])
        if self._pending_unknown:
            try:
                receipt = self.client.receipt(batch["batch_key"])
            except (OSError, HeadlessError) as exc:
                raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": str(exc)}) from exc
            if receipt is None:
                raise HeadlessError({
                    "code": "UNKNOWN_OUTCOME",
                    "message": "original batch receipt unavailable; write was not replayed",
                })
            if receipt.get("status") not in {"committed", "rejected"}:
                raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": "receipt is not settled"})
            self._pending = None
            self._pending_unknown = False
            if receipt.get("status") == "rejected":
                raise HeadlessError(receipt.get("error") or {
                    "code": "COMMIT_REJECTED", "message": "original batch rejected",
                })
            self._telemetry.record_idempotent_replay()
            outcome = {"batch_size": len(batch["items"]), "atomic": True}
            self._finish_commit(outcome)
            self._telemetry.record_flush(time.monotonic() - start)
            return {"status": "succeeded", "pending": 0, "flushed": True,
                    "batch_size": len(batch["items"]), "receipt": receipt,
                    "recovered_by": "command.receipt", "atomic": True}
        # A server-declared transient refusal is safe to retry at a host recovery
        # boundary; an ambiguous transport outcome always takes the branch above.
        try:
            outcome = self._submit(batch)
        except UnknownCommandOutcome as exc:
            self._pending_unknown = True
            self._telemetry.record_flush(time.monotonic() - start)
            raise HeadlessError({"code": "UNKNOWN_OUTCOME", "message": str(exc)}) from exc
        except HeadlessError as exc:
            if exc.error.get("code") in UNKNOWN_WRITE_CODES:
                self._pending_unknown = True
            self._telemetry.record_flush(time.monotonic() - start)
            raise HeadlessError(_error_dict(exc)) from exc
        self._telemetry.record_flush(time.monotonic() - start)
        if not outcome.get("ok"):
            error = outcome.get("error") or {
                "code": "FLUSH_FAILED",
                "message": "the pending batch was not committed",
            }
            self._pending = None
            raise HeadlessError(error)
        self._pending = None
        self._pending_unknown = False
        self._finish_commit(outcome)
        return {
            "status": "succeeded",
            "pending": 0,
            "flushed": True,
            "batch_size": outcome["batch_size"],
            "atomic": outcome.get("atomic"),
            "receipt": outcome.get("receipt"),
        }

    def close(self) -> dict:
        """Flush pending writes and close; an unsuccessful flush raises."""
        if self._close_result is not None:
            return deepcopy(self._close_result)
        if self._boundary_step_id is not None:
            self.before_step(self._boundary_step_id)
        flush = self.flush()
        if self._queued_edits:
            queued = self.flush_edits()
            if not queued.get("ok"):
                raise HeadlessError(queued.get("error") or {
                    "code": "FLUSH_FAILED", "message": "queued edits were not committed"
                })
        self._closed = True
        self._close_result = {"status": "succeeded", "flush": flush}
        return deepcopy(self._close_result)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    # -- internals: epochs / telemetry ------------------------------------
    def _ensure_open(self) -> None:
        if self._closed:
            raise HeadlessError({"code": "HOST_CLOSED", "message": "aggregator is closed"})

    def _step_not_ready(self) -> dict:
        return {"ok": False, "error": {"code": "STEP_NOT_READY",
                "message": "trusted host must settle the pending step boundary",
                "step_id": self._boundary_step_id}}

    @staticmethod
    def _cursor_value(cursor) -> tuple[int, int]:
        if not isinstance(cursor, dict):
            return (0, 0)
        return (int(cursor.get("commit_seq", "0")), int(cursor.get("event_index", 0)))

    def _begin_epoch(self) -> None:
        self.budget.new_epoch()
        self._telemetry.record_step()
        self._as_of_seq = None

    def _finish_commit(self, outcome: dict[str, Any]) -> None:
        self._telemetry.record_commit_batch(
            outcome.get("batch_size", 0), atomic=bool(outcome.get("atomic", True))
        )

    def _take(self, kind: str) -> dict[str, Any] | None:
        if self.budget.take(kind):
            return None
        self.budget.reject(kind)
        snapshot = self.budget.snapshot()
        self._telemetry.record_budget_rejection(kind, detail=snapshot)
        return _budget_result(kind, snapshot)

    # -- internals: v1.1 probe / degradation ------------------------------
    def _v11_available(self) -> bool:
        return self.new_contracts and self._contracts_available is not False

    def _degrade(self, exc: HeadlessError) -> bool:
        """Return True when the kernel says the v1.1 surface is not available."""
        error = getattr(exc, "error", None)
        if not isinstance(error, dict):
            return False
        code = error.get("code")
        message = str(error.get("message", ""))
        if code == "UNSUPPORTED_COMMAND":
            self._contracts_available = False
            return True
        if (
            self._contracts_available is None
            and code == INVALID_INPUT
            and "protocol_version" in message
        ):
            # A pre-1.1 kernel validates the envelope against the frozen v1
            # schema and reports the version mismatch as INVALID_INPUT.
            self._contracts_available = False
            return True
        return False

    # -- internals: request helpers ---------------------------------------
    def _query_sync(self, payload: dict[str, Any], *, as_of_seq=None) -> dict:
        self._telemetry.record_rpc("kernel.query", "context.sync", layer="host")
        return self.client.query_sync(payload, as_of_seq=as_of_seq)

    def _query(self, skill: str, query: str, payload: dict[str, Any], *, as_of_seq=None):
        self._telemetry.record_rpc("kernel.query", query, layer="host")
        return self.client.query(skill, query, payload, as_of_seq=as_of_seq)

    def _submit(self, batch: dict[str, Any]) -> dict[str, Any]:
        if self._v11_available():
            try:
                return self._submit_v11(batch)
            except HeadlessError as exc:
                if not self._degrade(exc):
                    raise
        return self._submit_fallback(batch)

    # -- internals: payload construction ----------------------------------
    def _sync_payload(self, args: dict[str, Any]) -> dict[str, Any]:
        object_types = sorted(set(str(value) for value in (args.get("object_types") or [])))
        scope_changed = self._sync_scope is not None and tuple(object_types) != self._sync_scope
        watermark = args.get("watermark", None if scope_changed else self._watermark)
        # "request watermark or 0": an unknown watermark is sent as the explicit
        # zero cursor, which every context.sync revision accepts.
        if watermark is None:
            watermark = {"commit_seq": "0", "event_index": 0}
        inline = args.get("inline") or "changed"
        if inline not in {"changed", "none", "mandatory"}:
            raise ValueError("inline must be changed, none or mandatory")
        payload = {
            "purpose": args.get("purpose") or DEFAULT_PURPOSE,
            "watermark": deepcopy(watermark),
            "known_digests": deepcopy(list(args.get("known_digests", self._known_digests.values()))),
            "object_types": object_types,
            "inline": inline,
            "mandatory_refs": self._normalize_refs(args.get("mandatory_refs")),
            "max_rows": int(args.get("max_rows") or DEFAULT_MAX_ROWS),
            "max_body_bytes": int(args.get("max_body_bytes", DEFAULT_MAX_BODY_BYTES)),
            **({"known_index_digest": self._index_digest} if self._index_digest and not scope_changed else {}),
        }
        return payload

    def _pull_payload(self, args: dict[str, Any], refs: list[dict]) -> dict[str, Any]:
        watermark = deepcopy(self._watermark)
        if watermark is None:
            watermark = {"commit_seq": "0", "event_index": 0}
        return {
            "purpose": args.get("purpose") or DEFAULT_PULL_PURPOSE,
            "watermark": watermark,
            "known_digests": deepcopy(list(args.get("known_digests", self._known_digests.values()))),
            "object_types": [],
            "inline": "mandatory",
            "mandatory_refs": deepcopy(refs),
            "max_rows": DEFAULT_MAX_ROWS,
            "max_body_bytes": int(args.get("max_body_bytes", DEFAULT_MAX_BODY_BYTES)),
        }

    def _normalize_refs(self, refs) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        project_id = getattr(self.client, "project_id", None)
        for ref in refs or []:
            if not isinstance(ref, dict):
                raise ValueError("object ref must be an object")
            candidate = {key: ref[key] for key in _OBJECT_REF_FIELDS if key in ref}
            if "project_id" not in candidate and project_id:
                candidate["project_id"] = project_id
            for key in ("object_type", "object_id", "revision_id"):
                if not candidate.get(key):
                    raise ValueError(f"object ref is missing {key}")
            normalized.append(candidate)
        return normalized

    def _normalize_items(self, items: list) -> list[dict[str, Any]]:
        normalized: list[dict[str, Any]] = []
        for index, item in enumerate(items):
            if not isinstance(item, dict):
                raise ValueError(f"batch item {index} must be an object")
            command = item.get("command")
            payload = item.get("payload")
            if not isinstance(command, str) or not command:
                raise ValueError(f"batch item {index} command must be a non-empty string")
            if not isinstance(payload, dict):
                raise ValueError(f"batch item {index} payload must be an object")
            expected_heads = item.get("expected_heads") or []
            if not isinstance(expected_heads, (list, tuple)):
                raise ValueError(f"batch item {index} expected_heads must be an array")
            normalized.append(
                {
                    "command": command,
                    "payload": deepcopy(payload),
                    "expected_heads": deepcopy(list(expected_heads)),
                }
            )
        return normalized

    # -- internals: result projection -------------------------------------
    def _sync_view(self, result) -> dict[str, Any]:
        self._contracts_available = True
        data = result.get("data") if isinstance(result, dict) else None
        if not isinstance(data, dict):
            raise HeadlessError(
                {"code": "INVALID_RESPONSE", "message": "context.sync returned no object data"}
            )
        manifest = data.get("manifest") if isinstance(data.get("manifest"), dict) else {}
        as_of_seq = data.get("as_of_seq", result.get("as_of_seq"))
        watermark = deepcopy(data.get("watermark"))
        next_watermark = deepcopy(manifest.get("next_watermark") or watermark)
        bodies = list(data.get("bodies") or [])
        changed = list(data.get("changed") or [])
        unchanged = sum(
            1 for body in bodies if isinstance(body, dict) and body.get("unchanged")
        )
        known = int(manifest.get("known_digest_matches") or 0)
        transmitted = sum(
            1 for body in bodies if not (isinstance(body, dict) and body.get("unchanged"))
        )
        self._telemetry.record_sync_bodies(
            unchanged=max(known, unchanged), transmitted=transmitted
        )
        decisive = bool(data.get("decisive"))
        if decisive:
            self._telemetry.record_decisive_changes(1)
        self._as_of_seq = as_of_seq
        self._watermark = next_watermark
        self._index_digest = manifest.get("index_digest")
        index_unchanged = bool(data.get("index_unchanged"))
        index_delta = data.get("index_delta")
        if isinstance(index_delta, dict):
            rows = {(row["object_type"], row["object_id"]): row for row in self._index_rows}
            for row in index_delta.get("removed", []):
                rows.pop((row["object_type"], row["object_id"]), None)
            for row in index_delta.get("upsert", []):
                rows[(row["object_type"], row["object_id"])] = row
            self._index_rows = [rows[key] for key in sorted(rows)]
        elif not index_unchanged:
            self._index_rows = list(data.get("index") or [])
        self._remember_bodies(bodies)
        index = deepcopy(self._index_rows)
        return {
            "ok": True,
            "as_of_seq": as_of_seq,
            "watermark": watermark,
            "next_watermark": next_watermark,
            "index": index,
            "changed": changed,
            "bodies": bodies,
            "excluded": list(data.get("excluded") or []),
            "gaps": list(data.get("gaps") or []),
            "manifest": manifest,
            "decisive": decisive,
            "degraded": False,
            "budget": self.budget.snapshot(),
        }

    def _pull_view(self, result) -> dict[str, Any]:
        self._contracts_available = True
        data = result.get("data") if isinstance(result, dict) else None
        if not isinstance(data, dict):
            raise HeadlessError(
                {"code": "INVALID_RESPONSE", "message": "context.sync returned no object data"}
            )
        if self._as_of_seq is None:
            self._as_of_seq = data.get("as_of_seq", result.get("as_of_seq"))
        bodies = list(data.get("bodies") or [])
        unchanged = sum(
            1 for body in bodies if isinstance(body, dict) and body.get("unchanged")
        )
        self._telemetry.record_sync_bodies(unchanged=unchanged, transmitted=len(bodies) - unchanged)
        self._remember_bodies(bodies)
        return {
            "ok": True,
            "bodies": bodies,
            "index": list(data.get("index") or []),
            "manifest": data.get("manifest") if isinstance(data.get("manifest"), dict) else {},
            "degraded": False,
            "budget": self.budget.snapshot(),
        }

    def _remember_bodies(self, bodies):
        for entry in bodies:
            ref = entry.get("ref", {})
            if "body" in entry and entry.get("digest"):
                key = tuple(ref.get(field) for field in _OBJECT_REF_FIELDS[1:])
                self._known_digests[key] = {
                    **{field: ref[field] for field in _OBJECT_REF_FIELDS[1:]},
                    "digest": entry["digest"],
                }

    # -- internals: v1.1 submission ---------------------------------------
    def _submit_v11(self, batch: dict[str, Any]) -> dict[str, Any]:
        self._telemetry.record_rpc("kernel.command", "records.commit_batch", layer="host")
        result = self.client.command_batch(
            batch["items"],
            idempotency_key=batch["batch_key"],
            expected_heads=batch.get("expected_heads", ()),
        )
        self._contracts_available = True
        receipt = result.get("receipt") if isinstance(result, dict) else None
        receipt = receipt if isinstance(receipt, dict) else {}
        items = result.get("items") if isinstance(result.get("items"), list) else []
        if not items and receipt:
            # A replayed batch returns the original receipt without new items.
            self._telemetry.record_idempotent_replay()
        ok = receipt.get("status") == "committed"
        outcome: dict[str, Any] = {
            "ok": ok,
            "receipt": receipt,
            "items": items,
            "atomic": True,
            "degraded": False,
            "batch_size": len(batch["items"]),
        }
        if not ok:
            outcome["error"] = receipt.get("error") or {
                "code": "COMMIT_REJECTED",
                "message": "the kernel rejected the batch",
            }
        return outcome

    # -- internals: v1 fallback -------------------------------------------
    def _submit_fallback(self, batch: dict[str, Any]) -> dict[str, Any]:
        results: list[dict[str, Any]] = []
        for index, item in enumerate(batch["items"]):
            item_key = f"{batch['batch_key']}:{index}"
            try:
                skill = self.client.skill_for("commands", item["command"])
                self._telemetry.record_rpc("kernel.command", item["command"], layer="host")
                result = self.client.command(
                    skill,
                    item["command"],
                    item["payload"],
                    idempotency_key=item_key,
                    expected_heads=item.get("expected_heads", ()),
                )
            except UnknownCommandOutcome as exc:
                raise HeadlessError(
                    {
                        "code": "UNKNOWN_OUTCOME",
                        "message": (
                            f"{item['command']} outcome is unknown; flush retries the same "
                            f"idempotency key {item_key}"
                        ),
                    }
                ) from exc
            except HeadlessError as exc:
                results.append(
                    {
                        "index": index,
                        "command": item["command"],
                        "status": "rejected",
                        "error": _error_dict(exc),
                    }
                )
                return {
                    "ok": False,
                    "receipt": None,
                    "items": results,
                    "atomic": False,
                    "degraded": True,
                    "batch_size": len(batch["items"]),
                    "error": _error_dict(exc),
                    "remaining": len(batch["items"]) - len(results),
                }
            receipt = result.get("receipt") if isinstance(result, dict) else None
            receipt = receipt if isinstance(receipt, dict) else {}
            if isinstance(result, dict) and result.get("recovered_by"):
                self._telemetry.record_idempotent_replay()
            if receipt.get("status") != "committed":
                error = receipt.get("error") or {
                    "code": "COMMIT_REJECTED",
                    "message": f"{item['command']} was not committed",
                }
                results.append(
                    {
                        "index": index,
                        "command": item["command"],
                        "status": "rejected",
                        "error": error,
                    }
                )
                return {
                    "ok": False,
                    "receipt": None,
                    "items": results,
                    "atomic": False,
                    "degraded": True,
                    "batch_size": len(batch["items"]),
                    "error": error,
                    "remaining": len(batch["items"]) - len(results),
                }
            results.append(
                {
                    "index": index,
                    "command": item["command"],
                    "status": "committed",
                    "object_refs": list(receipt.get("object_refs") or []),
                    "idempotency_key": item_key,
                }
            )
        return {
            "ok": True,
            "receipt": None,
            "items": results,
            "atomic": False,
            "degraded": True,
            "batch_size": len(batch["items"]),
        }

    def _fallback_sync(self, args: dict[str, Any]) -> dict[str, Any]:
        requested_as_of = args.get("as_of_seq")
        overview = self._query("state.read", "project.overview", {}, as_of_seq=requested_as_of)
        as_of_seq = overview.get("as_of_seq")
        watermark = args["watermark"] if "watermark" in args else self._watermark
        if watermark is None:
            watermark = {"commit_seq": "0", "event_index": 0}
        events = self._query(
            "events.read",
            "events.read",
            {"after": deepcopy(watermark), "limit": EVENT_READ_LIMIT},
            as_of_seq=as_of_seq,
        )
        rows = events.get("data") if isinstance(events.get("data"), list) else []
        changed: list[dict[str, Any]] = []
        decisive = False
        for row in rows:
            entries = _changed_from_event(row)
            changed.extend(entries)
            if any(
                entry.get("object_type") in DECISIVE_OBJECT_TYPES for entry in entries
            ):
                decisive = True
        next_watermark = deepcopy(watermark)
        if rows:
            last = rows[-1] if isinstance(rows[-1], dict) else {}
            next_watermark = {
                "commit_seq": str(last.get("commit_seq", watermark["commit_seq"])),
                "event_index": int(last.get("event_index", 0)),
            }
        gaps: list[dict[str, Any]] = [
            {
                "reason": "degraded",
                "detail": (
                    "kernel protocol 1.1 context.sync is unavailable; sync composed from "
                    "project.overview + events.read (+ context.resolve)"
                ),
            }
        ]
        if len(rows) >= EVENT_READ_LIMIT:
            gaps.append(
                {
                    "reason": "delta_truncated",
                    "detail": "events.read limit reached; the next sync resumes from next_watermark",
                }
            )
        index: list[dict[str, Any]] = []
        bodies: list[dict[str, Any]] = []
        refs = self._normalize_refs(args.get("mandatory_refs"))
        task_ref = self._task_ref(args.get("task_ref"), refs)
        if task_ref is not None:
            resolved = self._fallback_resolve(
                task_ref,
                refs,
                args,
                as_of_seq=as_of_seq,
                purpose=args.get("purpose") or DEFAULT_PURPOSE,
            )
            data = resolved.get("data") if isinstance(resolved.get("data"), dict) else {}
            selections = data.get("selections") if isinstance(data.get("selections"), list) else []
            index = [
                _index_row_from_selection(row) for row in selections if isinstance(row, dict)
            ]
            gaps.append(
                {
                    "reason": "index_partial",
                    "detail": "v1 context.resolve yields named selections only; query rows need v1.1",
                }
            )
        elif refs:
            gaps.append(
                {
                    "reason": "task_ref_required",
                    "detail": (
                        "v1 context.resolve requires a task_ref; pass task_ref or include a "
                        "task revision in mandatory_refs"
                    ),
                }
            )
        if (args.get("inline") or "changed") != "none":
            gaps.append(
                {
                    "reason": "bodies_unavailable",
                    "detail": (
                        "v1 queries return a source manifest without bodies; body PULL needs "
                        "kernel protocol 1.1"
                    ),
                }
            )
        manifest = {
            "query": "context.sync",
            "projection_version": "v1",
            "mode": "v1_fallback",
            "as_of_seq": as_of_seq,
            "watermark": deepcopy(watermark),
            "next_watermark": deepcopy(next_watermark),
            "index_digest": _sha256(index),
            "budget": self.budget.snapshot(),
            "selected": len(index),
            "excluded": 0,
            "known_digest_matches": 0,
        }
        if decisive:
            self._telemetry.record_decisive_changes(1)
        self._as_of_seq = as_of_seq
        self._watermark = next_watermark
        return {
            "ok": True,
            "as_of_seq": as_of_seq,
            "watermark": watermark,
            "next_watermark": next_watermark,
            "index": index,
            "changed": changed,
            "bodies": bodies,
            "excluded": [],
            "gaps": gaps,
            "manifest": manifest,
            "decisive": decisive,
            "degraded": True,
            "budget": self.budget.snapshot(),
        }

    def _fallback_pull(self, args: dict[str, Any], refs: list[dict]) -> dict[str, Any]:
        task_ref = self._task_ref(args.get("task_ref"), refs)
        index: list[dict[str, Any]] = []
        gaps: list[dict[str, Any]] = [
            {
                "reason": "degraded",
                "detail": (
                    "kernel protocol 1.1 context.sync is unavailable; pull composed from v1 "
                    "context.resolve"
                ),
            }
        ]
        manifest: dict[str, Any] = {
            "query": "context.sync",
            "projection_version": "v1",
            "mode": "v1_fallback",
            "as_of_seq": self._as_of_seq,
            "watermark": deepcopy(self._watermark),
            "selected": 0,
            "excluded": 0,
            "known_digest_matches": 0,
        }
        if task_ref is not None:
            resolved = self._fallback_resolve(
                task_ref,
                refs,
                args,
                as_of_seq=self._as_of_seq,
                purpose=args.get("purpose") or DEFAULT_PULL_PURPOSE,
            )
            data = resolved.get("data") if isinstance(resolved.get("data"), dict) else {}
            selections = data.get("selections") if isinstance(data.get("selections"), list) else []
            index = [
                _index_row_from_selection(row) for row in selections if isinstance(row, dict)
            ]
            manifest["selected"] = len(index)
            if isinstance(data.get("digest"), str):
                manifest["context_manifest_digest"] = data["digest"]
        else:
            gaps.append(
                {
                    "reason": "task_ref_required",
                    "detail": (
                        "v1 context.resolve requires a task_ref; pass task_ref or include a task "
                        "revision in mandatory_refs"
                    ),
                }
            )
        gaps.append(
            {
                "reason": "bodies_unavailable",
                "detail": (
                    "v1 context.resolve returns a source manifest without bodies; body PULL needs "
                    "kernel protocol 1.1"
                ),
            }
        )
        return {
            "ok": True,
            "bodies": [],
            "index": index,
            "manifest": manifest,
            "gaps": gaps,
            "degraded": True,
            "budget": self.budget.snapshot(),
        }

    def _fallback_resolve(
        self,
        task_ref: dict[str, Any],
        refs: list[dict[str, Any]],
        args: dict[str, Any],
        *,
        as_of_seq=None,
        purpose: str,
    ) -> dict[str, Any]:
        payload = {
            "task_ref": deepcopy(task_ref),
            "purpose": purpose,
            "token_budget": int(args.get("token_budget") or DEFAULT_TOKEN_BUDGET),
            "model_context_limit": int(
                args.get("model_context_limit") or DEFAULT_MODEL_CONTEXT_LIMIT
            ),
            "output_reserve": int(args.get("output_reserve") or DEFAULT_OUTPUT_RESERVE),
            "mandatory_refs": deepcopy(refs),
            "query": str(args.get("query") or ""),
            "allowed_shared_scopes": list(args.get("allowed_shared_scopes") or []),
        }
        self._telemetry.record_rpc("kernel.query", "context.resolve", layer="host")
        return self.client.query(
            "context.read", "context.resolve", payload, as_of_seq=as_of_seq
        )

    def _task_ref(self, explicit, refs: list[dict[str, Any]]) -> dict[str, Any] | None:
        if isinstance(explicit, dict):
            normalized = self._normalize_refs([explicit])
            return normalized[0] if normalized else None
        return next((ref for ref in refs if ref.get("object_type") == "task"), None)


def _changed_from_event(row: Any) -> list[dict[str, Any]]:
    """Project one v1 audit event onto the reduced ``changed[]`` view.

    v1 ``command.committed`` events may carry no object refs, so an event with no
    refs is still surfaced as one entry (without object identity) instead of
    silently reporting an empty delta.
    """
    event = row if isinstance(row, dict) else {}
    refs = [ref for ref in (event.get("object_refs") or []) if isinstance(ref, dict)]
    metadata = {
        "change_kind": "revised",
        "digest": None,
        "commit_seq": str(event.get("commit_seq", "0")),
        "event_index": int(event.get("event_index", 0)),
        "event_type": event.get("event_type"),
    }
    if not refs:
        return [
            {
                **metadata,
                "change_kind": "unknown",
                "object_type": None,
                "object_id": None,
                "revision_id": None,
            }
        ]
    return [
        {
            **metadata,
            "object_type": ref.get("object_type"),
            "object_id": ref.get("object_id"),
            "revision_id": ref.get("revision_id"),
        }
        for ref in refs
    ]


def _index_row_from_selection(row: dict[str, Any]) -> dict[str, Any]:
    source = row.get("source_ref") if isinstance(row.get("source_ref"), dict) else {}
    return {
        "object_type": source.get("object_type"),
        "object_id": source.get("object_id"),
        "revision_id": source.get("revision_id"),
        "digest": row.get("content_digest"),
        "token_count": row.get("token_count"),
        "validity": row.get("validity"),
        "freshness": row.get("freshness"),
        "pointer_name": "current",
    }


__all__ = [
    "BATCH_TOO_LARGE",
    "CALL_BUDGET_EXCEEDED",
    "DEFAULT_BUDGET",
    "HostAggregator",
    "HostCallBudget",
]
