"""Read the ordinary project workbench through a deployment-owned Store binding."""

import argparse
import json
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from ...application.project_workbench import NATIVE_BINDING, SEND_INTENT
from ...contracts.dto import ResolvedScope
from ...contracts.errors import KernelError
from ...data.queries.service import QueryService
from ...data.queries.watermarks import ReadEnvelope
from ...data.store.store import Store
from .project_directory import read_project_directory
from .project_workbench import read_project_workbench, read_workbench_record

DIRECTORIES = {"modules", "works", "relations", "module-context", "work-context", "work-deliverables"}
DIRECTORY_FIELDS = {"kind", "search", "cursor", "limit", "as_of", "module_id", "work_id", "direction"}


def unavailable(code="WORKBENCH_UNAVAILABLE"):
    return {"status": "unavailable", "code": code, "data": None}


def project(store, scope, action, request):
    if not isinstance(request, dict):
        return unavailable("INVALID_INPUT")
    if action == "directory":
        if set(request) - DIRECTORY_FIELDS or request.get("kind") not in DIRECTORIES:
            return unavailable("DIRECTORY_UNAVAILABLE")
        return {"status": "available", "data": read_project_directory(store, scope, **request)}
    with QueryService(store)._read_tx():
        watermark = ReadEnvelope(store.conn, store.project_id, store.store_id).resolve_as_of(request.get("as_of"))
        if action == "record":
            ref = request.get("ref")
            if set(request) - {"ref", "as_of"} or not isinstance(ref, dict):
                return unavailable("INVALID_INPUT")
            if ref.get("object_type") in {NATIVE_BINDING, SEND_INTENT}:
                return unavailable("REFERENCE_NOT_FOUND")
            return {"status": "available", "data": read_workbench_record(store, ref, watermark)}
        if set(request) - {"as_of"}:
            return unavailable("INVALID_INPUT")
        data = read_project_workbench(store, watermark)
        # This Store cannot attest that a saved session ID exists in this host.
        for work in data["works"]:
            work["boundSessions"] = []
        for capability, state in data["capabilities"].items():
            if capability != "read-record" and state["state"] == "available":
                state.update(state="unavailable", reason="当前宿主仅提供项目业务记录读取。")
        return {"status": "available", "data": {"projectId": store.project_id, "storeId": store.store_id,
                "asOf": str(watermark), "projectContinuity": data,
                "coverage": {"scope": "project-continuity", "nativeSessions": "unverified", "formalTasks": "not-read"},
                **{key: [] for key in ("conversations", "tasks", "requirements", "plans", "versions", "backups")}}}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("workspace", "record", "directory"))
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--project-id", required=True)
    parser.add_argument("--store-id", required=True)
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        if (config["project_id"], config["store_id"]) != (args.project_id, args.store_id):
            result = unavailable("SCOPE_MISMATCH")
        elif "project.read" not in config.get("capabilities", []):
            result = unavailable("PERMISSION_DENIED")
        else:
            path = Path(config["store_path"])
            scope = ResolvedScope(args.project_id, args.store_id, config["principal"],
                                  frozenset({"project.read"}), config["mode"])
            if not path.is_absolute() or not path.is_file():
                result = unavailable()
            else:
                with closing(Store.open_project(path, args.project_id, args.store_id,
                                                read_only=True, require_identity=True)) as store:
                    result = project(store, scope, args.action, json.load(sys.stdin))
    except KernelError as error:
        result = unavailable(error.error.code)
    except (KeyError, TypeError, ValueError, OSError, sqlite3.Error):
        result = unavailable()
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
