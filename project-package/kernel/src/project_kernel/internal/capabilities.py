"""Collect explicit declarations without guessing capabilities from method names."""

from itertools import chain

from ..contracts.validation import validate_provider_capabilities


def read_provider_capabilities(provider):
    method = getattr(provider, "capabilities", None)
    if not callable(method):
        return None
    value = method()
    body = value.to_dict() if hasattr(value, "to_dict") else dict(value)
    validate_provider_capabilities([body])
    return body


def collect_provider_capabilities(*providers, declarations=()):
    """Collect provider declarations, reusing any already read during composition."""
    declared = {}
    for body in chain(declarations, map(read_provider_capabilities, providers)):
        if body is None:
            continue
        pid = body["provider_id"]
        if pid in declared and declared[pid] != body:
            raise ValueError(f"conflicting provider capability declarations: {pid}")
        declared[pid] = body
    return [declared[key] for key in sorted(declared)]
