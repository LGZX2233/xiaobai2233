"""Project one durably shared Hannes user turn through the workbench source owner."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

from project_kernel.application.project_workbench import (
    CAPABILITY,
    SOURCE,
    WORK,
    ProjectWorkbenchService,
)
from project_kernel.application.work_correction import resolved_work_source_requirement
from project_kernel.contracts import sha256_digest
from project_kernel.contracts.dto import ObjectRef, ResolvedScope
from project_kernel.contracts.errors import KernelError
from project_kernel.data.queries.service import QueryService
from project_kernel.data.store.store import Store

_INPUT = re.compile(r"input-[0-9a-f]{32}")
_DIGEST = re.compile(r"[0-9a-f]{64}")


def _digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _journal_input(config, request, work):
    path = Path(config["lifecycle_journal_path"])
    if not path.is_absolute() or not path.is_file():
        raise ValueError("absolute lifecycle journal required")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as journal:
        project_key = config["lifecycle_project_key"]
        identity = journal.execute("SELECT project_id,store_id FROM lifecycle_projects WHERE project_key=?",
                                   (project_key,)).fetchone()
        if identity != (work.project_id, config["store_id"]):
            raise ValueError("lifecycle project identity mismatch")
        row = journal.execute("SELECT digest,payload FROM lifecycle_journal WHERE project_key=? AND kind='input'"
                              " AND event_id=? AND record_id=? ORDER BY seq DESC LIMIT 1",
                              (project_key, request["inputId"], request["inputId"])).fetchone()
    if row is None or row[0] != request["journalDigest"] or _digest(row[1]) != row[0]:
        raise ValueError("exact lifecycle journal input required")
    event = json.loads(row[1])
    session = event["data"]["sessionKey"]
    seq = event["data"]["seq"]
    if (not re.fullmatch(r"[1-9][0-9]{0,15}", seq) or int(seq) > 2**53 - 1
            or event["data"].get("workId") != work.object_id or event["data"].get("sharedWithWork") is not True
            or event["data"].get("requiresRevision") is not True
            or event["source"]["ref"] != f"host-session:{session}:{seq}"
            or request["inputId"] != "input-" + _digest(f"{session}:{seq}")[:32]):
        raise ValueError("the original session has not shared this exact work input")
    return session, int(seq), _digest(event["data"]["text"])


def _project_source(config, request):
    if (not isinstance(request, dict) or set(request) != {"workRef", "inputId", "journalDigest"}
            or not _INPUT.fullmatch(request["inputId"]) or not _DIGEST.fullmatch(request["journalDigest"])):
        raise ValueError("exact shared input selection required")
    pin = request["workRef"]
    work = ObjectRef.from_dict(pin)
    if (work.project_id != config["project_id"] or work.object_type != WORK or not _DIGEST.fullmatch(pin["digest"])
            or CAPABILITY not in config["capabilities"]):
        raise ValueError("authorized workbench project and work required")
    session, seq, digest = _journal_input(config, request, work)
    path = Path(config["store_path"])
    if not path.is_absolute() or not path.is_file():
        raise ValueError("absolute project store required")
    scope = ResolvedScope(work.project_id, config["store_id"], config["principal"], frozenset({CAPABILITY}),
                          config["mode"], session_id=session)
    store = Store.open_project(path, work.project_id, config["store_id"], require_identity=True)
    try:
        saved_work = store.get_revision(work)
        head = store.get_head(WORK, work.object_id, "current")
        if (not head or head["revision_id"] != work.revision_id or saved_work is None
                or saved_work["digest"] != pin["digest"] or saved_work["payload"].get("disposition") != "open"):
            return {"code": "STALE_REVISION"}
        source_id = "src-" + sha256_digest([work.object_id, session, seq])
        current = store.get_head(SOURCE, source_id, "current")
        if current:
            ref = ObjectRef(work.project_id, SOURCE, source_id, current["revision_id"])
            body = store.get_revision(ref)["payload"]
            if (body.get("requiresRevision") is True
                    and (body["workId"], body["sessionId"], body["startSeq"], body.get("sharedRequestDigest"))
                    == (work.object_id, session, seq, digest)):
                return {"sourceRef": ref.to_dict()}
        service = ProjectWorkbenchService(store, scope, path.parent, None)
        key = "hannes-input-" + sha256_digest([source_id, work.revision_id, request["journalDigest"]])
        receipt = service.execute("attach-work-source", key, {
            "workRef": pin, "sourceSession": session, "endSeq": seq, "shareRequest": True, "requiresRevision": True,
        }, source={"sessionId": session, "endSeq": seq, "request": {"seq": seq, "digest": digest},
                   "hostState": "user-input-recorded", "artifacts": []})
        if receipt["status"] != "committed":
            return {"code": receipt["error"]["code"]}
        return {"sourceRef": receipt["object_refs"][0]}
    finally:
        store.close()


def _check_source(config, request):
    if (not isinstance(request, dict) or set(request) != {
        "projectId", "storeId", "workId", "requirementIds", "sessionId", "sourceSeq", "sourceDigest",
    } or (request["projectId"], request["storeId"]) != (config["project_id"], config["store_id"])
            or "project.read" not in config["capabilities"] or type(request["sourceSeq"]) is not int
            or not 1 <= request["sourceSeq"] <= 2**53 - 1 or not _DIGEST.fullmatch(request["sourceDigest"])
            or not isinstance(request["requirementIds"], list) or len(request["requirementIds"]) > 20):
        raise ValueError("exact project correction read scope required")
    path = Path(config["store_path"])
    if not path.is_absolute() or not path.is_file():
        raise ValueError("absolute project store required")
    store = Store.open_project(path, config["project_id"], config["store_id"], read_only=True, require_identity=True)
    try:
        with QueryService(store)._read_tx():
            for object_id in request["requirementIds"]:
                head = store.get_head("requirement", object_id, "current")
                if not head:
                    continue
                current = store.get_revision(ObjectRef(store.project_id, "requirement", object_id, head["revision_id"]))
                if current is None:
                    continue
                for item in current["payload"].get("source_refs", ()):
                    ref = ObjectRef.from_dict(item)
                    if ref.object_type != SOURCE or ref.project_id != store.project_id:
                        continue
                    source = store.get_revision(ref)
                    if source is None:
                        continue
                    original = source["payload"]
                    if (original.get("workId"), original.get("sessionId"), original.get("startSeq"),
                        original.get("sharedRequestDigest")) != (request["workId"], request["sessionId"],
                                                                 request["sourceSeq"], request["sourceDigest"]):
                        continue
                    resolved = resolved_work_source_requirement(store, ref, [object_id])
                    if resolved:
                        return {"requirementRef": resolved.to_dict()}
        return {"requirementRef": None}
    finally:
        store.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    try:
        if not args.config.is_absolute():
            raise ValueError("absolute trusted projector configuration required")
        config = json.loads(args.config.read_text(encoding="utf-8-sig"))
        operation = _check_source if args.check else _project_source
        result = operation(config, json.loads(sys.stdin.read(8193)))
    except KernelError as error:
        result = {"code": error.error.code}
    except (KeyError, TypeError, ValueError):
        result = {"code": "INVALID_INPUT"}
    except (OSError, sqlite3.Error):
        result = {"code": "TEMPORARY_UNAVAILABLE"}
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
