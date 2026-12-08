"""Publish an approved manifest to an explicitly configured test Git target."""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import subprocess
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import unquote, urlsplit

from ..contracts import EffectStatus, sha256_digest
from ..contracts.dto import EffectReceipt, ProviderCapabilities
from ..contracts.errors import artifact_digest_mismatch, invalid_input
from ..domain.delivery import classify_effect
from ..internal.delivery_provider_ports import DeliveryPreWriteRefusal, ObservedObjectEffectReceipt
from ..mode_policy import ModePolicy
from .archive import ArchiveManifest
from .artifact_store import ArtifactStorage

_OID = re.compile(r"[0-9a-f]{40}")
_ZERO_OID = "0" * 40
_DIGEST = re.compile(r"[0-9a-f]{64}")
_TREE_MODE = {
    b"040000": b"tree",
    b"100644": b"blob",
    b"100755": b"blob",
    b"120000": b"blob",
    b"160000": b"commit",
}
_TRAILER_KEYS = (
    "Xiaobai-Operation-Id",
    "Xiaobai-Manifest-Id",
    "Xiaobai-Manifest-Digest",
    "Xiaobai-Sink-Id",
    "Xiaobai-Target-Ref",
)
_TRAILER_NAMES = frozenset(key.casefold() for key in _TRAILER_KEYS)
_TRAILER_TOKEN = re.compile(r"[A-Za-z0-9][A-Za-z0-9-]*")


def _text_field(value: Any) -> bool:
    return (
        type(value) is str
        and bool(value)
        and all(32 <= ord(char) < 127 or ord(char) >= 160 for char in value)
    )


def _subdir_parts(value: str) -> tuple[bytes, ...]:
    if not _text_field(value) or "\\" in value or re.match(r"^[A-Za-z]:", value):
        raise ValueError("delivery_subdir must be a relative Git tree path")
    parts = value.split("/")
    if any(part.casefold() in ("", ".", "..", ".git") for part in parts):
        raise ValueError("delivery_subdir has an invalid Git tree path component")
    return tuple(part.encode("utf-8") for part in parts)


def _local_path(value: str | Path) -> Path:
    raw = os.fspath(value)
    if not _text_field(raw) or raw.startswith(("//", "\\\\")):
        raise ValueError("Git repository path must use a local filesystem authority")
    path = Path(raw)
    if os.name == "nt" and (
        path.drive.startswith("\\") or ":" in str(path.relative_to(path.anchor))
    ):
        raise ValueError("Git repository path must not address a network path or alternate stream")
    return path


def _resolve_local_path(value: str | Path) -> Path:
    return _local_path(_local_path(value).resolve())


def _local_endpoint(value: str, repo: Path) -> Path:
    if not _text_field(value) or value.startswith(("-", "//", "\\\\")):
        raise ValueError("remote_url must identify a local repository")
    if value.startswith("file:"):
        parsed = urlsplit(value)
        if parsed.netloc.lower() not in ("", "localhost") or parsed.query or parsed.fragment:
            raise ValueError("file remote must have a local authority and a plain path")
        value = unquote(parsed.path, errors="strict")
        if os.name == "nt" and re.match(r"^/[a-zA-Z]:/", value):
            value = value[1:]
        if (
            not _text_field(value)
            or value.startswith(("//", "\\"))
            or not Path(value).is_absolute()
        ):
            raise ValueError("file remote must have an absolute local path")
    elif ":" in value and not (os.name == "nt" and re.match(r"^[a-zA-Z]:[/\\]", value)):
        raise ValueError("remote_url must use a local path or file URI")
    return _resolve_local_path(repo / _local_path(value))


@dataclass(frozen=True)
class GitScmTargetConfig:
    """The Git identity and compare-and-swap precondition approved by the caller."""

    sink_id: str
    repo_path: str | Path
    target_ref: str
    operation_mode: str
    expected_base_oid: str | None = None
    remote_name: str | None = None
    remote_url: str | None = None
    delivery_subdir: str | None = None


@dataclass(frozen=True)
class _TreeEntry:
    mode: bytes
    kind: bytes
    oid: str


def _oid(raw: bytes) -> str:
    value = raw.decode("ascii")
    if not _OID.fullmatch(value) or value == _ZERO_OID:
        raise ValueError("Git returned an invalid object ID")
    return value


