"""Portable path checks and operating-system file primitives for project interchange."""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import unicodedata
from contextlib import contextmanager
from pathlib import Path

DEFAULT_MANIFEST = "xiaobai.project.json"
STATE = ".xiaobai/project-import"
MAX_TEXT = 1024 * 1024
MAX_MEDIA = 4 * 1024 * 1024
MAX_HASH = 64 * 1024 * 1024
MAX_SCAN = 1024
MAX_INVENTORY_BYTES = 128 * 1024 * 1024
TEXT = frozenset(
    ".md .txt .rst .adoc .csv .tsv .json .jsonl .yaml .yml .toml .ini .cfg .conf .log .properties .xml .py .js .mjs .cjs .ts .tsx .jsx .css .scss .html .sql .go .rs .java .kt .cs .cpp .c .h .sh .ps1 .rb .php .swift .vue".split()
)
MEDIA = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".bmp": "image/bmp",
}
DISCOVER = (
    (TEXT - {".jsonl", ".log"})
    | MEDIA.keys()
    | {".xlsx", ".xls", ".ods", ".docx", ".odt", ".pptx", ".svg", ".tif", ".tiff"}
)
SKIP = frozenset(
    ".git .hg .svn .xiaobai .codex .claude .aws .ssh .gnupg .config .venv .validation-tmp .pytest_cache .mypy_cache .ruff_cache node_modules __pycache__ .next dist build coverage private backups".split()
)
PRIVATE_SUFFIXES = frozenset(".pem .key .p12 .pfx .jks .sqlite .sqlite3 .db .kdbx".split())
DEVICE = re.compile(r"(?:CON|CONIN\$|CONOUT\$|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])", re.I)


class FileIssue(ValueError):
    def __init__(self, code: str, path: str | None = None, action: str = "review"):
        super().__init__(code)
        self.issue = {"code": code, "action": action}
        if path is not None:
            self.issue["path"] = path


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def json_bytes(value: object) -> bytes:
    return (
        json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2, allow_nan=False) + "\n"
    ).encode()


def unique_json(raw: bytes):
    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError("duplicate_json_key")
            result[key] = value
        return result

    return json.loads(raw.decode("utf-8-sig"), object_pairs_hook=unique)


def selected_root(value: object) -> Path:
    if not isinstance(value, str) or not Path(value).is_absolute():
        raise FileIssue("selected_root_required", action="select-project-directory")
    try:
        path = Path(value).resolve(strict=True)
        if path.is_dir():
            return path
    except (OSError, RuntimeError):
        pass
    raise FileIssue("selected_root_unavailable", action="select-project-directory")


def private_segment(segment: str) -> bool:
    name = segment.casefold()
    return (
        name in SKIP
        or name
        in {
            ".npmrc",
            ".pypirc",
            ".netrc",
            "credentials",
            "secrets",
            "auth.json",
            "id_ed25519",
            "id_rsa",
        }
        or name == ".env"
        or name.startswith((".env.", "credentials.", "secrets."))
        or Path(name).suffix in PRIVATE_SUFFIXES
    )


def relative(value: object, *, internal: bool = False) -> str:
    if not isinstance(value, str) or not value or len(value) > 1024:
        raise FileIssue("invalid_relative_path")
    parts = value.split("/")
    for part in parts:
        if (
            not part
            or part in {".", ".."}
            or part.startswith(" ")
            or part.endswith((".", " "))
            or DEVICE.fullmatch(part.split(".", 1)[0].rstrip(" "))
            or any(ord(char) < 32 or char in '\\:<>|?*"' for char in part)
        ):
            raise FileIssue("invalid_relative_path", value)
    if not internal and any(private_segment(part) for part in parts):
        raise FileIssue("restricted_path", value)
    return value


def normalized_name(path: str) -> str:
    return unicodedata.normalize("NFC", path)


def cross_platform_key(path: str) -> str:
    return normalized_name(normalized_name(path).casefold())


def aliases(paths) -> dict[str, list[str]]:
    groups = {}
    for path in paths:
        parts = path.split("/")
        for end in range(1, len(parts) + 1):
            prefix = "/".join(parts[:end])
            group = groups.setdefault(cross_platform_key(prefix), {})
            spelling = prefix if end == len(parts) else normalized_name(prefix)
            group.setdefault(spelling, set()).add(path)
    conflicts = {}
    for spellings in groups.values():
        if len(spellings) > 1:
            names = sorted(set().union(*spellings.values()))
            for name in names:
                conflicts[name] = names
    return conflicts


