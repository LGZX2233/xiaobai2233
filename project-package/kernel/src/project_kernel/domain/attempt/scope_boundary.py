"""A narrow file API for a trusted in-process scoped executor.

The provider remains trusted Python code and can bypass this API. Component,
root-identity and opened-file checks reduce accidental escapes but do not remove
the filesystem rename race between checking a path and opening it. This is not
an OS sandbox or an arbitrary-code execution boundary.

The relative-files.v1 profile requires exact resolved relative spelling,
including letter case; Windows short-name aliases do not grant file access.
"""

from __future__ import annotations

import json
import os
import stat
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from ...contracts import sha256_digest
from ...contracts.errors import KernelError, capability_unavailable, invalid_input

_CAPABILITIES = frozenset({"file.read", "file.write", "network.none"})
_GLOB_CHARS = frozenset("*?[]")
_WINDOWS_DEVICES = frozenset(
    {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
    | {f"{prefix}{digit}" for prefix in ("COM", "LPT") for digit in "123456789¹²³"}
)


def _relative(value: Any, *, pattern: bool = False) -> str:
    if not isinstance(value, str) or not value:
        raise KernelError(invalid_input("scope paths must be nonempty relative strings"))
    subtree = pattern and value.endswith("/**")
    literal = value[:-3] if subtree else value
    parts = literal.split("/")
    if (
        not literal
        or any(char in '\\:<>"|' or ord(char) < 32 or ord(char) == 127 for char in literal)
        or any(char in _GLOB_CHARS for char in literal)
        or any(
            part in {"", ".", ".."}
            or part.endswith((".", " "))
            or part.split(".", 1)[0].rstrip(" ").upper() in _WINDOWS_DEVICES
            for part in parts
        )
        or Path(literal).is_absolute()
    ):
        raise KernelError(invalid_input("scope paths require canonical POSIX relative paths"))
    return literal + ("/**" if subtree else "")


def validate_relative_file_path(value: str) -> str:
    """Validate one literal path with the same spelling rules as scoped file IO."""
    return _relative(value)


def _covers(pattern: str, path: str) -> bool:
    return path.startswith(pattern[:-2]) if pattern.endswith("/**") else path == pattern


def _patterns(value: Any) -> tuple[str, ...]:
    if not isinstance(value, (list, tuple)):
        raise KernelError(invalid_input("scope path sets must be arrays"))
    normalized = sorted({_relative(item, pattern=True) for item in value})
    return tuple(
        item
        for item in normalized
        if not any(
            other != item and other.endswith("/**") and _covers(other, item)
            for other in normalized
        )
    )


def _intersection(first: tuple[str, ...], second: tuple[str, ...]) -> tuple[str, ...]:
    result = []
    for left in first:
        for right in second:
            if left == right or (right.endswith("/**") and _covers(right, left)):
                result.append(left)
            elif left.endswith("/**") and _covers(left, right):
                result.append(right)
    return _patterns(result)


def _identity(info: os.stat_result) -> tuple[int, int]:
    return info.st_dev, info.st_ino


def _plain(info: os.stat_result) -> bool:
    return not (
        stat.S_ISLNK(info.st_mode)
        or getattr(info, "st_file_attributes", 0)
        & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    )


class ScopeBoundary:
    """Intersect packet and branch permissions inside one immutable root identity."""

    def __init__(self, root, *, branch_scope, packet_scope):
        if not isinstance(branch_scope, Mapping) or not isinstance(packet_scope, Mapping):
            raise KernelError(invalid_input("branch and packet scopes must be mappings"))
        capabilities = branch_scope.get("capabilities")
        if (
            not isinstance(capabilities, (list, tuple))
            or not all(isinstance(item, str) for item in capabilities)
        ):
            raise KernelError(invalid_input("branch capabilities must be an array of strings"))
        unknown = set(capabilities) - _CAPABILITIES
        if unknown:
            raise KernelError(
                capability_unavailable("relative-files.v1 does not support: " + ", ".join(sorted(unknown)))
            )
        branch_paths = _patterns(branch_scope.get("paths"))
        packet_reads = _patterns(packet_scope.get("read_paths"))
        packet_writes = _patterns(packet_scope.get("write_paths"))
        try:
            self._root_path = Path(root).absolute()
            self._check_components(self._root_path)
            self._root = self._root_path.resolve(strict=True)
            root_info = self._root_path.lstat()
            if not stat.S_ISDIR(root_info.st_mode) or self._root_path != self._root:
                raise KernelError(invalid_input("execution root must be a plain canonical directory"))
            self._root_identity = _identity(root_info)
            policy = json.loads(
                json.dumps(packet_scope.get("network_policy_ref"), ensure_ascii=False, allow_nan=False)
            )
        except (OSError, TypeError, ValueError, RuntimeError) as exc:
            raise KernelError(invalid_input("execution root or network policy reference is invalid")) from exc
        if policy is not None and not isinstance(policy, dict):
            raise KernelError(invalid_input("network_policy_ref must be an object or null"))
        caps = sorted(set(capabilities))
        self._reads = _intersection(branch_paths, packet_reads) if "file.read" in caps else ()
        self._writes = _intersection(branch_paths, packet_writes) if "file.write" in caps else ()
        self._description = {
            "profile": "relative-files.v1",
            "root": str(self._root),
            "branch_paths": list(branch_paths),
            "read_paths": list(self._reads),
            "write_paths": list(self._writes),
            "capabilities": caps,
            "network_policy_ref": policy,
            "network_policy": "deny",
        }
        self._digest = sha256_digest(self._description)

    @property
    def description(self) -> dict[str, Any]:
        return json.loads(json.dumps(self._description, ensure_ascii=False))

    @property
    def digest(self) -> str:
        return self._digest

    @staticmethod
    def _check_components(path: Path) -> None:
        for component in (*reversed(path.parents), path):
            info = component.lstat()
            if not _plain(info):
                raise KernelError(invalid_input("scope paths cannot contain links or reparse points"))

    def _check_root(self) -> None:
        self._check_components(self._root_path)
        info = self._root_path.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or self._root_path.resolve(strict=True) != self._root
            or _identity(info) != self._root_identity
        ):
            raise KernelError(invalid_input("execution root identity changed"))

    def _check_spelling(self, target: Path, relative: str) -> None:
        resolved = target.resolve(strict=True)
        if not resolved.is_relative_to(self._root):
            raise KernelError(invalid_input("scope path is outside the execution root"))
        if resolved.relative_to(self._root).as_posix() != relative:
            raise KernelError(invalid_input("scope path spelling differs from canonical relative path"))

    def _target(self, relative_path: str, permissions: tuple[str, ...], *, writing=False):
        relative = validate_relative_file_path(relative_path)
        if not any(_covers(item, relative) for item in permissions):
            raise KernelError(capability_unavailable("scope does not allow this file operation"))
        self._check_root()
        target = self._root / relative
        self._check_components(target.parent)
        if not target.parent.is_dir():
            raise KernelError(invalid_input("scope file parent must be a directory"))
        self._check_spelling(target.parent, relative.rpartition("/")[0] or ".")
        try:
            info = target.lstat()
        except FileNotFoundError:
            if writing:
                return target, None
            raise
        if (
            not _plain(info)
            or not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1
        ):
            raise KernelError(invalid_input("scope file must be a plain file with one link"))
        self._check_spelling(target, relative)
        return target, info

    def _open(self, relative_path, permissions, *, writing=False):
        target, prior = self._target(relative_path, permissions, writing=writing)
        flags = os.O_WRONLY if writing else os.O_RDONLY
        flags |= getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
        if prior is None:
            flags |= os.O_CREAT | os.O_EXCL
        descriptor = os.open(target, flags, 0o600)
        try:
            opened = os.fstat(descriptor)
            if (
                not stat.S_ISREG(opened.st_mode)
                or opened.st_nlink != 1
                or (prior is not None and _identity(opened) != _identity(prior))
            ):
                raise KernelError(invalid_input("scope file identity changed while opening"))
            _, current = self._target(relative_path, permissions)
            if _identity(opened) != _identity(current):
                raise KernelError(invalid_input("scope file identity differs from the checked path"))
            return descriptor
        except BaseException:
            os.close(descriptor)
            raise

    def read_bytes(self, relative_path: str) -> bytes:
        try:
            descriptor = self._open(relative_path, self._reads)
            with os.fdopen(descriptor, "rb") as stream:
                return stream.read()
        except (OSError, ValueError, RuntimeError) as exc:
            raise KernelError(invalid_input("scope file cannot be read safely")) from exc

    def write_bytes(self, relative_path: str, value: bytes) -> None:
        if not isinstance(value, bytes):
            raise KernelError(invalid_input("scope writes require bytes"))
        try:
            descriptor = self._open(relative_path, self._writes, writing=True)
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(value)
                stream.truncate()
        except (OSError, ValueError, RuntimeError) as exc:
            raise KernelError(invalid_input("scope file cannot be written safely")) from exc
