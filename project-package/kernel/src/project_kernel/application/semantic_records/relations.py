"""Computed relation state for semantic records.

The envelope stores exact references plus a relation word. This module derives
the consumer-facing state from those words; it stores nothing and performs no
I/O, so a record's authoritative payload stays the immutable revision. Adding a
relation word here does not change a record's ``status`` or head pointer - a
consumer that wants "contested" reads the computed value, it never writes it.

Vocabulary (additive to ``semantic_record.v1``):

- ``supports`` / ``evidence``: the referenced revision supports this record.
- ``contradicts``: the referenced revision conflicts with this record.
- ``corrects`` / ``supersedes`` / ``derived_from``: change/derivation lineage.
"""

from __future__ import annotations

from collections import Counter
from typing import Any, Iterable, Mapping

from .models import RELATION_TYPES

SUPPORT_RELATIONS = frozenset({"supports", "evidence"})
CONFLICT_RELATIONS = frozenset({"contradicts"})

#: Deterministic result for consumers that only need one label.
RELATION_STATES = ("supported", "contested", "unrecorded")


def summarize_relations(relations: Iterable[Mapping[str, Any]]) -> dict[str, int]:
    """Count relations by word, rejecting unknown words.

    The input is the ``relations`` array of a semantic envelope. Unknown words
    raise instead of being ignored: silently dropping them would make a
    consumer believe it saw the complete evidence graph.
    """
    counts: Counter[str] = Counter()
    for item in relations:
        if not isinstance(item, Mapping):
            raise ValueError("relation must be an object")
        relation = item.get("relation")
        if not isinstance(relation, str) or relation not in RELATION_TYPES:
            raise ValueError("unknown semantic relation")
        counts[relation] += 1
    return dict(sorted(counts.items()))


def relation_state(relations: Iterable[Mapping[str, Any]]) -> str:
    """Compute ``supported`` / ``contested`` / ``unrecorded``.

    Contradiction wins over support: one conflicting source makes the label
    ``contested`` until a human or a new record resolves it. This is a derived
    label, not a stored status change.
    """
    counts = summarize_relations(relations)
    if any(relation in counts for relation in CONFLICT_RELATIONS):
        return "contested"
    if any(relation in counts for relation in SUPPORT_RELATIONS):
        return "supported"
    return "unrecorded"


__all__ = [
    "CONFLICT_RELATIONS",
    "RELATION_STATES",
    "SUPPORT_RELATIONS",
    "relation_state",
    "summarize_relations",
]
