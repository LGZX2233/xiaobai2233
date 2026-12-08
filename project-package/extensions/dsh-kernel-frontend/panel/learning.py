"""Authenticated Workbench projection and review for a registered project."""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from pathlib import Path

from project_kernel.contracts.dto import ResolvedScope
from project_kernel.contracts.errors import KernelError
from project_kernel.data.store.store import Store
from project_kernel.knowledge.project_learning import REVIEW_CAPABILITY, ProjectLearning


def run(config, project_id, store_id, review=None, *, cursor=None):
    capabilities = frozenset(config["capabilities"])
    if (config["project_id"], config["store_id"]) != (project_id, store_id):
        return {"code": "SCOPE_MISMATCH"}
    if "project.read" not in capabilities or (review is not None and "knowledge.write" not in capabilities):
        return {"code": "PERMISSION_DENIED"}
    scope = ResolvedScope(project_id, store_id, "dsh-workbench-review", capabilities | {REVIEW_CAPABILITY}, config["mode"])
    path = Path(config["store_path"])
    if not path.is_absolute() or not path.is_file():
        return {"code": "TEMPORARY_UNAVAILABLE"}
    store = Store.open_project(path, project_id, store_id, read_only=review is None, require_identity=True)
    try:
        learning = ProjectLearning(store, scope)
        if review is not None:
            action = review.get("action")
            payload = {key: value for key, value in review.items() if key != "action"}
            if action == "verify":
                result = learning.link_verification(**payload)
            elif action == "set-policy":
                result = learning.set_policy(**payload)
            else:
                result = learning.review(**review)
            if result["status"] != "accepted":
                return {"code": result["error"]["code"]}
        return learning.page(cursor)
    finally:
        store.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("config", type=Path)
    parser.add_argument("project_id")
    parser.add_argument("store_id")
    parser.add_argument("--review", action="store_true")
    parser.add_argument("--cursor")
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        review = json.loads(sys.stdin.read(8193)) if args.review else None
        if args.review and not isinstance(review, dict):
            raise ValueError("invalid learning review")
        result = run(config, args.project_id, args.store_id, review, cursor=args.cursor)
    except KernelError as exc:
        result = {"code": exc.error.code}
    except (ValueError, KeyError, TypeError):
        result = {"code": "INVALID_INPUT"}
    except (OSError, sqlite3.Error):
        result = {"code": "TEMPORARY_UNAVAILABLE"}
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
