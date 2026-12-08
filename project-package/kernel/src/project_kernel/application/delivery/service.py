"""DeliveryService: verification -> approval -> real delivery -> closure (P04).

Contract spine (design 03/04): freeze an immutable snapshot (JCS+SHA-256 over
the body, shell metadata excluded), request a human approval, only a trusted
human may decide/revoke, apply through an injected delivery provider, and settle
with a queried effect. Reconciliation never replays an external write and a
missing target alone is never proof of "no effect".

Everything is persisted on the P01 revision ledger: reports, validity
assessments, decisions, operations, archive manifests and archive status are
append-only revisions, so an old report/receipt is never overwritten.

The implementation is split into cohesive command mixins; this module is the
only importable entry point and keeps the original constructor and public API.
"""

from __future__ import annotations

from typing import Any, Iterable

from ...data.store.store import Store
from ...domain.delivery.effect_class import validate_provider_effect_declaration
from ...internal.delivery_provider_ports import DeliveryProvider
from .approvals import ApprovalMixin
from .closure import ClosureMixin
from .common import (
    CAP_APPROVAL,
    CAP_DELIVERY,
    CAP_DISPATCH,
    CAP_VERIFICATION,
    DECISION_ACTIONS,
    DeliveryBase,
)
from .operations import OperationMixin
from .reconciliation import ReconciliationMixin
from .review import ReviewMixin
from .snapshots import SnapshotMixin
from .verification import VerificationMixin

__all__ = [
    "CAP_APPROVAL",
    "CAP_DELIVERY",
    "CAP_DISPATCH",
    "CAP_VERIFICATION",
    "DECISION_ACTIONS",
    "DeliveryService",
]


class DeliveryService(
    DeliveryBase,
    SnapshotMixin,
    ApprovalMixin,
    VerificationMixin,
    ReviewMixin,
    OperationMixin,
    ReconciliationMixin,
    ClosureMixin,
):
    """Single facade for the P04 delivery workflow (see module docstring)."""

    def __init__(
        self,
        store: Store,
        provider: DeliveryProvider | None = None,
        artifact_storage: Any | None = None,
        *,
        approval_ttl_seconds: int | None = None,
        trusted_human_check_principals: Iterable[str] = (),
    ):
        self.store = store
        #: The provider owns all external delivery effects and observations.
        self.provider = provider
        #: Registration-time proof: the effect declaration must be readable and
        #: internally consistent, or the provider is refused before it can run.
        self.effect_class = (
            None if provider is None else validate_provider_effect_declaration(provider)
        )
        #: Required artifacts can freeze only with a configured verification port.
        self.artifact_storage = artifact_storage
        #: Optional default expiry for delivery approvals. ``None`` preserves
        #: the historical never-expiring behaviour; a positive value stamps a
        #: computed ``expires_at`` on approvals created by ``delivery.request``
        #: so pending requests cannot queue forever unnoticed.
        self.approval_ttl_seconds = approval_ttl_seconds
        #: C2 trustee gate: only these principals may supply
        #: ``human_attested_check_ids`` on verification.run. ``record_review``
        #: stays the human-only command; this whitelist is the second, trusted
        #: channel (an integrator concern, empty by default so a machine actor
        #: can never claim "I looked").
        self.trusted_human_check_principals = frozenset(trusted_human_check_principals)