def _alias(path: Path) -> bool:
    info = path.lstat()
    return stat.S_ISLNK(info.st_mode) or bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def safe_path(root: Path, value: object, *, internal: bool = False) -> Path:
    name = relative(value, internal=internal)
    current = root
    for segment in name.split("/"):
        key = cross_platform_key(segment)
        try:
            with os.scandir(current) as siblings:
                matches = [
                    entry.name for entry in siblings if cross_platform_key(entry.name) == key
                ]
        except FileNotFoundError:
            current /= segment
            continue
        if len(matches) > 1 or matches and normalized_name(matches[0]) != normalized_name(segment):
            raise FileIssue("path_alias_conflict", name, "select-exact-path")
        current /= matches[0] if matches else segment
        try:
            if _alias(current):
                raise FileIssue("linked_path", name, "use-original-in-project")
            # A native lookup can also accept an 8.3 alias or other spelling
            # absent from the enumerated directory. Never use that alias.
            if not matches:
                raise FileIssue("path_alias_conflict", name, "select-exact-path")
        except FileNotFoundError:
            continue
    if not current.resolve(strict=False).is_relative_to(root):
        raise FileIssue("path_outside_root", name)
    return current


def read_bytes(root: Path, path: str, limit: int, *, internal: bool = False) -> bytes:
    target = safe_path(root, path, internal=internal)
    # Read regular files only. Links and managed state are validated before opening them.
    flags = (
        os.O_RDONLY
        | getattr(os, "O_BINARY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
    )
    fd = os.open(target, flags)
    with os.fdopen(fd, "rb") as stream:
        opened = os.fstat(stream.fileno())
        current = safe_path(root, path, internal=internal).stat()
        if not stat.S_ISREG(opened.st_mode) or not os.path.samestat(opened, current):
            raise FileIssue("not_regular_file", path, "select-original-file")
        if opened.st_nlink > 1:
            raise FileIssue("hardlinked_file", path, "use-standalone-original")
        if opened.st_size > limit:
            raise FileIssue("file_too_large", path, "open-in-local-reader")
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise FileIssue("file_too_large", path, "open-in-local-reader")
        after = os.fstat(stream.fileno())
        if (opened.st_size, opened.st_mtime_ns, opened.st_ctime_ns) != (
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            raise FileIssue("source_changed_during_read", path, "retry")
        return raw


def normalized_text(raw: bytes) -> str | None:
    try:
        value = raw.decode("utf-8-sig").replace("\r\n", "\n")
    except UnicodeError:
        return None
    return value if "\x00" not in value else None


def detect_document(
    root: Path, ref: dict, *, body: bool = False, max_bytes: int = MAX_HASH, text_hint: bool = False
) -> dict:
    path = relative(ref.get("path"))
    suffix = Path(path).suffix.lower()
    media_type = MEDIA.get(suffix)
    result = {"path": path, "format": "file", "status": "readable"}
    if isinstance(ref.get("locator"), str) and ref["locator"]:
        result["locator"] = ref["locator"]
    if media_type:
        result.update(format="pdf" if suffix == ".pdf" else "image", mediaType=media_type)
    try:
        raw = read_bytes(root, path, max_bytes)
    except FileNotFoundError:
        return {**result, "status": "missing"}
    except OSError:
        return {**result, "status": "unreadable"}
    except FileIssue as exc:
        return {
            **result,
            "status": "unsupported" if exc.issue["code"] == "file_too_large" else "unreadable",
            "issue": exc.issue,
        }
    result["byteSha256"] = digest(raw)
    result["sizeBytes"] = len(raw)
    try_text = text_hint or suffix in TEXT or not suffix or "textSha256" in ref
    text = normalized_text(raw) if try_text else None
    if text is not None:
        result.update(format="text", textSha256=digest(text.encode()))
        result.pop("mediaType", None)
    expected = next((kind for kind in ("textSha256", "byteSha256") if kind in ref), None)
    if expected and ref[expected] != result.get(expected):
        result["status"] = "changed"
    elif text is None and media_type is None:
        result["status"] = "unsupported"
    if body and text is not None:
        result["text"] = (
            text
            if len(raw) <= MAX_TEXT
            else raw[:MAX_TEXT].decode("utf-8-sig", errors="ignore").replace("\r\n", "\n")
        )
        if len(raw) > MAX_TEXT:
            result["truncated"] = True
    if body and media_type and text is None:
        if len(raw) <= MAX_MEDIA:
            result["dataBase64"] = base64.b64encode(raw).decode("ascii")
        else:
            result["truncated"] = True
    return result


def _git_paths(root: Path, issues: list[dict], *, top_level_only: bool) -> list[str]:
    process = None
    try:
        command = [
            "git",
            "--no-optional-locks",
            "-C",
            str(root),
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
        ]
        if top_level_only:
            command.extend(
                [
                    "--",
                    ":(top,glob,icase)readme*",
                    ":(top,glob,icase)design*",
                    ":(top,glob,icase)license*",
                ]
            )
        process = subprocess.Popen(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env={
                key: value
                for key, value in os.environ.items()
                if key.upper()
                not in {
                    "GIT_DIR",
                    "GIT_WORK_TREE",
                    "GIT_COMMON_DIR",
                    "GIT_INDEX_FILE",
                    "GIT_PREFIX",
                }
            },
        )
        limit = 2 * 1024 * 1024
        raw = process.stdout.read(limit + 1)
        if len(raw) > limit:
            process.kill()
            issues.append({"code": "inventory_limit", "action": "select-specific-sources"})
            raw = raw[: raw.rfind(b"\x00", 0, limit)]
        elif process.wait(timeout=5) != 0:
            raise OSError("git inventory was unavailable")
        return sorted({item.decode("utf-8") for item in raw.split(b"\x00") if item})
    except (OSError, UnicodeError, subprocess.TimeoutExpired):
        issues.append({"code": "git_inventory_unavailable", "action": "select-specific-sources"})
        return []
    finally:
        if process is not None:
            if process.poll() is None:
                process.kill()
            process.wait()
            process.stdout.close()


def discover(
    root: Path, manifest_path: str, *, top_level_only: bool = False
) -> tuple[list[dict], list[dict]]:
    documents, issues = [], []
    remaining = MAX_INVENTORY_BYTES

    def add(path: str):
        nonlocal remaining
        name = Path(path).name
        if normalized_name(path) == normalized_name(manifest_path) or any(
            private_segment(part) for part in path.split("/")
        ):
            return True
        if Path(name).suffix.lower() not in DISCOVER and name.casefold() not in {
            "readme",
            "makefile",
            "dockerfile",
        }:
            return True
        if len(documents) >= MAX_SCAN or remaining <= 0:
            issues.append({"code": "inventory_limit", "action": "select-specific-sources"})
            return False
        try:
            document = detect_document(root, {"path": path}, max_bytes=min(remaining, MAX_HASH))
            remaining -= document.get("sizeBytes", 0)
            documents.append(document)
        except FileIssue as exc:
            issues.append(exc.issue)
        return True

    def onerror(exc):
        path = Path(exc.filename) if exc.filename else root
        safe = path.relative_to(root).as_posix() if path.is_relative_to(root) else "."
        issues.append({"code": "directory_unreadable", "path": safe, "action": "review"})

    if (root / ".git").exists():
        for path in _git_paths(root, issues, top_level_only=top_level_only):
            if not add(path):
                break
        return documents, issues
    if top_level_only:
        for child in sorted(root.iterdir()):
            if child.name.casefold().startswith(("readme", "design", "license")):
                add(child.name)
        return documents, issues
    for current, directories, files in os.walk(root, onerror=onerror, followlinks=False):
        directory = Path(current)
        directories[:] = sorted(name for name in directories if not private_segment(name))
        for name in directories[:]:
            path = (directory / name).relative_to(root).as_posix()
            try:
                safe_path(root, path)
            except (FileIssue, OSError) as exc:
                directories.remove(name)
                issues.append(
                    exc.issue
                    if isinstance(exc, FileIssue)
                    else {"code": "directory_unreadable", "path": path, "action": "review"}
                )
        for name in sorted(files):
            path = (directory / name).relative_to(root).as_posix()
            if not add(path):
                return documents, issues
    return documents, issues


def atomic_write(
    root: Path, path: str, raw: bytes, *, expected: str | None = None, internal: bool = False
) -> None:
    target = safe_path(root, path, internal=internal)
    target.parent.mkdir(parents=True, exist_ok=True)
    target = safe_path(root, path, internal=internal)
    descriptor, temporary = tempfile.mkstemp(
        prefix=".project-import-", suffix=".tmp", dir=target.parent
    )
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        target = safe_path(root, path, internal=internal)
        if expected is not None:
            if digest(read_bytes(root, path, MAX_HASH, internal=internal)) != expected:
                raise FileIssue("write_target_changed", path, "reinspect")
            os.replace(temporary, target)
        elif os.name == "nt":
            os.rename(temporary, target)
        else:
            os.link(temporary, target)
        if os.name != "nt":
            parent = os.open(target.parent, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


@contextmanager
def project_lock(root: Path, namespace: str):
    name = f"{namespace}/write.lock"
    path = safe_path(root, name, internal=True)
    path.parent.mkdir(parents=True, exist_ok=True)
    path = safe_path(root, name, internal=True)
    flags = os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    with os.fdopen(os.open(path, flags, 0o600), "r+b") as stream:
        if os.name == "nt":
            import msvcrt

            try:
                msvcrt.locking(stream.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError as exc:
                raise FileIssue("concurrent_save", action="retry") from exc
        else:
            import fcntl

            try:
                fcntl.flock(stream.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError as exc:
                raise FileIssue("concurrent_save", action="retry") from exc
        yield