def _unique_json_members(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    members = dict(pairs)
    if len(members) != len(pairs):
        raise ValueError("Git delivery manifest contains duplicate JSON keys")
    return members


def _refusal(message: str) -> DeliveryPreWriteRefusal:
    return DeliveryPreWriteRefusal(invalid_input(message))


class GitScmDeliveryProvider:
    """Apply a Git ref CAS and prove only the configured authoritative ref's effect."""

    def __init__(
        self,
        config: GitScmTargetConfig,
        artifact_store: ArtifactStorage,
        *,
        git_bin: str = "git",
        author_name: str = "xiaobai Git delivery",
        author_email: str = "xiaobai-scm@localhost",
        allowed_modes: frozenset[str] = frozenset({"test"}),
    ) -> None:
        if not _text_field(config.sink_id):
            raise ValueError("sink_id must be a nonempty, single-line string")
        if type(config.operation_mode) is not str or config.operation_mode not in (
            "local_commit",
            "push_remote_ref",
        ):
            raise ValueError("unknown Git delivery operation_mode")
        if (
            not _text_field(config.target_ref)
            or not config.target_ref.startswith("refs/")
            or any(char.isspace() for char in config.target_ref)
        ):
            raise ValueError("target_ref must be an exact full Git ref")
        base = config.expected_base_oid
        if base is not None and (
            type(base) is not str or not _OID.fullmatch(base) or base == _ZERO_OID
        ):
            raise ValueError("expected_base_oid must be a full SHA-1 Git object ID or null")
        if config.delivery_subdir is not None:
            _subdir_parts(config.delivery_subdir)
        if any(
            not _text_field(value) or value != value.strip() or re.search(r"[<>]", value)
            for value in (author_name, author_email)
        ):
            raise ValueError("Git author and committer must have a fixed, single-line identity")

        self.config = config
        self.artifact_store = artifact_store
        self.sink_ids = frozenset({config.sink_id})
        self.allowed_modes = frozenset(ModePolicy.parse(mode).value for mode in allowed_modes)
        self._repo = _resolve_local_path(config.repo_path)
        self._remote: Path | None = None
        if config.operation_mode == "push_remote_ref":
            if not _text_field(config.remote_name) or config.remote_name.startswith("-"):
                raise ValueError("push_remote_ref requires a valid remote_name")
            self._remote = _local_endpoint(config.remote_url, self._repo)
            if self._remote in (self._repo, self._repo / ".git"):
                raise ValueError("push_remote_ref requires a separate local bare repository")

        executable = shutil.which(git_bin)
        if executable is None:
            raise ValueError("configured Git executable was not found")
        self._git_bin = Path(executable).resolve().as_posix()
        self._author_name = author_name
        self._author_email = author_email
        if self._git(None, "check-ref-format", config.target_ref).returncode:
            raise ValueError("target_ref violates Git ref spelling rules")

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            "git-scm-delivery",
            ("delivery.apply", "delivery.reconcile"),
            supported_sandbox_level="none",
            can_query_effect=True,
            idempotent_apply=False,
            durable_result=True,
        )

    def target_matches(self, target: Mapping[str, Any], *, scope_mode: str) -> bool:
        cfg = self.config
        if (
            not isinstance(target, Mapping)
            or not isinstance(scope_mode, str)
            or scope_mode not in self.allowed_modes
        ):
            return False
        expected = {
            "sink_id": cfg.sink_id,
            "scm_kind": "git",
            "operation_mode": cfg.operation_mode,
            "target_ref": cfg.target_ref,
            "expected_base_oid": cfg.expected_base_oid,
        }
        if self._remote is not None:
            expected.update(remote_name=cfg.remote_name, remote_url=cfg.remote_url)
        if "delivery_subdir" in target:
            expected["delivery_subdir"] = cfg.delivery_subdir
        for field, value in expected.items():
            if (
                field not in target
                or type(target[field]) is not type(value)
                or target[field] != value
            ):
                return False
        path = target.get("repo_path")
        if not _text_field(path):
            return False
        try:
            return _resolve_local_path(path) == self._repo
        except (OSError, RuntimeError, ValueError):
            return False

    @staticmethod
    def _git_dir(repo: Path) -> Path:
        checkout = repo / ".git"
        return checkout if checkout.exists() or checkout.is_symlink() else repo

    def _git(
        self, repo: Path | None, *args: str, input: bytes | None = None
    ) -> subprocess.CompletedProcess[bytes]:
        """Run one bounded, noninteractive command and return its raw output."""
        env = {
            key: value for key, value in os.environ.items() if not key.upper().startswith("GIT_")
        }
        env.update(
            GIT_CONFIG_GLOBAL=os.devnull,
            GIT_CONFIG_NOSYSTEM="1",
            GIT_TERMINAL_PROMPT="0",
            GIT_ALLOW_PROTOCOL="file",
            GIT_NO_REPLACE_OBJECTS="1",
            GIT_NO_LAZY_FETCH="1",
            GIT_OPTIONAL_LOCKS="0",
            GIT_AUTHOR_NAME=self._author_name,
            GIT_AUTHOR_EMAIL=self._author_email,
            GIT_COMMITTER_NAME=self._author_name,
            GIT_COMMITTER_EMAIL=self._author_email,
            LC_ALL="C",
        )
        command = [self._git_bin, "-c", "core.fsmonitor=false", "-c", "push.pushOption="]
        if repo is not None:
            command.extend(("-C", str(repo), f"--git-dir={self._git_dir(repo)}"))
        return subprocess.run(
            [*command, *args],
            input=input,
            stdin=subprocess.DEVNULL if input is None else None,
            capture_output=True,
            timeout=30,
            env=env,
            check=False,
        )

    def _run(self, repo: Path, *args: str, input: bytes | None = None) -> bytes:
        result = self._git(repo, *args, input=input)
        result.check_returncode()
        return result.stdout

    def _check_repository(self, repo: Path, *, bare: bool = False) -> None:
        git_dir = self._git_dir(repo)
        if (
            _resolve_local_path(git_dir) != git_dir
            or not git_dir.is_dir()
            or (bare and git_dir != repo)
        ):
            raise _refusal("Git repository layout differs from the configured path")
        raw = (
            self._run(
                repo,
                "rev-parse",
                "--path-format=absolute",
                "--absolute-git-dir",
                "--git-common-dir",
                "--is-bare-repository",
                "--show-object-format",
            )
            .decode("utf-8")
            .splitlines()
        )
        git_path, common_path, is_bare, object_format = raw
        if (
            Path(git_path).resolve() != git_dir
            or Path(common_path).resolve() != git_dir
            or is_bare != ("true" if git_dir == repo else "false")
            or object_format != "sha1"
        ):
            raise _refusal("Git repository identity, bare mode or object format differs")
        for relative in ("objects", "refs", "packed-refs", self.config.target_ref):
            path = git_dir / relative
            if path.resolve() != path:
                raise _refusal("Git object or ref path leaves its configured repository")

    def _ref_tip(self, repo: Path) -> str | None:
        ref = self.config.target_ref
        git_dir = self._git_dir(repo)
        loose_ref = git_dir / ref
        # On Windows an existing differently cased ancestor can alias even a
        # missing ref. Compare the actual spelling, not Path's case-folded equality.
        relative = loose_ref.resolve().relative_to(git_dir)
        if relative.parts != loose_ref.relative_to(git_dir).parts:
            raise _refusal("Git delivery ref aliases a differently named loose ref path")
        symbolic = self._git(repo, "symbolic-ref", "--quiet", ref)
        if symbolic.returncode == 0:
            raise _refusal("Git delivery target ref is symbolic")
        if symbolic.returncode != 1:
            symbolic.check_returncode()
        exists = self._git(repo, "show-ref", "--exists", ref)
        if exists.returncode == 2:
            return None
        exists.check_returncode()
        # show-ref --verify can dereference a loose case alias on Windows.
        # Enumerating the actual name also verifies packed refs without relying
        # on the filesystem layout.
        rows = self._run(
            repo, "for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", "--", ref
        )
        expected_name = ref.encode("utf-8")
        matching = []
        for line in rows.splitlines():
            name, object_id, symbolic_target = line.split(b"\0")
            if name == expected_name:
                if symbolic_target:
                    raise _refusal("Git delivery target ref is symbolic")
                matching.append(object_id)
        if len(matching) != 1:
            raise _refusal("Git ref query did not return the exact approved ref name")
        return _oid(matching[0])

    def _check_remote(self, remote: Path) -> None:
        if _local_endpoint(self.config.remote_url, self._repo) != remote:
            raise _refusal("configured Git remote path changed")
        self._check_repository(remote, bare=True)
        rewrite = self._git(
            self._repo, "config", "--get-regexp", r"^url\..*\.(insteadof|pushinsteadof)$"
        )
        if rewrite.returncode == 0:
            raise _refusal("Git push target cannot use URL rewrite rules")
        if rewrite.returncode != 1:
            rewrite.check_returncode()
        result = self._git(
            self._repo, "remote", "get-url", "--push", "--all", "--", self.config.remote_name
        )
        if result.returncode == 2:
            raise _refusal("configured Git remote was not found")
        result.check_returncode()
        urls = result.stdout.decode("utf-8").splitlines()
        try:
            matches = len(urls) == 1 and _local_endpoint(urls[0], self._repo) == remote
        except (OSError, RuntimeError, ValueError):
            matches = False
        if not matches:
            raise _refusal("named Git remote does not have exactly one approved push destination")

    def _commit(self, repo: Path, oid: str) -> tuple[str, list[str], bytes]:
        if self._run(repo, "cat-file", "-t", oid) != b"commit\n":
            raise ValueError("Git delivery ref must address a commit directly")
        header, message = self._run(repo, "cat-file", "commit", oid).split(b"\n\n", 1)
        lines = header.split(b"\n")
        trees = [_oid(line[5:]) for line in lines if line.startswith(b"tree ")]
        parents = [_oid(line[7:]) for line in lines if line.startswith(b"parent ")]
        if len(trees) != 1:
            raise ValueError("Git commit must contain one tree")
        return trees[0], parents, message

    def _tree_entries(self, repo: Path, oid: str) -> dict[bytes, _TreeEntry]:
        data = self._run(repo, "ls-tree", "-z", "--full-tree", oid)
        entries: dict[bytes, _TreeEntry] = {}
        if data and not data.endswith(b"\0"):
            raise ValueError("Git tree listing lacks its final separator")
        for raw in data.split(b"\0")[:-1]:
            metadata, name = raw.split(b"\t", 1)
            mode, kind, oid_bytes = metadata.split(b" ")
            if not name or b"/" in name or name in entries or _TREE_MODE.get(mode) != kind:
                raise ValueError("Git tree listing has an invalid entry")
            entries[name] = _TreeEntry(mode, kind, _oid(oid_bytes))
        return entries

    def _base_spine(
        self, repo: Path, base: str | None, parts: tuple[bytes, ...]
    ) -> list[dict[bytes, _TreeEntry]]:
        tree = self._commit(repo, base)[0] if base else None
        spine = []
        for index, part in enumerate(parts):
            entries = self._tree_entries(repo, tree) if tree else {}
            spine.append(entries)
            entry = entries.get(part)
            if entry is not None and (index == len(parts) - 1 or entry.mode != b"040000"):
                raise _refusal("Git delivery path or an obstructing ancestor already exists")
            tree = entry.oid if entry else None
        return spine

    def _mktree(self, entries: Mapping[bytes, _TreeEntry]) -> _TreeEntry:
        data = b"".join(
            entry.mode + b" " + entry.kind + b" " + entry.oid.encode("ascii") + b"\t" + name + b"\0"
            for name, entry in entries.items()
        )
        tree = self._run(self._repo, "mktree", "-z", input=data)
        return _TreeEntry(b"040000", b"tree", _oid(tree.rstrip(b"\n")))

    def _blob(self, data: bytes) -> _TreeEntry:
        raw = self._run(self._repo, "hash-object", "-w", "--stdin", input=data)
        return _TreeEntry(b"100644", b"blob", _oid(raw.rstrip(b"\n")))

    def _manifest_parts(self, manifest_id: str) -> tuple[bytes, ...]:
        subdir = self.config.delivery_subdir
        if subdir is None:
            if not _text_field(manifest_id) or "/" in manifest_id:
                raise _refusal("manifest_id must be a single Git tree path component")
            subdir = f"deliveries/{manifest_id}"
        return _subdir_parts(subdir)

    def _trailers(self, operation_id: str, manifest_id: str, digest: str) -> dict[str, str]:
        values = (operation_id, manifest_id, digest, self.config.sink_id, self.config.target_ref)
        if any(not _text_field(value) or value != value.strip() for value in values):
            raise _refusal("Git delivery trailer values must be nonempty, single-line strings")
        return dict(zip(_TRAILER_KEYS, values, strict=True))

    def apply(
        self, manifest: ArchiveManifest, sink_id: str, operation_id: str
    ) -> Mapping[str, Any]:
        cfg = self.config
        if (
            type(sink_id) is not str
            or sink_id != cfg.sink_id
            or sink_id not in manifest.required_sinks
        ):
            raise _refusal("manifest does not authorize the configured Git sink")
        digest = manifest.digest()
        parts = self._manifest_parts(manifest.manifest_id)
        trailers = self._trailers(operation_id, manifest.manifest_id, digest)
        manifest_bytes = (json.dumps(manifest.body(), ensure_ascii=False, indent=2) + "\n").encode()

        if _resolve_local_path(cfg.repo_path) != self._repo:
            raise _refusal("configured local Git repository path changed")
        self._check_repository(self._repo)
        if self._remote is not None:
            self._check_remote(self._remote)
            if self._ref_tip(self._remote) != cfg.expected_base_oid:
                raise _refusal("authoritative remote ref differs from expected_base_oid")
        if self._ref_tip(self._repo) != cfg.expected_base_oid:
            raise _refusal("local ref differs from expected_base_oid")
        spine = self._base_spine(self._repo, cfg.expected_base_oid, parts)
        contents = {}
        for ref in manifest.artifacts:
            if not _DIGEST.fullmatch(ref.sha256):
                raise _refusal("manifest artifact has an invalid SHA-256 path")
            # open_read verifies the store; hash the exact bytes to be written again.
            data = self.artifact_store.open_read(ref)
            if len(data) != int(ref.size_bytes) or hashlib.sha256(data).hexdigest() != ref.sha256:
                raise DeliveryPreWriteRefusal(
                    artifact_digest_mismatch("Git delivery artifact differs")
                )
            contents[ref.sha256.encode("ascii")] = data

        artifact_tree = self._mktree({name: self._blob(data) for name, data in contents.items()})
        tree = self._mktree(
            {b"manifest.json": self._blob(manifest_bytes), b"artifacts": artifact_tree}
        )
        for part, siblings in reversed(tuple(zip(parts, spine, strict=True))):
            tree = self._mktree({**siblings, part: tree})
        message = "xiaobai delivery\n\n" + "".join(
            f"{key}: {value}\n" for key, value in trailers.items()
        )
        parents = ("-p", cfg.expected_base_oid) if cfg.expected_base_oid is not None else ()
        commit = self._run(
            self._repo, "commit-tree", "--no-gpg-sign", tree.oid, *parents, input=message.encode()
        )
        commit_oid = _oid(commit.rstrip(b"\n"))
        old_oid = cfg.expected_base_oid or _ZERO_OID
        self._run(self._repo, "update-ref", "--no-deref", cfg.target_ref, commit_oid, old_oid)

        if self._remote is not None:
            self._run(
                self._repo,
                "push",
                "--atomic",
                "--no-follow-tags",
                "--no-signed",
                "--recurse-submodules=no",
                f"--force-with-lease={cfg.target_ref}:{cfg.expected_base_oid or ''}",
                "--",
                self._remote.as_posix(),
                f"{commit_oid}:{cfg.target_ref}",
            )
        return {
            "state": "succeeded",
            "commit_oid": commit_oid,
            "manifest_id": manifest.manifest_id,
            "digest": digest,
            "sink_id": sink_id,
            "target_ref": cfg.target_ref,
        }

    @staticmethod
    def _read_trailers(message: bytes) -> dict[str, str]:
        # Only accept the reserved names as unique, exact terminal trailers.
        body = message.decode("utf-8").rstrip("\n")
        prefix, separator, block = body.rpartition("\n\n")
        lines = [line.partition(":") for line in block.split("\n")]
        if any(
            line.partition(":")[0].strip().casefold() in _TRAILER_NAMES
            for line in prefix.split("\n")
        ):
            raise ValueError("Git commit has a delivery trailer outside its terminal block")
        if not any(key.strip().casefold() in _TRAILER_NAMES for key, _, _ in lines):
            return {}
        if not separator:
            raise ValueError("Git commit delivery trailers have no separate terminal block")

        found: dict[str, str] = {}
        for key, sep, value in lines:
            if not sep or not _TRAILER_TOKEN.fullmatch(key):
                raise ValueError("Git delivery terminal block contains an invalid trailer")
            if key.casefold() in _TRAILER_NAMES:
                if (
                    key in found
                    or key not in _TRAILER_KEYS
                    or not value.startswith(" ")
                    or not _text_field(value[1:])
                    or value[1:] != value[1:].strip()
                ):
                    raise ValueError("Git commit has ambiguous delivery trailers")
                found[key] = value[1:]
        return found

    def _verify_tree(self, repo: Path, tree: str, manifest: ArchiveManifest, digest: str) -> bool:
        parts = self._manifest_parts(manifest.manifest_id)
        spine = self._base_spine(repo, self.config.expected_base_oid, parts)
        for part, siblings in zip(parts, spine, strict=True):
            entries = self._tree_entries(repo, tree)
            subdir = entries.pop(part, None)
            # The delivery tree must preserve every sibling in the approved base.
            expected_siblings = {name: entry for name, entry in siblings.items() if name != part}
            if subdir is None or subdir.mode != b"040000" or entries != expected_siblings:
                return False
            tree = subdir.oid
        entries = self._tree_entries(repo, tree)
        if set(entries) != {b"manifest.json", b"artifacts"}:
            return False
        manifest_entry, artifacts_entry = entries[b"manifest.json"], entries[b"artifacts"]
        if manifest_entry.mode != b"100644" or artifacts_entry.mode != b"040000":
            return False
        data = self._run(repo, "cat-file", "blob", manifest_entry.oid)
        body = json.loads(data.decode("utf-8"), object_pairs_hook=_unique_json_members)
        if not isinstance(body, dict) or sha256_digest(body) != digest:
            return False
        artifacts = self._tree_entries(repo, artifacts_entry.oid)
        if artifacts.keys() != {ref.sha256.encode("ascii") for ref in manifest.artifacts}:
            return False
        for ref in manifest.artifacts:
            entry = artifacts[ref.sha256.encode("ascii")]
            if entry.mode != b"100644":
                return False
            data = self._run(repo, "cat-file", "blob", entry.oid)
            if len(data) != int(ref.size_bytes) or hashlib.sha256(data).hexdigest() != ref.sha256:
                return False
        return True

    def observe(
        self,
        operation_id: str,
        manifest_id: str,
        expected_digest: str | None,
        *,
        provider_state: str | None = None,
        manifest: ArchiveManifest | None = None,
    ) -> EffectReceipt:
        unknown = EffectReceipt(operation_id, EffectStatus.UNKNOWN.value)
        refused = provider_state == "pre_write_refusal"
        absent_final = EffectReceipt(
            operation_id, EffectStatus.ABSENT_FINAL.value, execution_terminal=True
        )
        try:
            repo = self._remote or self._repo
            self._check_repository(repo, bare=self._remote is not None)
            tip = self._ref_tip(repo)
            observed_at = datetime.now(UTC).isoformat()
            if tip is None:
                status = classify_effect(
                    target_present=False, digest_matches=None, execution_terminal=refused
                )
                return EffectReceipt(operation_id, status, execution_terminal=refused)
            tree, parents, message = self._commit(repo, tip)
            found = self._read_trailers(message)
            if found.get("Xiaobai-Operation-Id") != operation_id:
                return absent_final if refused else unknown
            if expected_digest is None:
                return unknown
            if found != self._trailers(operation_id, manifest_id, expected_digest):
                return absent_final if refused else unknown
            if (
                manifest is None
                or manifest.manifest_id != manifest_id
                or manifest.digest() != expected_digest
                or parents
                != ([self.config.expected_base_oid] if self.config.expected_base_oid else [])
                or not self._verify_tree(repo, tree, manifest, expected_digest)
            ):
                return unknown
            return ObservedObjectEffectReceipt(
                operation_id,
                EffectStatus.APPLIED.value,
                execution_terminal=True,
                verified_digest=expected_digest,
                object_id=tip,
                observed_at=observed_at,
            )
        except Exception:
            # An invalid or unavailable observation must keep the effect unresolved.
            return unknown
