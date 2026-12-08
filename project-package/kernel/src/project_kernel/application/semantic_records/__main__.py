"""Offline validation for exported semantic-record bundles."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from .packages import validate_bundle


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m project_kernel.application.semantic_records")
    commands = parser.add_subparsers(dest="command", required=True)
    validate = commands.add_parser("validate-bundle")
    validate.add_argument("path", type=Path)
    args = parser.parse_args(argv)
    try:
        result = validate_bundle(args.path)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True))
        return 0
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as exc:
        print(f"semantic-records: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
