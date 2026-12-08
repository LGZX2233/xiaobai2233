"""Session-scoped protocol guards: in-flight limit and receipt replay.

Both are *transport* concerns, not business authority:

* ``InFlightLimiter`` bounds concurrent in-flight requests. It is non-blocking —
  exceeding the limit returns a retryable ``TEMPORARY_UNAVAILABLE`` instead of
  queueing, so a stalled handler can never deadlock the reader loop.
* ``ReceiptLedger`` reserves a key before dispatch, then caches receipts the
  *server itself* returned, keyed by (principal, idempotency_key). It replays
  the original receipt for a same-key/same-hash retry, refuses a
  same-key/different-hash retry with ``IDEMPOTENCY_CONFLICT``, and reports an
  exact concurrent retry as ``in_progress``. It never manufactures a receipt
  and never advances business state; the store stays authoritative for
  durability. Capacity and elapsed time never release an unresolved key.
"""

from __future__ import annotations

import threading
import time
from dataclasses import dataclass
from typing import Any, Mapping

from ...contracts.errors import (
    KernelError,
    temporary_unavailable,
)

REPLAY_NEW = "new"
REPLAY_HIT = "replay"
REPLAY_CONFLICT = "conflict"
REPLAY_IN_PROGRESS = "in_progress"
REPLAY_CAPACITY = "capacity"


class InFlightLimiter:
    """Bounded, non-blocking in-flight counter."""

    def __init__(self, max_inflight: int) -> None:
        if max_inflight < 1:
            raise ValueError("max_inflight must be >= 1")
        self.max_inflight = int(max_inflight)
        self._lock = threading.Lock()
        self._in_flight = 0

    @property
    def in_flight(self) -> int:
        with self._lock:
            return self._in_flight

    def try_acquire(self) -> None:
        with self._lock:
            if self._in_flight >= self.max_inflight:
                raise KernelError(
                    temporary_unavailable(
                        f"in-flight limit of {self.max_inflight} reached; retry shortly"
                    )
                )
            self._in_flight += 1

    def release(self) -> None:
        with self._lock:
            if self._in_flight > 0:
                self._in_flight -= 1

    def __enter__(self) -> "InFlightLimiter":
        self.try_acquire()
        return self

    def __exit__(self, *exc_info: Any) -> None:
        self.release()


@dataclass(frozen=True)
class LedgerEntry:
    input_hash: str
    receipt: Mapping[str, Any] | None
    in_flight: bool = False
    #: Monotonic timestamp of the reservation (or last unreceipted dispatch).
    #: Age is diagnostic only: elapsed time cannot prove an effect absent.
    created_at: float = 0.0


#: Retained for compatibility with existing callers. This threshold must not
#: release unresolved reservations: time cannot establish a missing effect.
RESERVATION_TTL_SECONDS = 900.0


class ReceiptLedger:
    """Bounded receipt cache with non-evictable unresolved reservations.

    ``reservation_ttl`` remains accepted for compatibility; it does not expire
    an unknown outcome. When unresolved keys fill the ledger, new keys fail
    closed until a receipt or an explicit trusted release resolves capacity.
    """

    def __init__(
        self, *, max_entries: int = 256, reservation_ttl: float = RESERVATION_TTL_SECONDS
    ) -> None:
        if max_entries < 1:
            raise ValueError("max_entries must be >= 1")
        self.max_entries = int(max_entries)
        self.reservation_ttl = float(reservation_ttl)
        self._lock = threading.Lock()
        self._entries: dict[tuple[str, str], LedgerEntry] = {}
        self._order: list[tuple[str, str]] = []

    def lookup(self, principal_id: str, idempotency_key: str) -> Mapping[str, Any] | None:
        with self._lock:
            entry = self._entries.get((principal_id, idempotency_key))
        return entry.receipt if entry is not None and not entry.in_flight else None

    def _trim_completed_locked(self, limit: int) -> None:
        """Evict oldest completed receipts, never unresolved reservations."""
        for key in list(self._order):
            if len(self._entries) <= limit:
                break
            entry = self._entries.get(key)
            if entry is None:
                self._order.remove(key)
                continue
            if not entry.in_flight and entry.receipt is not None:
                self._entries.pop(key, None)
                self._order.remove(key)

    def begin(
        self, principal_id: str, idempotency_key: str, input_hash: str
    ) -> tuple[str, Mapping[str, Any] | None]:
        with self._lock:
            entry = self._entries.get((principal_id, idempotency_key))
            if entry is None:
                now = time.monotonic()
                self._trim_completed_locked(self.max_entries - 1)
                if len(self._entries) >= self.max_entries:
                    return REPLAY_CAPACITY, None
                # Reserve the key before dispatch.  A receipt-only cache cannot
                # protect side effects because two callers can both observe a
                # miss before either handler has returned its receipt.  The
                # reservation stays protected under capacity pressure and even
                # after the handler stops without a known receipt.
                self._entries[(principal_id, idempotency_key)] = LedgerEntry(
                    input_hash=input_hash, receipt=None, in_flight=True, created_at=now
                )
                self._order.append((principal_id, idempotency_key))
                return REPLAY_NEW, None
            if entry.input_hash != input_hash:
                return REPLAY_CONFLICT, entry.receipt
            if entry.in_flight:
                return REPLAY_IN_PROGRESS, None
            if entry.receipt is not None:
                return REPLAY_HIT, entry.receipt
            return REPLAY_IN_PROGRESS, None

    def record(
        self,
        principal_id: str,
        idempotency_key: str,
        input_hash: str,
        receipt: Mapping[str, Any] | None,
    ) -> None:
        """Remember a receipt the server just returned (never a synthetic one)."""
        key = (principal_id, idempotency_key)
        with self._lock:
            if not isinstance(receipt, Mapping) or "status" not in receipt:
                # Keep an unreceipted dispatch reserved: the effect may have
                # completed even though its outcome was not recorded. Age is
                # diagnostic and cannot make the key safe to dispatch again.
                if key in self._entries:
                    if key in self._order:
                        self._order.remove(key)
                    self._entries[key] = LedgerEntry(
                        input_hash=input_hash,
                        receipt=None,
                        in_flight=True,
                        created_at=time.monotonic(),
                    )
                    self._order.append(key)
                return
            if key in self._order:
                self._order.remove(key)
            self._entries[key] = LedgerEntry(
                input_hash=input_hash, receipt=dict(receipt), in_flight=False
            )
            self._order.append(key)
            self._trim_completed_locked(self.max_entries)

    def forget(self, principal_id: str, idempotency_key: str) -> None:
        key = (principal_id, idempotency_key)
        with self._lock:
            if self._entries.pop(key, None) is not None:
                if key in self._order:
                    self._order.remove(key)

    def __len__(self) -> int:
        with self._lock:
            return len(self._entries)
