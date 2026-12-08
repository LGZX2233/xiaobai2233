"""JSON value checks shared by wire encoding and RFC8785 digests."""

from __future__ import annotations

import math
from typing import Any


def validate_json_value(value: Any) -> None:
    """Reject lossy JSON coercions, invalid Unicode, and circular containers."""
    active: set[int] = set()
    pending = [(value, False)]
    while pending:
        item, leaving = pending.pop()
        if leaving:
            active.remove(id(item))
            continue
        if item is None or type(item) is bool:
            continue
        if type(item) is str:
            item.encode("utf-8")
            continue
        if type(item) is int:
            if abs(item) > 9007199254740991:
                raise ValueError("integer JSON values outside the safe range must be strings")
            continue
        if type(item) is float:
            try:
                finite = math.isfinite(item)
            except OverflowError:
                finite = False
            if not finite:
                raise ValueError("non-finite JSON number")
            if item.is_integer() and abs(item) > 9007199254740991:
                raise ValueError("integer JSON values outside the safe range must be strings")
            continue
        if type(item) not in (dict, list):
            raise TypeError("value is not a JSON value")
        if id(item) in active:
            raise ValueError("circular JSON value")
        active.add(id(item))
        pending.append((item, True))
        if type(item) is dict:
            for key, child in item.items():
                if type(key) is not str:
                    raise TypeError("JSON object keys must be strings")
                key.encode("utf-8")
                pending.append((child, False))
        else:
            pending.extend((child, False) for child in item)


def normalize_negative_zero(value: Any) -> Any:
    """Return a JSON-safe tree with every numeric negative zero normalized."""
    if type(value) not in (dict, list):
        if type(value) is float and value == 0:
            return 0.0
        return value
    root: Any = {} if type(value) is dict else [None] * len(value)
    pending = [(value, root)]
    while pending:
        source, target = pending.pop()
        if type(source) is dict:
            for key, child in source.items():
                if type(child) in (dict, list):
                    nested: Any = {} if type(child) is dict else [None] * len(child)
                    target[key] = nested
                    pending.append((child, nested))
                else:
                    target[key] = 0.0 if type(child) is float and child == 0 else child
        else:
            for index, child in enumerate(source):
                if type(child) in (dict, list):
                    nested = {} if type(child) is dict else [None] * len(child)
                    target[index] = nested
                    pending.append((child, nested))
                else:
                    target[index] = 0.0 if type(child) is float and child == 0 else child
    return root
