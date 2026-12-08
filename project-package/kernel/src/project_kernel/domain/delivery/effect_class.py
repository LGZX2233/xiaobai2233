"""Provider effect classes: declared recovery semantics, proven at registration.

Every delivery provider declares what its recovery behaviour *is*; the kernel
derives one of three effect classes from the declaration and refuses any
provider whose declaration cannot support a decidable recovery story. After
registration, retry/reconcile decisions read the class instead of re-deriving
booleans at each call site, so the recovery matrix below is generated from the
declaration rather than maintained by review discipline.

Effect classes
--------------

``idempotent_replay``
    Repeating the same-operation apply converges to one effect (declared) and
    the kernel can verify convergence through effect observation. Same-key
    retries may resume a started apply.

``reconcile_required``
    The kernel can *observe* the external effect but must never replay the
    write. A crash after start leaves the operation unknown until reconcile
    settles it from observation.

``no_replay``
    Neither replay nor observation is guaranteed. A crash after start can only
    be resolved by a human decision (revoke, then re-approve); the operation
    stays unknown and every automatic path refuses.

Derived from the existing :class:`ProviderCapabilities` flags — no frozen
schema changes: ``idempotent_apply`` and ``can_query_effect`` together decide
the class, and contradictory declarations fail registration.
"""

from __future__ import annotations

from typing import Any, Mapping

from ...contracts.errors import KernelError, invalid_input

IDEMPOTENT_REPLAY = "idempotent_replay"
RECONCILE_REQUIRED = "reconcile_required"
NO_REPLAY = "no_replay"

EFFECT_CLASSES = (IDEMPOTENT_REPLAY, RECONCILE_REQUIRED, NO_REPLAY)


def _flag(declared: Any, name: str) -> bool:
    if isinstance(declared, Mapping):
        return declared.get(name) is True
    return getattr(declared, name, False) is True


def derive_effect_class(declared: Any) -> str:
    """Map provider capability flags onto one effect class.

    ``idempotent_apply`` without ``can_query_effect`` is rejected outright:
    a provider that claims replay safety but offers no way to observe the
    converged effect cannot prove its own claim, so the kernel refuses to
    trust it (registration error, not a silent downgrade).
    """
    idempotent = _flag(declared, "idempotent_apply")
    observable = _flag(declared, "can_query_effect")
    if idempotent and observable:
        return IDEMPOTENT_REPLAY
    if idempotent:
        raise KernelError(
            invalid_input(
                "provider declares idempotent_apply but not can_query_effect: "
                "replay convergence would be unprovable; provide effect "
                "observation or withdraw the idempotency claim"
            )
        )
    if observable:
        return RECONCILE_REQUIRED
    return NO_REPLAY


def validate_provider_effect_declaration(provider: Any) -> str:
    """Read and prove a provider's effect declaration at registration time.

    Returns the derived effect class. Raises ``KernelError`` with an
    actionable message when the declaration is unreadable or contradictory —
    a broken or missing declaration can never silently downgrade to
    "no replay" at runtime.
    """
    capabilities = getattr(provider, "capabilities", None)
    if not callable(capabilities):
        raise KernelError(
            invalid_input(
                "delivery provider must expose callable capabilities() declaring "
                "its effect class (idempotent_apply / can_query_effect)"
            )
        )
    try:
        declared = capabilities()
    except Exception as exc:  # noqa: BLE001 - surfaced as a typed kernel error
        raise KernelError(
            invalid_input(f"provider capabilities() failed: {type(exc).__name__}")
        ) from exc
    if declared is None:
        raise KernelError(
            invalid_input("provider capabilities() returned nothing; effect class undecidable")
        )
    return derive_effect_class(declared)


#: Crash points mirror the public AC23 crash-point vocabulary.
CRASH_POINTS = ("before_claim", "after_claim", "after_start", "after_effect")

#: (effect_class, crash_point) -> the action the kernel may take on retry.
#: ``resume_apply`` continues the same operation (CAS-gated); ``observe``
#: runs reconcile-only; ``manual`` means only a human decision may proceed.
RECOVERY_MATRIX: dict[tuple[str, str], str] = {}
for _class in EFFECT_CLASSES:
    for _point in CRASH_POINTS:
        if _point in ("before_claim", "after_claim"):
            # No effect has started yet; resuming the pre-start window is
            # provider-independent (this is exactly the claimed-window CAS).
            RECOVERY_MATRIX[(_class, _point)] = "resume_apply"
        elif _point == "after_start":
            RECOVERY_MATRIX[(_class, _point)] = {
                IDEMPOTENT_REPLAY: "resume_apply",
                RECONCILE_REQUIRED: "observe",
                NO_REPLAY: "manual",
            }[_class]
        else:  # after_effect: the write may already have landed
            RECOVERY_MATRIX[(_class, _point)] = {
                IDEMPOTENT_REPLAY: "resume_apply",
                RECONCILE_REQUIRED: "observe",
                NO_REPLAY: "manual",
            }[_class]


def recovery_matrix() -> dict[str, dict[str, str]]:
    """Nested view {effect_class: {crash_point: action}} for docs and tests."""
    nested: dict[str, dict[str, str]] = {}
    for (effect_class, point), action in RECOVERY_MATRIX.items():
        nested.setdefault(effect_class, {})[point] = action
    return nested


def allowed_recovery_action(effect_class: str, crash_point: str) -> str:
    """Single lookup used by retry paths; unknown inputs are kernel errors."""
    try:
        return RECOVERY_MATRIX[(effect_class, crash_point)]
    except KeyError as exc:
        raise KernelError(
            invalid_input(f"unknown effect class or crash point: {effect_class}/{crash_point}")
        ) from exc
