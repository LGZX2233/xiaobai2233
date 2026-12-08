"""Explicit, restartable import of host skill observations into semantic records.

Status: experimental; not registered on the machine RPC surface (no v1 catalog
entry). The trusted host supplies the journal path, source identity and session mapping.
The browser/model cannot configure them. Source and Kernel watermarks remain
separate; no background worker, new database or human approval is implied.
"""
from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
from pathlib import Path
from typing import Any

from ..contracts import ObjectRef, sha256_digest
from ..contracts.dto import CommandContext, ResolvedScope
from .security import require_scope
from .semantic_records import SemanticRecordService

DIMENSIONS = ("correctness", "applicability", "reuse_benefit", "maintainability")
_DIGEST = re.compile(r"^[a-f0-9]{64}$")


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _text(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 240 or "\0" in value:
        raise ValueError(f"{field} must be bounded nonempty text")
    return value


def _no_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate journal JSON key")
        result[key] = value
    return result


class LifecycleSkillBridge:
    """Import one allowlisted journal project under a trusted resolved scope.

    source_id is the deployment's stable journal identity, not a merged sequence.
    source_session_key maps exactly one host session to scope.session_id. Passing
    no mapping only imports explicitly project-scoped records. Old observations
    without exact method bytes remain incomplete, never successful by inference.
    """

    def __init__(self, records: SemanticRecordService, *, journal_path: Path | str,
                 source_id: str, project_key: str, trusted_importer_principal: str,
                 source_session_key: str | None = None):
        path = Path(journal_path)
        if not path.is_absolute() or not path.is_file():
            raise ValueError("existing absolute journal path required")
        for part in (path, *path.parents):
            if part.is_symlink() or (hasattr(part, "is_junction") and part.is_junction()):
                raise ValueError("journal links and junctions refused")
        self.path = path.resolve(strict=True)
        self.records = records
        self.source_id = _text(source_id, "source_id")
        self.project_key = _text(project_key, "project_key")
        self.principal = _text(trusted_importer_principal, "trusted importer principal")
        self.session_key = None if source_session_key is None else _text(source_session_key, "session key")

    def _basis(self, scope, *, read_only=False):
        require_scope(self.records.store, scope, "project.read")
        if not read_only:
            require_scope(self.records.store, scope, "design.write")
        if not read_only and scope.principal_id != self.principal:
            raise ValueError("scope is not the configured trusted importer principal")
        if self.session_key is not None and scope.session_id is None:
            raise ValueError("source session mapping requires a trusted Kernel session")
        return {"source_id": self.source_id, "project_key": self.project_key,
                "project_id": scope.project_id, "store_id": scope.store_id,
                "importer_principal": self.principal,
                "source_session_key": self.session_key,
                "conversation_id": scope.session_id if self.session_key else None,
                "journal_path": str(self.path)}

    def _assert_journal_scope(self, db, scope):
        identity = db.execute("SELECT project_id,store_id FROM lifecycle_projects WHERE project_key=?",
                              (self.project_key,)).fetchone()
        if identity is None or tuple(identity) != (scope.project_id, scope.store_id):
            raise ValueError("journal project/store identity mismatch")

    def verify_read_source(self, scope):
        """Confirm the configured source belongs to the readable project and Store."""
        self._basis(scope, read_only=True)
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        try:
            self._assert_journal_scope(db, scope)
        finally:
            db.close()

    @staticmethod
    def _context(scope, record_id, body):
        digest = sha256_digest({"record_id": record_id, "payload": body})
        return CommandContext(scope, "skill-import-" + digest, "skill-import-" + digest, digest)

    def _put_once(self, scope, record_id, body, *, readonly=False):
        previous = self.records.head(scope, record_id)
        if previous is not None:
            if previous.get("principal_id") != self.principal:
                raise ValueError("imported record writer is not trusted")
            # A semantic head must never be substituted for this exact import.
            expected = dict(body)
            expected.setdefault("project_id", scope.project_id)
            from .semantic_records.models import SemanticRecord
            if previous["payload"] != SemanticRecord.from_payload(expected).to_payload():
                raise ValueError("source identity conflict or imported record changed")
            return previous
        if readonly:
            raise ValueError("expected imported record is missing")
        receipt = self.records.put(self._context(scope, record_id, body), record_id, body,
                                   expected_head_version="0")
        if receipt.status != "accepted":
            # A racing importer can have committed the same exact row.
            previous = self.records.head(scope, record_id)
            if previous is not None:
                return self._put_once(scope, record_id, body, readonly=readonly)
            raise ValueError(f"skill import rejected: {receipt.status}")
        return self.records.read(scope, receipt.object_refs[0])

    def _id(self, basis, seq, prefix):
        # Project rows have the same identity through every mapped session.
        return prefix + _hash(_json({"source_id": basis["source_id"],
                                    "project_key": basis["project_key"], "seq": str(seq)}))

    def _decode(self, row):
        raw = row["payload"]
        if not isinstance(raw, str) or len(raw.encode("utf-8")) > 131072:
            raise ValueError("journal payload exceeds bound")
        if _hash(raw) != row["digest"]:
            raise ValueError("journal byte digest mismatch")
        event = json.loads(raw, object_pairs_hook=_no_duplicate_keys,
                           parse_constant=lambda _: (_ for _ in ()).throw(ValueError("nonfinite JSON")))
        if (not isinstance(event, dict) or event.get("kind") != row["kind"]
                or event.get("recordId") != row["record_id"]
                or event.get("eventId") != row["event_id"]):
            raise ValueError("journal row identity mismatch")
        return event

    def _visible(self, event):
        level = event.get("scope", {})
        if not isinstance(level, dict):
            return None
        if level.get("kind") == "project":
            return "project"
        if self.session_key is not None and level.get("kind") == "session" and level.get("sessionKey") == self.session_key:
            return "conversation"
        return None

    def _envelope(self, scope, level, title):
        return {"record_type": "observation", "scope": level, "title": title,
                **({"conversation_id": scope.session_id} if level == "conversation" else {})}

    def _import(self, db, scope, basis, row, event, *, readonly=False, _depth=0, _closure=None):
        if _depth >= 32:
            raise ValueError("skill correction source closure exceeds depth limit 32")
        closure = {"records": {}, "remaining": 100} if _closure is None else _closure
        key = str(row["seq"])
        if key in closure["records"]:
            return closure["records"][key]
        if closure["remaining"] <= 0:
            raise ValueError("skill correction source closure exceeds 100 records")
        closure["remaining"] -= 1
        level = self._visible(event)
        if event["kind"] != "skill" or level is None:
            return None
        data = event.get("data")
        if not isinstance(data, dict):
            raise ValueError("skill data required")
        for field in ("skillId", "version", "requestId", "stage"):
            _text(data.get(field), field)
        scores, evidence = data.get("scores"), data.get("evidence")
        if not isinstance(scores, dict) or set(scores) != set(DIMENSIONS) or not isinstance(evidence, dict) or set(evidence) != set(DIMENSIONS):
            raise ValueError("four skill dimensions and evidence required")
        for dimension in DIMENSIONS:
            score, refs = scores[dimension], evidence[dimension]
            if score is not None and (type(score) is not int or score not in (0, 1, 2)):
                raise ValueError("skill score must be 0/1/2/null")
            if not isinstance(refs, list) or any(not isinstance(x, str) or not x.strip() for x in refs):
                raise ValueError("dimension evidence refs required")
            if score is not None and not refs:
                raise ValueError("non-null score requires evidence")
        method = data.get("method", {})
        exact = isinstance(method, dict) and isinstance(method.get("body"), str) and bool(method["body"].strip())
        if exact and (not _DIGEST.fullmatch(str(data.get("bodyDigest", ""))) or _hash(method["body"]) != data["bodyDigest"]):
            raise ValueError("exact method body digest mismatch")
        if exact and any(key in method and method[key] != data[field] for key, field in
                         (("skillId", "skillId"), ("version", "version"), ("bodyDigest", "bodyDigest"))):
            raise ValueError("method identity contradicts skill observation")
        source = {"source_id": self.source_id, "project_key": self.project_key,
                  "journal_seq": str(row["seq"]), "event_id": event["eventId"],
                  "payload_digest": row["digest"]}
        raw_body = {**self._envelope(scope, level, "Host skill observation source"),
                    "sections": {"schema": "lifecycle_skill_source.v1", "origin": source,
                                 "raw_event_json": row["payload"]}}
        raw_record = self._put_once(scope, self._id(basis, row["seq"], "skill-source-"), raw_body, readonly=readonly)
        raw_ref = {"ref": raw_record["object_ref"], "digest": raw_record["digest"]}
        relations = []
        for relation in event.get("relations", []):
            if relation.get("type") not in {"corrects", "supersedes"} or relation.get("kind") != "skill":
                raise ValueError("skill import supports exact skill correction relations only")
            target = db.execute("SELECT * FROM lifecycle_journal WHERE project_key=? AND seq=?",
                                (self.project_key, relation.get("seq"))).fetchone()
            if (target is None or target["seq"] >= row["seq"] or target["digest"] != relation.get("digest")
                    or target["record_id"] != relation.get("recordId") or target["kind"] != "skill"):
                raise ValueError("skill correction target missing or mismatched")
            # A mutable head alone cannot establish an exact trusted import.
            target_event = self._decode(target)
            target_record = self._import(db, scope, basis, target, target_event,
                                         readonly=True, _depth=_depth + 1, _closure=closure)
            if target_record is None:
                raise ValueError("skill correction target not imported in this scope")
            # A project row cannot disclose a private observation.
            if level == "project" and target_record["payload"]["scope"] != "project":
                raise ValueError("project correction cannot expose a conversation")
            relations.append({"relation": relation["type"], "ref": target_record["object_ref"],
                              "digest": target_record["digest"]})
        body = {**self._envelope(scope, level, f"Skill use {data['skillId']}@{data['version']}"),
                "record_type": "skill", "status": "observed", "source_refs": [raw_ref],
                "relations": relations,
                "sections": {"schema": "skill_observation.v1", "origin": source,
                             "method_exact": exact, "observation": data,
                             "assessment_authority": "machine_observation_not_human_review"},
                "unknowns": ["Method effectiveness and score evidence sufficiency are not adjudicated by import"]
                    + ([] if exact else ["Legacy observation has no exact method bytes"])}
        record = self._put_once(scope, self._id(basis, row["seq"], "skill-use-"), body, readonly=readonly)
        closure["records"][key] = record
        return record

    def sync(self, scope: ResolvedScope, *, limit: int = 100) -> dict[str, Any]:
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ValueError("import limit must be 1..100")
        basis = self._basis(scope)
        checkpoint_id = "skill-checkpoint-" + _hash(_json(basis))
        previous = self.records.head(scope, checkpoint_id)
        checkpoint = previous["payload"]["sections"] if previous else None
        if previous and (previous.get("principal_id") != self.principal
                         or checkpoint.get("schema") != "skill_import_checkpoint.v1"
                         or checkpoint.get("basis") != basis):
            raise ValueError("checkpoint is not from the trusted importer and exact basis")
        after = int(checkpoint["source_seq"]) if checkpoint else 0
        # SQLite URI is quoted by Path.as_uri, never interpolated SQL.
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            self._assert_journal_scope(db, scope)
            head = db.execute("SELECT COALESCE(MAX(seq),0) FROM lifecycle_journal WHERE project_key=?",
                              (self.project_key,)).fetchone()[0]
            if head < after:
                raise ValueError("journal was truncated behind checkpoint")
            if checkpoint and after:
                anchor = db.execute("SELECT * FROM lifecycle_journal WHERE project_key=? AND seq=?",
                                    (self.project_key, after)).fetchone()
                if anchor is None or anchor["digest"] != checkpoint["source_digest"]:
                    raise ValueError("checkpoint journal anchor changed")
                self._decode(anchor)
            rows = db.execute("SELECT * FROM lifecycle_journal WHERE project_key=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?",
                              (self.project_key, after, head, limit)).fetchall()
            imported = []
            for row in rows:
                event = self._decode(row)
                record = self._import(db, scope, basis, row, event)
                if record is not None:
                    imported.append({"journal_seq": str(row["seq"]), "object_ref": record["object_ref"],
                                     "digest": record["digest"], "kernel_seq": str(record["commit_seq"])})
            source_seq = rows[-1]["seq"] if rows else after
            if rows:
                checkpoint_body = {**self._envelope(scope, "conversation" if self.session_key else "project",
                                                   "Skill import checkpoint"),
                                   "sections": {"schema": "skill_import_checkpoint.v1", "basis": basis,
                                                "source_seq": str(source_seq), "source_digest": rows[-1]["digest"]}}
                ctx = self._context(scope, checkpoint_id, checkpoint_body)
                receipt = self.records.put(ctx, checkpoint_id, checkpoint_body,
                                          expected_head_version=previous["head_version"] if previous else "0")
                if receipt.status != "accepted":
                    raise ValueError("checkpoint CAS rejected; replay from saved checkpoint")
            return {"source_id": self.source_id, "source_seq": str(source_seq), "source_head": str(head),
                    "has_more": source_seq < head, "scanned": len(rows), "imported": imported,
                    "checkpoint_id": checkpoint_id}
        finally:
            db.close()

    def evidence(self, scope, ref: ObjectRef) -> dict[str, str]:
        """Produce an exact content bundle suitable for a Workflow Evidence."""
        return self._verified_evidence(scope, self._basis(scope), ref)

    def read_observation(self, scope, ref: ObjectRef, *, as_of_seq=None) -> dict[str, Any]:
        """Re-verify an imported observation for an authorized read-only viewer."""
        return self._verified_evidence(scope, self._basis(scope, read_only=True), ref, as_of_seq=as_of_seq,
                                       compare=True)

    def _verified_comparison(self, db, comparison, source_seq):
        if not isinstance(comparison, dict) or set(comparison) != {"baseline", "with_skill", "metric"}:
            return False
        metric = comparison["metric"]
        if (not isinstance(metric, dict) or set(metric) != {"name", "unit", "baseline", "with_skill", "limitations"}
                or any(not isinstance(metric[key], str) or not metric[key].strip() for key in ("name", "unit"))
                or any(not (type(metric[key]) is float and math.isfinite(metric[key])
                            or type(metric[key]) is int and abs(metric[key]) <= 2**53)
                       for key in ("baseline", "with_skill"))
                or not isinstance(metric["limitations"], list) or not metric["limitations"]
                or any(not isinstance(item, str) or not item.strip() for item in metric["limitations"])):
            return False
        locators = [comparison["baseline"], comparison["with_skill"]]
        if locators[0] == locators[1]:
            return False
        for locator in locators:
            if not isinstance(locator, dict) or set(locator) != {"kind", "recordId", "seq", "digest"}:
                return False
            if (not all(isinstance(locator[field], str) and locator[field] for field in locator)
                    or not re.fullmatch(r"[1-9][0-9]{0,18}", locator["seq"])
                    or not _DIGEST.fullmatch(locator["digest"])):
                return False
            row = db.execute("SELECT * FROM lifecycle_journal WHERE project_key=? AND seq=? AND seq<?",
                             (self.project_key, locator["seq"], source_seq)).fetchone()
            if (row is None or row["digest"] != locator["digest"] or row["kind"] != locator["kind"]
                    or row["record_id"] != locator["recordId"] or self._visible(self._decode(row)) is None):
                return False
        return True

    def _verified_evidence(self, scope, basis, ref, *, as_of_seq=None, compare=False):
        row = self.records.read(scope, ref, as_of_seq=as_of_seq)
        body = row["payload"]
        section = body["sections"]
        if (row.get("principal_id") != self.principal or body["record_type"] != "skill"
                or section.get("schema") != "skill_observation.v1"
                or section["origin"]["source_id"] != self.source_id
                or section["origin"].get("project_key") != self.project_key
                or ref.object_id != self._id(basis, section["origin"]["journal_seq"], "skill-use-")):
            raise ValueError("not a skill observation from this configured source")
        # Re-read the original journal row rather than trusting a schema label.
        db = sqlite3.connect(self.path.as_uri() + "?mode=ro", uri=True)
        db.row_factory = sqlite3.Row
        try:
            db.execute("BEGIN")
            self._assert_journal_scope(db, scope)
            original = db.execute("SELECT * FROM lifecycle_journal WHERE project_key=? AND seq=?",
                                  (self.project_key, section["origin"]["journal_seq"])).fetchone()
            if original is None or original["digest"] != section["origin"]["payload_digest"]:
                raise ValueError("evidence source no longer matches")
            event = self._decode(original)
            if self._visible(event) is None or event.get("kind") != "skill" or event["data"] != section["observation"]:
                raise ValueError("evidence does not match the trusted journal event")
            expected = self._import(db, scope, basis, original, event, readonly=True)
            if expected["object_ref"] != ref.to_dict() or expected["digest"] != row["digest"]:
                raise ValueError("evidence envelope is not the exact imported revision")
            verified_comparison = self._verified_comparison(db, event["data"].get("comparison"), original["seq"]) if compare else None
        finally:
            db.close()
        content = _json({"object_ref": ref.to_dict(), "revision_digest": row["digest"],
                         "payload": body})
        return {"ref": "kernel:" + "/".join(ref.to_dict().values()),
                "digest": _hash(content), "content": content,
                **({"comparison_verified": verified_comparison} if compare else {})}
