"""Backward-compatible re-export; implementation moved to domain.attempt.

The scoped file API only depends on contracts, so it lives in the domain layer
where both application services and internal providers may import it without
crossing the evidence/internal import boundary.
"""

from __future__ import annotations

from ...domain.attempt.scope_boundary import (  # noqa: F401
    ScopeBoundary,
    _covers,
    _identity,
    _intersection,
    _patterns,
    _plain,
    _relative,
)
