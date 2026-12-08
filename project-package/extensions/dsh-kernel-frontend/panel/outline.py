"""Read project material or save an outline for a bound native tool session."""

import argparse
import json
import re
import sqlite3
import sys
from pathlib import Path

from project_kernel.application.module_collaboration import CONVERSATION
from project_kernel.application.project_workbench import (
    CAPABILITY,
    MODULE_CONVERSATION_INTENT,
    NATIVE_BINDING,
    NATIVE_INTENT,
    OUTLINE_CAPABILITY,
    ProjectWorkbenchService,
)
from project_kernel.application.security import require_scope
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.dto import ResolvedScope
from project_kernel.contracts.errors import KernelError
from project_kernel.data.queries.service import QueryService
from project_kernel.data.store.store import Store
from project_kernel.interfaces.headless.project_workbench import read_workbench_record


def read_work_document(service, slot):
    selection = service.native_work_document_pin(slot)
    if selection["status"] != "available":
        return {**selection, "slot": slot}
    ref = selection["ref"]
    record = read_workbench_record(service.store, ref, selection["asOf"])["record"]
    if slot == "project-requirement":
        fields = {"title", "goal", "scope", "criteria", "nonGoals", "plan", "assumptions"}
        record = {key: value for key, value in record.items() if key in fields}
    return {"status": "available", "slot": slot, "workId": selection["workId"], "ref": ref, "record": record}


def read_import_scope(store, scope, workspace_id):
    require_scope(store, scope, "project.read")
    if not scope.session_id or not isinstance(workspace_id, str) or not re.fullmatch(r"workspace-[0-9a-f]{64}", workspace_id):
        raise ValueError("the native session and verified workspace are required")
    conversation = "conversation-" + sha256_digest(["dsh", workspace_id, scope.session_id])
    if (store.get_head(NATIVE_BINDING, scope.session_id, "current") is not None
            or store.get_head(CONVERSATION, conversation, "current") is not None):
        return {"status": "bound"}
    pending = store.conn.execute(
        """SELECT 1 FROM entity_head AS h JOIN revision AS r
           USING (project_id, type, object_id, revision_id)
           WHERE h.project_id = ? AND h.type IN (?, ?) AND h.pointer_name = 'current'
             AND json_extract(r.payload_json, '$.sessionId') = ? LIMIT 1""",
        (scope.project_id, NATIVE_INTENT, MODULE_CONVERSATION_INTENT, scope.session_id),
    ).fetchone()
    return {"status": "bound" if pending else "unbound"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("operation", choices=("read", "save", "work-context", "work-document", "work-requests", "import-scope"))
    parser.add_argument("config", type=Path)
    parser.add_argument("project_id")
    parser.add_argument("store_id")
    parser.add_argument("session_id")
    args = parser.parse_args()
    try:
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        if (config["project_id"], config["store_id"]) != (args.project_id, args.store_id):
            raise ValueError("the active project binding changed")
        path = Path(config["store_path"])
        if not path.is_absolute() or not path.is_file():
            raise OSError("the project store is missing")
        store = Store.open_project(path, args.project_id, args.store_id, read_only=args.operation != "save",
                                   require_identity=True)
        try:
            capabilities = {CAPABILITY, OUTLINE_CAPABILITY}
            if "project.read" in config.get("capabilities", []):
                capabilities.add("project.read")
            scope = ResolvedScope(args.project_id, args.store_id, "dsh-workbench-outline",
                                  frozenset(capabilities), config["mode"], session_id=args.session_id)
            service = ProjectWorkbenchService(store, scope, path.parent, None)
            if args.operation != "save":
                with QueryService(store)._read_tx():
                    if args.operation == "import-scope":
                        payload = json.loads(sys.stdin.read(257))
                        if not isinstance(payload, dict) or set(payload) != {"workspaceId"}:
                            raise ValueError("a verified workspace is required")
                        result = read_import_scope(store, scope, payload["workspaceId"])
                    elif args.operation == "work-document":
                        payload = json.loads(sys.stdin.read(257))
                        if not isinstance(payload, dict) or set(payload) != {"document"}:
                            raise ValueError("a single fixed work document slot is required")
                        result = read_work_document(service, payload["document"])
                    elif args.operation == "work-requests":
                        payload = json.loads(sys.stdin.read(257))
                        if not isinstance(payload, dict) or set(payload) != {"before"} or payload["before"] is None:
                            raise ValueError("a shared request cursor is required")
                        result = service.native_work_context(before=payload["before"])
                    else:
                        result = (service.outline_input() if args.operation == "read"
                                  else service.native_work_context())
            else:
                payload = json.loads(sys.stdin.read(98305))
                key = "outline-" + sha256_digest([args.session_id, payload])
                result = service.execute("save-model-outline", key, payload)
        finally:
            store.close()
    except KernelError as error:
        result = {"code": error.error.code}
    except (KeyError, ValueError, TypeError):
        result = {"code": "INVALID_INPUT"}
    except (OSError, sqlite3.Error):
        result = {"code": "TEMPORARY_UNAVAILABLE"}
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
