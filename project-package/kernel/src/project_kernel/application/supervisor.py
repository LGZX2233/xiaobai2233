"""Kernel-side error supervisor (P0: observe only).

Every rejection the kernel emits is a one-off: ``BlockError`` carries
code/category/retryable/recovery_action and then nothing looks at it again. This
service keeps the cross-event view the kernel was missing - unknown identifiers
in error text, repeated rejections of the same call, and drift between the wired
handlers and the declared catalog.

P0 is deliberately passive: it never blocks, rewrites or retries anything. Every
method is fail-open - an internal fault must never change a command's outcome.

P1 (2026-11-01, additive) adds rule metadata: every built-in rule names the
failure it prevents, where its evidence lives, and whether it is ``info``,
``warn`` or ``error``. Events and ``report()`` expose that metadata; no storage,
command or guard behaviour changes.
"""

from __future__ import annotations

import re
from collections import Counter, deque
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Mapping

# Protocol identifiers look like namespace.name[.name]; only these namespaces are
# candidates, so dotted field names (scope_root.paths) stay out of the audit.
_IDENT = re.compile(r"\b([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]+)+)\b")
_NAMESPACES = frozenset({
    "task", "requirement", "requirements", "design", "rules", "dispatch", "attempt", "attempts",
    "delivery", "verification", "artifact", "source", "archive", "backup", "restore", "knowledge",
    "module", "execution_flow", "records", "environment", "approval", "approvals", "decision",
    "project", "context", "events", "capabilities", "skills", "evidence", "profile", "operation",
    "command", "session",
})

D2_WINDOW = 50
D2_THRESHOLD = 5
MAX_EVENTS = 200

#: ``error`` = the kernel is broken or inconsistent; ``warn`` = suspicious but
#: recoverable / caller-side; ``info`` = a normal fact worth keeping.
SEVERITIES = frozenset({"info", "warn", "error"})


@dataclass(frozen=True)
class SupervisorRule:
    """Declarative metadata for one built-in detection.

    ``prevents_failure`` answers "which concrete failure does this rule stop
    being invisible"; ``evidence_source`` answers "where would the evidence
    live". A rule that cannot answer both is not admitted to the table.
    """

    rule_id: str
    kind: str
    severity: str
    prevents_failure: str
    evidence_source: str
    phase: str = "observe"

    def __post_init__(self) -> None:
        if self.severity not in SEVERITIES:
            raise ValueError("unknown supervisor severity")
        for name in ("rule_id", "kind", "prevents_failure", "evidence_source", "phase"):
            value = getattr(self, name)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"supervisor rule field {name} must be nonempty text")

    def to_dict(self) -> dict[str, str]:
        return {
            "rule_id": self.rule_id,
            "kind": self.kind,
            "severity": self.severity,
            "prevents_failure": self.prevents_failure,
            "evidence_source": self.evidence_source,
            "phase": self.phase,
        }


#: Built-in rules. Adding a detector means adding its row here; tests assert
#: every emitted rule id is present and every row carries the metadata above.
SUPERVISOR_RULES: Mapping[str, SupervisorRule] = {
    "D0-command-rejected": SupervisorRule(
        rule_id="D0-command-rejected",
        kind="rejection",
        severity="info",
        prevents_failure=(
            "a rejected call leaves no cross-event trace after its one-off BlockError/回执"
        ),
        evidence_source="command/query gateway receipt or exception via Supervisor.observe_failure",
    ),
    "D1-unknown-identifier": SupervisorRule(
        rule_id="D1-unknown-identifier",
        kind="unknown_identifier",
        severity="error",
        prevents_failure=(
            "an error message points at a protocol id that is absent from the declared catalog "
            "(dead-pointer dead end, the r13-class harness failure)"
        ),
        evidence_source="rejection text tokens + declared command/query catalog from initialize",
    ),
    "D2-repeated-rejection": SupervisorRule(
        rule_id="D2-repeated-rejection",
        kind="repeated_rejection",
        severity="warn",
        prevents_failure="the same rejected call is repeated past the window without being noticed",
        evidence_source="gateway rejection keys (command, code, payload digest), sliding window",
    ),
    "D6-catalog-drift": SupervisorRule(
        rule_id="D6-catalog-drift",
        kind="catalog_drift",
        severity="error",
        prevents_failure="a wired command/query is missing from the catalog the kernel advertises",
        evidence_source="composition-root handlers vs declared command/query sets at initialize",
    ),
    "SUPERVISOR-FAULT": SupervisorRule(
        rule_id="SUPERVISOR-FAULT",
        kind="fault",
        severity="warn",
        prevents_failure="the observer itself fails and silently stops observing",
        evidence_source="Supervisor internal fault counter",
    ),
}


