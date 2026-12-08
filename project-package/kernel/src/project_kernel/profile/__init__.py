"""Claim ledger and Markdown projection for the descriptive user profile.

Status: experimental. No RPC command, no background sync. The ledger is the
source; Markdown is a projection whose digest is recomputed, not trusted.
"""
from .claims import (
    Claim,
    LedgerError,
    claim_states,
    current_claims,
    duplicate_keys,
    ledger_head,
    load_ledger,
    review_due,
    validate_claim,
)
from .projection import (
    ProjectionError,
    apply,
    check,
    read_front_matter,
    read_region,
    region_digest,
    render,
    with_digests,
)
from .use import UseError, append_use, build_use, claims_to_review, load_uses

__all__ = [
    "Claim",
    "LedgerError",
    "ProjectionError",
    "UseError",
    "append_use",
    "apply",
    "build_use",
    "check",
    "claim_states",
    "claims_to_review",
    "current_claims",
    "duplicate_keys",
    "ledger_head",
    "load_ledger",
    "load_uses",
    "read_front_matter",
    "read_region",
    "region_digest",
    "render",
    "review_due",
    "validate_claim",
    "with_digests",
]
