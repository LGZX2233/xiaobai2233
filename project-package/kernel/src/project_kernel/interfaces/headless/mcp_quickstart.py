"""Lightweight zero-config MCP stdio launcher for xiaobai / project-kernel."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

from ... import __version__
from .mcp_handoff import normalize_handoff_scope

DEFAULT_STORE_REL = Path(".xiaobai") / "handoff.sqlite"
DEFAULT_STORE_ID = "local-handoff"
DEFAULT_PRINCIPAL = "xiaobai-local"
_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
_PRESETS = frozenset({"ordinary-light", "read-only"})


def derive_project_id(workspace: Path) -> str:
    """Derive a deterministic ASCII project identifier from a workspace path."""
    resolved = workspace.resolve()
    raw_name = resolved.name.lower()
    slug = re.sub(r"[^a-z0-9-]+", "-", raw_name).strip("-")[:32] or "project"
    digest = hashlib.sha256(resolved.as_posix().encode("utf-8")).hexdigest()[:8]
    return f"ws-{slug}-{digest}"


def _require_identifier(value: str, label: str) -> str:
    cleaned = value.strip() if isinstance(value, str) else ""
    if not cleaned or not _ID_RE.fullmatch(cleaned):
        raise ValueError(f"{label} must match {_ID_RE.pattern}")
    return cleaned


def build_quickstart_config(
    *,
    workspace: Path | None = None,
    store_path: Path | None = None,
    project_id: str | None = None,
    store_id: str | None = None,
    principal: str | None = None,
    preset: str = "ordinary-light",
    handoff_scope: str | None = None,
    expose_assets: bool = False,
    create_store_dir: bool = True,
) -> dict[str, Any]:
    """Build a ready-to-serve zero-config MCP host dictionary for a workspace."""
    if preset not in _PRESETS:
        raise ValueError(f"preset must be one of {sorted(_PRESETS)}")

    raw_workspace = workspace if workspace is not None else os.environ.get("XIAOBAI_WORKSPACE")
    resolved_workspace = (Path(raw_workspace) if raw_workspace else Path.cwd()).expanduser().resolve()
    if not resolved_workspace.is_dir():
        raise ValueError(f"workspace directory does not exist: {resolved_workspace}")

    raw_store = store_path if store_path is not None else os.environ.get("XIAOBAI_STORE")
    if raw_store is None or raw_store == "":
        resolved_store = (resolved_workspace / DEFAULT_STORE_REL).resolve()
    else:
        candidate = Path(raw_store).expanduser()
        resolved_store = (
            candidate if candidate.is_absolute() else (resolved_workspace / candidate)
        ).resolve()

    if create_store_dir:
        resolved_store.parent.mkdir(parents=True, exist_ok=True)

    resolved_project_id = _require_identifier(
        project_id
        if project_id is not None
        else (os.environ.get("XIAOBAI_PROJECT_ID") or derive_project_id(resolved_workspace)),
        "project_id",
    )
    resolved_store_id = _require_identifier(
        store_id if store_id is not None else DEFAULT_STORE_ID,
        "store_id",
    )
    resolved_principal = _require_identifier(
        principal if principal is not None else DEFAULT_PRINCIPAL,
        "principal",
    )
    raw_scope = handoff_scope if handoff_scope is not None else os.environ.get("XIAOBAI_HANDOFF_SCOPE")
    resolved_scope = normalize_handoff_scope(raw_scope) if raw_scope else None

    config: dict[str, Any] = {
        "store_path": resolved_store.as_posix(),
        "project_id": resolved_project_id,
        "store_id": resolved_store_id,
        "principal": resolved_principal,
        "mode": "test",
    }
    if preset == "ordinary-light":
        config["capabilities"] = ["project.read", "knowledge.write"]
        config["allow_commands"] = True
        config["role"] = "ordinary"
        config["workspace_root"] = resolved_workspace.as_posix()
        if resolved_scope is not None:
            config["handoff_scope"] = resolved_scope
    else:
        config["capabilities"] = ["project.read"]
        config["allow_commands"] = False
        config["tool_profile"] = "compact"

    if expose_assets:
        config["asset_root"] = resolved_workspace.as_posix()

    return config


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="xiaobai-mcp",
        description="Zero-config xiaobai MCP stdio server (defaults to ordinary-light handoffs).",
    )
    parser.add_argument("--workspace", type=Path, default=None, help="Workspace directory (default: cwd).")
    parser.add_argument(
        "--store",
        type=Path,
        default=None,
        help="SQLite ledger path (default: <workspace>/.xiaobai/handoff.sqlite).",
    )
    parser.add_argument("--project-id", default=None, help="Explicit project identifier.")
    parser.add_argument("--store-id", default=None, help="Explicit store identifier.")
    parser.add_argument("--principal", default=None, help="Local principal identifier.")
    parser.add_argument("--scope", default=None, help="Optional handoff scope (e.g. work:auth or module:K-RPC).")
    parser.add_argument(
        "--preset",
        choices=sorted(_PRESETS),
        default="ordinary-light",
        help="Tool surface preset (default: ordinary-light).",
    )
    parser.add_argument(
        "--no-mirror",
        action="store_false",
        dest="handoff_mirror",
        default=True,
        help="Disable writing/reading the readable .xiaobai/HANDOFF.md mirror.",
    )
    parser.add_argument(
        "--expose-assets",
        action="store_true",
        help="Expose read-only workspace markdown/skill assets via MCP resources.",
    )
    parser.add_argument(
        "--print-config",
        action="store_true",
        help="Print resolved launch JSON config without creating directories or starting stdio.",
    )
    parser.add_argument("--version", action="store_true", help="Print version and exit.")
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    if args.version:
        print(f"xiaobai-mcp {__version__}")
        return 0

    try:
        config = build_quickstart_config(
            workspace=args.workspace,
            store_path=args.store,
            project_id=args.project_id,
            store_id=args.store_id,
            principal=args.principal,
            preset=args.preset,
            handoff_scope=args.scope,
            expose_assets=args.expose_assets,
            create_store_dir=not args.print_config,
        )
    except ValueError as exc:
        print(f"xiaobai-mcp: {exc}", file=sys.stderr)
        return 2

    if args.print_config:
        print(json.dumps(config, ensure_ascii=False, indent=2))
        return 0

    try:
        from .mcp import serve
    except ModuleNotFoundError as exc:
        if exc.name == "mcp" or (exc.name and exc.name.startswith("mcp.")):
            print(
                'xiaobai-mcp requires the optional MCP dependency. Install with: pip install "project-kernel[mcp]"',
                file=sys.stderr,
            )
            return 2
        raise

    asyncio.run(
        serve(
            config,
            registered_ordinary=(args.preset == "ordinary-light"),
            handoff_scope=config.get("handoff_scope"),
            handoff_mirror=bool(args.handoff_mirror and args.preset == "ordinary-light"),
        )
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