@dataclass(frozen=True)
class SupervisorEvent:
    rule_id: str
    kind: str
    command: str
    detail: Mapping[str, Any] = field(default_factory=dict)
    severity: str = "warn"
    prevents_failure: str = ""
    evidence_source: str = ""
    phase: str = "observe"

    def to_dict(self) -> dict[str, Any]:
        return {"rule_id": self.rule_id, "kind": self.kind, "command": self.command,
                "severity": self.severity, "prevents_failure": self.prevents_failure,
                "evidence_source": self.evidence_source, "phase": self.phase,
                "detail": dict(self.detail)}


class Supervisor:
    """Observe-only error supervisor.

    ``declared_commands`` / ``declared_queries`` are the catalog the kernel says it
    serves; ``wired_commands`` is what the composition root actually built. The
    difference is D6 (catalog drift) and is reported once at construction.
    """

    def __init__(self, declared_commands: Iterable[str], declared_queries: Iterable[str],
                 wired_commands: Iterable[str] = (),
                 wired_queries: Iterable[str] = (),
                 on_event: Callable[[dict[str, Any]], None] | None = None):
        self._declared_commands = frozenset(declared_commands)
        self._declared_queries = frozenset(declared_queries)
        self._declared = self._declared_commands | self._declared_queries
        self._wired = frozenset(wired_commands)
        self._wired_queries = frozenset(wired_queries)
        self._events: deque[SupervisorEvent] = deque(maxlen=MAX_EVENTS)
        self._rejections: Counter[tuple[str, str, str]] = Counter()
        self._seen: deque[tuple[str, str, str]] = deque(maxlen=D2_WINDOW)
        self._subscribers: list[Callable[[dict[str, Any]], None]] = []
        if on_event is not None:
            self.subscribe(on_event)
        self._faults = 0
        if self._wired or self._wired_queries:
            self.check_catalog()

    def subscribe(self, sink: Callable[[dict[str, Any]], None]) -> None:
        """Push channel: the sink receives every event dict as it is emitted.

        A sink that raises is counted as a supervisor fault and dropped; the
        kernel never lets an observer break a command.
        """
        self._subscribers.append(sink)

    # -- observation ------------------------------------------------------
    def check_catalog(self) -> list[SupervisorEvent]:
        """D6: wired commands/queries that the declared catalog does not name."""
        try:
            missing_commands = sorted(self._wired - self._declared_commands)
            missing_queries = sorted(self._wired_queries - self._declared_queries)
            if not missing_commands and not missing_queries:
                return []
            detail: dict[str, Any] = {}
            if missing_commands:
                detail["wired_not_declared"] = missing_commands
            if missing_queries:
                detail["wired_not_declared_queries"] = missing_queries
            return [self._emit("D6-catalog-drift", "catalog_drift", "<initialize>", detail)]
        except Exception:  # noqa: BLE001 - observe only, never raise
            return self._fault()

    def unknown_identifiers(self, text: str) -> list[str]:
        """D1: protocol ids quoted in a message that the catalog does not know."""
        try:
            found = []
            for token in _IDENT.findall(text or ""):
                if token in self._declared:
                    continue
                if token.split(".")[0] not in _NAMESPACES:
                    continue
                found.append(token)
            return sorted(set(found))
        except Exception:  # noqa: BLE001
            self._fault()
            return []

    def observe_failure(self, command: str, code: str, message: str,
                        payload_digest: str = "") -> list[SupervisorEvent]:
        events: list[SupervisorEvent] = []
        try:
            # Every rejection is a fact worth keeping; D1/D2 are escalations of it.
            events.append(self._emit("D0-command-rejected", "rejection", command,
                                     {"code": code, "message": (message or "")[:200]}))
            unknown = self.unknown_identifiers(message)
            if unknown:
                events.append(self._emit("D1-unknown-identifier", "unknown_identifier", command,
                                         {"tokens": unknown, "message": (message or "")[:200]}))
            key = (command, code or "", payload_digest or "")
            self._seen.append(key)
            self._rejections[key] += 1
            repeated = sum(1 for item in self._seen if item == key)
            if repeated >= D2_THRESHOLD:
                events.append(self._emit("D2-repeated-rejection", "repeated_rejection", command,
                                         {"code": code, "count": repeated, "window": D2_WINDOW}))
        except Exception:  # noqa: BLE001
            events.extend(self._fault())
        return events

    # -- reporting --------------------------------------------------------
    def events(self) -> list[dict[str, Any]]:
        return [event.to_dict() for event in self._events]

    def report(self) -> dict[str, Any]:
        return {"status": "ok" if not self._events else "observed",
                "events": len(self._events), "faults": self._faults,
                "declared_commands": len(self._declared_commands),
                "declared_queries": len(self._declared_queries),
                "wired_commands": len(self._wired),
                "wired_queries": len(self._wired_queries),
                "rule_count": len(SUPERVISOR_RULES),
                "rules": [rule.to_dict() for rule in SUPERVISOR_RULES.values()]}

    # -- internals --------------------------------------------------------
    def _emit(self, rule_id: str, kind: str, command: str,
              detail: Mapping[str, Any]) -> SupervisorEvent:
        rule = SUPERVISOR_RULES.get(rule_id)
        event = SupervisorEvent(
            rule_id=rule_id, kind=kind, command=command, detail=detail,
            severity=rule.severity if rule else "warn",
            prevents_failure=rule.prevents_failure if rule else "",
            evidence_source=rule.evidence_source if rule else "",
            phase=rule.phase if rule else "observe",
        )
        self._events.append(event)
        self._dispatch(event)
        return event

    def _dispatch(self, event: SupervisorEvent) -> None:
        """Distribute one event to every subscriber; failures stay inside."""
        if not self._subscribers:
            return
        payload = event.to_dict()
        for sink in list(self._subscribers):
            try:
                sink(payload)
            except Exception:  # noqa: BLE001 - a bad sink must not break the kernel
                self._faults += 1

    def _fault(self) -> list[SupervisorEvent]:
        """Supervisor fault is recorded, never propagated (fail-open)."""
        self._faults += 1
        return [self._emit("SUPERVISOR-FAULT", "fault", "<supervisor>", {"faults": self._faults})]

    # -- command guard ----------------------------------------------------
    def guard(self, command: str,
              handler: Callable[[str, Mapping[str, Any]], Any]) -> Callable[[str, Mapping[str, Any]], Any]:
        """Wrap one command handler. Observes, never alters the outcome."""

        def wrapped(name: str, params: Mapping[str, Any]) -> Any:
            try:
                result = handler(name, params)
            except Exception as exc:
                try:
                    code = getattr(exc, "code", "") or type(exc).__name__
                    digest = getattr(exc, "payload_digest", "")
                    self.observe_failure(command, str(code), str(exc), str(digest))
                except Exception:  # noqa: BLE001 - never mask the real error
                    pass
                raise
            try:
                receipt = (result or {}).get("receipt") if isinstance(result, Mapping) else None
                if isinstance(receipt, Mapping) and receipt.get("status") == "rejected":
                    error = receipt.get("error") or {}
                    self.observe_failure(command, str(error.get("code", "")),
                                         str(error.get("message", "")),
                                         str(receipt.get("input_hash", "")))
            except Exception:  # noqa: BLE001
                self._fault()
            return result

        return wrapped
