"""Read-only view over the descriptive user profile claim ledger (G11).

Status: experimental, additive 1.1.0. The ledger file remains the single
source; this reader exposes only **confirmed** project-scope claims so a UI
can show them without inferring, scoring or exposing inferred/conversation
material. Writes, corrections and deletion stay with the user's own CLI
(``python -m project_kernel.profile``); the kernel never rewrites the ledger.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from ..contracts.errors import KernelError, as_of_unavailable, invalid_input
from .claims import claim_states, ledger_head, load_ledger
from .cli import LEDGER


class ProfileLedgerReader:
    """Bind one explicitly configured workspace root, in read-only fashion."""

    def __init__(self, root: Path | str, *, store=None):
        path = Path(root)
        if not path.is_absolute():
            raise ValueError("profile_root must be an absolute path")
        self.ledger_path = path / LEDGER
        self.root = path
        # The composing kernel injects its own project store so every read is
        # scope-checked exactly like the other query surfaces.
        self.store = store

    def view(self, scope, *, as_of_seq=None) -> dict[str, Any]:
        """Confirmed project-scope claims only; unknown stays excluded."""
        if self.store is not None:
            from ..application.security import require_scope

            require_scope(self.store, scope, "project.read")
        if as_of_seq is not None:
            # The independent ledger has its own digest, not a Store commit sequence.
            raise KernelError(as_of_unavailable())
        try:
            claims = load_ledger(self.ledger_path)
        except FileNotFoundError as exc:
            raise KernelError(
                invalid_input(f"profile claim ledger is not readable: {self.ledger_path}")
            ) from exc
        except ValueError as exc:
            raise KernelError(invalid_input(f"profile claim ledger is invalid: {exc}")) from exc
        states = claim_states(claims)
        confirmed = [
            claim.payload
            for claim in claims
            if claim.payload["scope"]["kind"] == "project"
            and claim.payload["confirmation"] == "confirmed"
            and states[claim.claim_id] == "current"
        ]
        return {
            "schema": "profile.view/1",
            "ledger_head": ledger_head(claims),
            "claims": [
                {
                    "claim_id": item["claim_id"],
                    "key": item["key"],
                    "kind": item["kind"],
                    "topic": item["topic"],
                    "statement": item["statement"],
                    "application": item.get("application"),
                    "review_after": item["validity"]["review_after"],
                }
                for item in confirmed
            ],
            "counts": {"confirmed_current": len(confirmed), "ledger_total": len(claims)},
            "note": "Confirmed project-scope claims only; inferred and conversation claims are never projected here",
        }


__all__ = ["ProfileLedgerReader"]
