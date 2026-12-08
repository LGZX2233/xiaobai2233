"""Phase 0 call counters for the headless host adapter (CALL-AMP-FIX-20261019).

One :class:`CallTelemetry` records observations per layer:

* ``model``  — MCP tool calls the model made (legacy single-object vs aggregate);
* ``host``   — aggregate operations the host issued and their internal RPCs;
* ``kernel`` — RPCs :class:`HeadlessClient` sent to the kernel.

The design (``design-v1.1-and-host-aggregation.md`` §3.1/§3.2) requires these
metrics: ``calls_per_edit``, ``calls_per_step``, ``n_plus_1_reads``,
``duplicate_reads``, ``commit_batch_size``, ``unchanged_ratio``,
``flush_latency``, ``budget_rejections``, ``idempotent_replays`` and
``decisive_changes``. They are all exposed by :meth:`snapshot`.

The optional JSONL sink is selected with the environment variable
``PK_CALL_TELEMETRY_PATH`` (or the ``path`` argument). A sink failure never
breaks the caller; the counters stay in memory and in ``snapshot()`` so a
budget denial is never silently dropped just because the sink is unavailable.
"""

from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timezone
from typing import Any

ENV_TELEMETRY_PATH = "PK_CALL_TELEMETRY_PATH"

#: Observation layers; they are additive (the same RPC may be seen by the host
#: wrapper and by the client) and are reported separately instead of merged.
LAYERS = ("model", "host", "kernel")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _zero_layers() -> dict[str, int]:
    return {layer: 0 for layer in LAYERS}


