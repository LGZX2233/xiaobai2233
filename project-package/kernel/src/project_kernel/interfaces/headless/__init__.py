"""Host-neutral, synchronous skill adapter over the existing JSON-RPC contract."""

from .client import HeadlessClient, HeadlessError, UnknownCommandOutcome, skill_manifest

__all__ = ["HeadlessClient", "HeadlessError", "UnknownCommandOutcome", "skill_manifest"]
