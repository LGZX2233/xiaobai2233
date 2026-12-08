"""Bounded, complete byte snapshots of a trusted Store execution root.

Double scans detect ordinary concurrent changes. They do not provide OS isolation
or an atomic filesystem snapshot against a hostile process.
"""

from __future__ import annotations

import base64
import hashlib
import os
import stat
from pathlib import Path

from ...contracts import sha256_digest
from ...contracts.errors import KernelError, invalid_input, stale_revision


def canonical_path(value: str) -> str:
    if (
        not isinstance(value, str) or not value
        or any(c in value for c in "\\:*?[]<>|\"")
        or any(p in {"", ".", ".."} or p.endswith((".", " ")) for p in value.split("/"))
        or any(ord(c) < 32 for c in value)
        or Path(value).is_absolute()
    ):
        raise KernelError(invalid_input("snapshot paths must be canonical relative paths"))
    return value


def _plain(info):
    return not (stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400)


def _identity(info):
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


def snapshot_root(path, *, max_files=10000, max_bytes=64 * 1024 * 1024):
    """Read every plain file; fail instead of reporting a truncated snapshot."""
    root = Path(path).absolute()

    def scan():
        for part in (*reversed(root.parents), root):
            if not _plain(part.lstat()):
                raise KernelError(invalid_input("snapshot root contains a link/reparse point"))
        initial = root.lstat()
        if not stat.S_ISDIR(initial.st_mode) or root.resolve(strict=True) != root:
            raise KernelError(invalid_input("snapshot root must be a plain canonical directory"))
        files = []
        total = 0

        def walk(directory):
            nonlocal total
            directory_info = directory.lstat()
            if not _plain(directory_info) or not stat.S_ISDIR(directory_info.st_mode):
                raise KernelError(invalid_input("snapshot directory is not plain"))
            for entry in sorted(directory.iterdir(), key=lambda p: p.name):
                info = entry.lstat()
                if not _plain(info):
                    raise KernelError(invalid_input("snapshot rejects links/reparse points"))
                if stat.S_ISDIR(info.st_mode):
                    walk(entry)
                    continue
                relative = canonical_path(entry.relative_to(root).as_posix())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise KernelError(invalid_input("snapshot requires plain single-link files"))
                if len(files) >= max_files or total + info.st_size > max_bytes:
                    raise KernelError(invalid_input("snapshot limit exceeded; incomplete scans refused"))
                descriptor = os.open(entry, os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0))
                with os.fdopen(descriptor, "rb") as stream:
                    opened = os.fstat(stream.fileno())
                    data = stream.read(max_bytes - total + 1)
                    finished = os.fstat(stream.fileno())
                if (
                    _identity(info) != _identity(opened)
                    or _identity(opened) != _identity(finished)
                    or _identity(info) != _identity(entry.lstat())
                    or opened.st_nlink != 1 or len(data) != info.st_size
                    or len(data) + total > max_bytes
                ):
                    raise KernelError(stale_revision("snapshot file changed during read"))
                total += len(data)
                files.append({
                    "path": relative, "size": len(data),
                    "digest": hashlib.sha256(data).hexdigest(),
                    "bytes_base64": base64.b64encode(data).decode("ascii"),
                })
            if _identity(directory_info) != _identity(directory.lstat()):
                raise KernelError(stale_revision("snapshot directory changed during scan"))

        walk(root)
        if _identity(initial) != _identity(root.lstat()):
            raise KernelError(stale_revision("snapshot root identity changed"))
        return {"files": files, "files_digest": sha256_digest(files)}

    try:
        first = scan()
        if first != scan():
            raise KernelError(stale_revision("execution root changed between snapshot scans"))
        return first
    except (OSError, RuntimeError, ValueError) as exc:
        raise KernelError(invalid_input("execution root cannot be completely snapshotted")) from exc


def file_bytes(snapshot):
    result = {}
    for item in snapshot["files"]:
        path = canonical_path(item["path"])
        data = base64.b64decode(item["bytes_base64"], validate=True)
        if path in result or len(data) != item["size"] or hashlib.sha256(data).hexdigest() != item["digest"]:
            raise KernelError(invalid_input("saved snapshot content digest differs"))
        result[path] = data
    if snapshot["files_digest"] != sha256_digest(snapshot["files"]):
        raise KernelError(invalid_input("saved snapshot files digest differs"))
    return result