class CallTelemetry:
    """Thread-safe in-memory counters with an optional append-only JSONL sink."""

    def __init__(self, path=None):
        selected = os.environ.get(ENV_TELEMETRY_PATH) if path is None else path
        selected = None if selected is None or str(selected) == "" else str(selected)
        self.path = selected
        self._lock = threading.Lock()
        self._tool_calls = _zero_layers()
        self._tool_by_name: dict[str, int] = {}
        self._aggregate_tool_calls = 0
        self._legacy_tool_calls = 0
        self._rpc_calls = _zero_layers()
        self._rpc_by_method: dict[str, int] = {}
        self._rpc_by_name: dict[str, int] = {}
        self._edits = 0
        self._steps = 0
        self._n_plus_1_reads = 0
        self._duplicate_reads = 0
        self._unchanged = 0
        self._transmitted = 0
        self._commit_calls = 0
        self._commit_items = 0
        self._commit_last = 0
        self._commit_max = 0
        self._budget_rejections = 0
        self._budget_by_kind: dict[str, int] = {}
        self._idempotent_replays = 0
        self._decisive_changes = 0
        self._flush_count = 0
        self._flush_total = 0.0
        self._flush_max = 0.0
        self._flush_last = 0.0
        self._sink_events = 0
        self._sink_errors = 0

    # -- observations ------------------------------------------------------
    def record_tool_call(self, tool: str, *, layer: str = "model", aggregate=None) -> None:
        """Count one model/host tool call; ``aggregate`` marks the aggregate surface."""
        layer = self._check_layer(layer)
        with self._lock:
            self._tool_calls[layer] += 1
            self._tool_by_name[tool] = self._tool_by_name.get(tool, 0) + 1
            if aggregate is True:
                self._aggregate_tool_calls += 1
            elif aggregate is False:
                self._legacy_tool_calls += 1
            self._emit("tool_call", layer=layer, tool=tool, aggregate=aggregate)

    def record_rpc(self, method: str, name=None, *, layer: str = "kernel") -> None:
        """Count one host/kernel RPC; ``name`` is the command or query name if known."""
        layer = self._check_layer(layer)
        with self._lock:
            self._rpc_calls[layer] += 1
            self._rpc_by_method[method] = self._rpc_by_method.get(method, 0) + 1
            if name:
                self._rpc_by_name[name] = self._rpc_by_name.get(name, 0) + 1
            self._emit("rpc_call", layer=layer, method=method, name=name)

    def record_commit_batch(self, size: int, *, atomic: bool = True) -> None:
        """Count one successful aggregate commit batch of ``size`` edits."""
        size = int(size)
        with self._lock:
            self._commit_calls += 1
            self._commit_items += size
            self._commit_last = size
            self._commit_max = max(self._commit_max, size)
            self._edits += size
            self._emit(
                "commit_batch", layer="host", size=size, atomic=bool(atomic)
            )

    def record_edit(self, count: int = 1) -> None:
        """Count an edit that did not arrive through an aggregate batch."""
        with self._lock:
            self._edits += int(count)
            self._emit("edit", layer="model", count=int(count))

    def record_step(self) -> None:
        """Count one host epoch (= one model step boundary)."""
        with self._lock:
            self._steps += 1
            self._emit("step", layer="host")

    def record_sync_bodies(self, *, unchanged: int = 0, transmitted: int = 0) -> None:
        """Record unchanged vs transmitted bodies of one aggregate sync."""
        with self._lock:
            self._unchanged += max(0, int(unchanged))
            self._transmitted += max(0, int(transmitted))
            self._emit(
                "sync_bodies",
                layer="host",
                unchanged=int(unchanged),
                transmitted=int(transmitted),
            )

    def record_n_plus_1_read(self, name: str = "per_object") -> None:
        """Count a forbidden per-object read on the aggregate path."""
        with self._lock:
            self._n_plus_1_reads += 1
            self._emit("n_plus_1_read", layer="host", name=name)

    def record_duplicate_read(self, name: str = "unknown") -> None:
        """Count a read whose digest was already known (redundant transfer)."""
        with self._lock:
            self._duplicate_reads += 1
            self._emit("duplicate_read", layer="host", name=name)

    def record_budget_rejection(self, kind: str, *, detail=None) -> None:
        """Count an explicit CALL_BUDGET_EXCEEDED / BATCH_TOO_LARGE denial."""
        with self._lock:
            self._budget_rejections += 1
            self._budget_by_kind[kind] = self._budget_by_kind.get(kind, 0) + 1
            self._emit("budget_rejection", layer="host", kind=kind, detail=detail)

    def record_idempotent_replay(self) -> None:
        """Count a replay of an already-committed key (no new write happened)."""
        with self._lock:
            self._idempotent_replays += 1
            self._emit("idempotent_replay", layer="host")

    def record_decisive_changes(self, count: int = 1) -> None:
        """Count requirement/acceptance/approval/decision changes seen by sync."""
        with self._lock:
            self._decisive_changes += max(0, int(count))
            self._emit("decisive_changes", layer="host", count=int(count))

    def record_flush(self, seconds: float) -> None:
        """Record the latency of one flush attempt, in seconds."""
        seconds = max(0.0, float(seconds))
        with self._lock:
            self._flush_count += 1
            self._flush_total += seconds
            self._flush_last = seconds
            self._flush_max = max(self._flush_max, seconds)
            self._emit("flush", layer="host", seconds=seconds)

    # -- reporting ---------------------------------------------------------
    def snapshot(self) -> dict[str, Any]:
        """Return a JSON-serializable copy of every counter and derived ratio."""
        with self._lock:
            edits = self._edits
            steps = self._steps
            tools_total = sum(self._tool_calls.values())
            rpc_total = sum(self._rpc_calls.values())
            unchanged, transmitted = self._unchanged, self._transmitted
            bodies = unchanged + transmitted
            flush_mean = self._flush_total / self._flush_count if self._flush_count else 0.0
            return {
                "tool_calls": {
                    **dict(self._tool_calls),
                    "total": tools_total,
                    "by_name": dict(self._tool_by_name),
                    "aggregate": self._aggregate_tool_calls,
                    "legacy": self._legacy_tool_calls,
                },
                "rpc_calls": {
                    **dict(self._rpc_calls),
                    "total": rpc_total,
                    "by_method": dict(self._rpc_by_method),
                    "by_name": dict(self._rpc_by_name),
                },
                "calls_per_edit": (self._commit_calls / edits) if edits else 0.0,
                "calls_per_step": (tools_total / steps) if steps else 0.0,
                "n_plus_1_reads": self._n_plus_1_reads,
                "duplicate_reads": self._duplicate_reads,
                "commit_batch_size": {
                    "calls": self._commit_calls,
                    "items": self._commit_items,
                    "last": self._commit_last,
                    "max": self._commit_max,
                    "mean": (
                        self._commit_items / self._commit_calls
                        if self._commit_calls
                        else 0.0
                    ),
                },
                "unchanged_ratio": (unchanged / bodies) if bodies else 0.0,
                "flush_latency": {
                    "count": self._flush_count,
                    "last_ms": self._flush_last * 1000.0,
                    "max_ms": self._flush_max * 1000.0,
                    "mean_ms": flush_mean * 1000.0,
                },
                "budget_rejections": {
                    "total": self._budget_rejections,
                    "by_kind": dict(self._budget_by_kind),
                },
                "idempotent_replays": self._idempotent_replays,
                "decisive_changes": self._decisive_changes,
                "epochs": steps,
                "edits": edits,
                "sink": {
                    "path": self.path,
                    "events": self._sink_events,
                    "errors": self._sink_errors,
                },
            }

    def write_snapshot(self) -> None:
        """Append the current snapshot as one final sink event (best effort)."""
        self._emit("snapshot", **self.snapshot())

    # -- internals ---------------------------------------------------------
    @staticmethod
    def _check_layer(layer: str) -> str:
        if layer not in LAYERS:
            raise ValueError(f"unknown telemetry layer: {layer!r}")
        return layer

    def _emit(self, event: str, **fields) -> None:
        """Append one JSONL event; a sink failure is counted, never propagated."""
        if not self.path:
            return
        record = {"ts": _utc_now(), "event": event, **fields}
        try:
            line = json.dumps(record, ensure_ascii=False, sort_keys=True)
            with open(self.path, "a", encoding="utf-8") as handle:
                handle.write(line + "\n")
        except Exception:  # noqa: BLE001 - a sink must never break a kernel call
            self._sink_errors += 1
            return
        self._sink_events += 1


__all__ = ["CallTelemetry", "ENV_TELEMETRY_PATH", "LAYERS"]
