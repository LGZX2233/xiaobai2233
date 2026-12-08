"""Bounded local files for the opt-in skill workflow; never follow reparse points."""

from __future__ import annotations

import json
import os
import stat
import uuid
from contextlib import contextmanager
from pathlib import Path, PurePosixPath
from typing import Any

MAX_BYTES = 1024 * 1024


class SkillGrowthError(ValueError):
    """Invalid, stale, conflicting, or untrusted workflow input."""


def _check_component(path: Path) -> None:
    if not path.exists() and not path.is_symlink():
        return
    info = path.lstat()
    if stat.S_ISLNK(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
        raise SkillGrowthError(f"symlink/junction/reparse point forbidden: {path}")


def checked_root(value: str | Path) -> Path:
    path = Path(os.path.abspath(value))
    for component in (*reversed(path.parents), path):
        _check_component(component)
    if not path.is_dir():
        raise SkillGrowthError("repository root must be an existing directory")
    return path


def path_in(root: Path, relative: str | Path) -> Path:
    text = str(relative)
    if isinstance(relative, Path) and relative.is_absolute():
        try:
            text = relative.relative_to(root).as_posix()
        except ValueError as exc:
            raise SkillGrowthError("path outside repository") from exc
    if not text or "\\" in text or ":" in text:
        raise SkillGrowthError("use a repository-relative POSIX path")
    parts = PurePosixPath(text).parts
    if PurePosixPath(text).is_absolute() or any(p in {".", "..", ".git", ".venv"} for p in parts):
        raise SkillGrowthError("unsafe repository path")
    path = root
    _check_component(root)
    for part in parts:
        path /= part
        _check_component(path)
    return path


def read_bytes(root: Path, relative: str | Path) -> bytes:
    path = path_in(root, relative)
    if not path.is_file() or path.stat().st_size > MAX_BYTES:
        raise SkillGrowthError("missing, non-file, or oversized input")
    return path.read_bytes()


def _unique(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise SkillGrowthError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def json_loads(value: str | bytes) -> Any:
    try:
        return json.loads(value, object_pairs_hook=_unique, parse_constant=lambda v: (_ for _ in ()).throw(SkillGrowthError(f"non-finite JSON: {v}")))
    except (UnicodeError, json.JSONDecodeError) as exc:
        raise SkillGrowthError("invalid UTF-8 JSON") from exc


def read_json(root: Path, relative: str | Path) -> Any:
    return json_loads(read_bytes(root, relative))


def json_bytes(value: Any) -> bytes:
    return (json.dumps(value, ensure_ascii=False, allow_nan=False, sort_keys=True, indent=2) + "\n").encode("utf-8")


def immutable_write(root: Path, relative: str | Path, content: bytes) -> None:
    if len(content) > MAX_BYTES:
        raise SkillGrowthError("output exceeds size limit")
    path = path_in(root, relative)
    path.parent.mkdir(parents=True, exist_ok=True)
    path_in(root, relative)
    temp = path.with_name(f".skill-write-{uuid.uuid4().hex}.tmp")
    try:
        with temp.open("xb") as stream:
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        path_in(root, relative)
        try:
            # Hardlink publication is atomic and cannot replace an existing file.
            os.link(temp, path)
        except FileExistsError:
            if read_bytes(root, relative) != content:
                raise SkillGrowthError(f"immutable file conflict: {relative}") from None
    finally:
        if temp.exists():
            temp.unlink()


@contextmanager
def catalog_lock(root: Path, relative: str):
    """OS lock is released on process death; the harmless lock file persists."""
    path = path_in(root, relative)
    with path.open("a+b") as stream:
        if path.stat().st_size == 0:
            stream.write(b"0")
            stream.flush()
        stream.seek(0)
        acquired = False
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            acquired = True
            yield
        except OSError as exc:
            if not acquired:
                raise SkillGrowthError("catalog currently locked by another local writer") from exc
            raise
        finally:
            if acquired:
                stream.seek(0)
                if os.name == "nt":
                    msvcrt.locking(stream.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    fcntl.flock(stream.fileno(), fcntl.LOCK_UN)


def replace_registry(root: Path, relative: str, content: bytes) -> None:
    """Only called while holding the catalog's exclusive scope lock."""
    path = path_in(root, relative)
    temp = path.with_name(f".registry-{uuid.uuid4().hex}.tmp")
    temp_relative = temp.relative_to(root).as_posix()
    immutable_write(root, temp_relative, content)
    try:
        path_in(root, relative)
        os.replace(temp, path)
    finally:
        if temp.exists():
            temp.unlink()
