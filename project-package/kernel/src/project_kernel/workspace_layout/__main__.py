from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .layout import WorkspaceLayout
from .templates import LayoutError, LayoutTemplate


def _template(path: str | None):
    if not path:
        return None
    return LayoutTemplate.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))


def _role_health(root: Path, manifest: dict) -> list[dict]:
    """Per-role existence check so inspect doubles as a health check.

    A role whose directory is missing from disk is reported as
    ``exists=false`` instead of being silently listed as if everything were
    fine; deleting ``errors/`` therefore becomes visible.
    """
    health = []
    roles = manifest.get("role_paths", {})
    for role in sorted(roles):
        path = root.joinpath(*str(roles[role]).split("/"))
        health.append({"role": role, "path": roles[role], "exists": path.is_dir()})
    return health


def _package_summary(packages: list[dict]) -> dict:
    by_kind: dict[str, int] = {}
    for package in packages:
        kind = package["package_kind"]
        by_kind[kind] = by_kind.get(kind, 0) + 1
    return {"package_count": len(packages), "package_counts_by_kind": by_kind}


def _inspect_summary(layout: WorkspaceLayout, result: dict) -> dict:
    """A bounded summary: counts, template identity, role health, skill roots.

    The full per-package listing stays available via ``--full`` (optionally
    filtered by ``--kind``) so a 68-package management tree no longer prints
    tens of kilobytes by default.
    """
    manifest = result["management"]
    missing = [e for e in _role_health(layout.root, manifest) if not e["exists"]]
    return {
        "root": str(layout.root),
        "template_id": manifest.get("template_id"),
        "template_version": manifest.get("template_version"),
        "active_template_digest": manifest.get("active_template_digest")
        or manifest.get("management_template_digest"),
        "role_health": _role_health(layout.root, manifest),
        "missing_roles": [e["role"] for e in missing],
        "skill_libraries": result.get("skill_libraries", {}),
        **_package_summary(result["packages"]),
    }


def _init_result(layout: WorkspaceLayout) -> dict:
    """Concise init output: identity + roles, no template snapshot repetition."""
    manifest = layout._read_layout_manifest()
    return {
        "root": str(layout.root),
        "template_id": manifest.get("template_id"),
        "template_version": manifest.get("template_version"),
        "template_digest": manifest.get("template_digest"),
        "role_paths": manifest.get("role_paths", {}),
        "skill_library_paths": manifest.get("skill_library_paths", {}),
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m project_kernel.workspace_layout")
    commands = parser.add_subparsers(dest="command", required=True)
    init = commands.add_parser("init")
    init.add_argument("root")
    init.add_argument("--template")
    init.add_argument(
        "--full", action="store_true", help="print the full inspect result (default: summary)"
    )
    inspect_cmd = commands.add_parser("inspect")
    inspect_cmd.add_argument("root")
    inspect_cmd.add_argument(
        "--full", action="store_true", help="print every package record (default: summary)"
    )
    inspect_cmd.add_argument(
        "--kind", choices=("execution", "design", "flow", "attempt"),
        help="only list packages of this kind",
    )
    change = commands.add_parser("set-template")
    change.add_argument("root")
    change.add_argument("template")
    libraries = commands.add_parser("ensure-skill-scopes")
    libraries.add_argument("root")
    libraries.add_argument("--shared")
    libraries.add_argument("--project")
    library = commands.add_parser("skill-library")
    library.add_argument("root")
    library.add_argument("scope", choices=("shared", "project"))
    create = commands.add_parser("create")
    create.add_argument("root")
    create.add_argument("kind", choices=("execution", "design", "flow", "attempt"))
    create.add_argument("--execution", required=True)
    create.add_argument("--design")
    create.add_argument("--flow")
    create.add_argument("--attempt")
    args = parser.parse_args(argv)
    try:
        if args.command == "init":
            layout = WorkspaceLayout.initialize(args.root, _template(args.template))
            result = _init_result(layout)
            if args.full:
                result = layout.inspect()
        elif args.command == "inspect":
            layout = WorkspaceLayout(args.root)
            result = layout.inspect()
            if args.kind is not None:
                result = {**result, "packages": [
                    p for p in result["packages"] if p["package_kind"] == args.kind
                ]}
            if not args.full:
                result = _inspect_summary(layout, result)
        elif args.command == "set-template":
            result = WorkspaceLayout(args.root).set_template(_template(args.template))
        elif args.command == "ensure-skill-scopes":
            if bool(args.shared) != bool(args.project):
                raise LayoutError("--shared and --project must be supplied together")
            scopes = {"shared": args.shared, "project": args.project} if args.shared else None
            result = {
                scope: str(path)
                for scope, path in WorkspaceLayout(args.root).ensure_skill_scopes(scopes).items()
            }
        elif args.command == "skill-library":
            result = {
                "scope": args.scope,
                "path": str(WorkspaceLayout(args.root).skill_library(args.scope)),
            }
        elif args.command == "create":
            layout = WorkspaceLayout(args.root)
            if args.kind == "execution":
                path = layout.create_execution(args.execution)
            elif args.kind == "design":
                if not args.design:
                    raise LayoutError("--design is required")
                path = layout.create_design(args.execution, args.design)
            elif args.kind == "flow":
                if not args.design or not args.flow:
                    raise LayoutError("--design and --flow are required")
                path = layout.create_flow(args.execution, args.design, args.flow)
            else:
                if not args.design or not args.flow or not args.attempt:
                    raise LayoutError("--design, --flow and --attempt are required")
                path = layout.create_attempt(args.execution, args.design, args.flow, args.attempt)
            result = {"path": str(path)}
        else:  # pragma: no cover
            return 2
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        return 0
    except (LayoutError, OSError, json.JSONDecodeError) as exc:
        print(f"workspace-layout: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
