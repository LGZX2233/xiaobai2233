"""Project learning on the revision ledger, driven by the registered DSH host."""

from __future__ import annotations

import hashlib
import json
import re
import unicodedata

from ..application.security import require_scope
from ..contracts.digest import sha256_digest
from ..contracts.dto import CommandContext, ObjectRef
from ..contracts.errors import KernelError, idempotency_conflict, invalid_input, stale_revision
from ..data.queries.service import QueryService
from ..data.store.uow import UnitOfWork

EXPERIENCE = "project_learning"
OBSERVATION = "project_learning_observation"
USE = "project_learning_use"
CHECK = "project_learning_check"
OUTCOME = "project_learning_outcome"
POLICY = "project_learning_policy"
DELIVERY = "project_learning_delivery"
BLOCK = "project_learning_reference_block"
POLICY_ID = "daily-reference"
REVIEW_CAPABILITY = "dsh.learning.review"
CHECK_CAPABILITY = "dsh.learning.independent_check"
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\Z")
DIGEST = re.compile(r"[0-9a-f]{64}\Z")
PLATFORMS = {"win32", "darwin", "linux"}
QUOTED = re.compile(r"“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|`[^`]*`|\"[^\"]*\"")
NEGATED = re.compile(r"\b(?:do not|don['’]t|skip|without reading)\b|不要|请勿|禁止|无需读取")
INTENT_TERMS = (
    ("查找", "核对", "核实", "查询", "查阅", "查看", "查一下", "找出", "确认", "检查", "读取", "复核",
     "check", "confirm", "inspect", "lookup", "look up", "locate", "read", "verify"),
    ("修复", "纠正", "修正", "解决", "恢复", "fix", "repair", "resolve", "restore"),
    ("编辑", "更新", "修改", "调整", "edit", "update", "modify", "adjust"),
    ("运行", "执行", "重跑", "run", "execute", "rerun"),
)
PAGE_LIMIT = 24
RECALL_LIMIT = 256
REFERENCE_LIMIT = 3
SUMMARY_BYTES = 1200
AUTO_TITLE = "同一项目文件的只读参考"
AUTO_SUMMARY = "项目宿主曾用只读文件工具打开当前明确请求的同一文件。以当前工作区和用户授权为准，核对路径及文件身份再继续。"
TRANSITIONS = {
    "allow": ({"candidate", "disabled"}, "allowed"),
    "disable": ({"candidate", "allowed"}, "disabled"),
    "revoke": ({"candidate", "allowed", "disabled"}, "revoked"),
    "amend": ({"candidate", "allowed", "disabled"}, "candidate"),
}


def _invalid(message):
    return KernelError(invalid_input(message))


def _validated_text(value, maximum, label, *, optional=False):
    if optional and value is None:
        return None
    if not isinstance(value, str) or not value.strip() or len(value.encode("utf-8")) > maximum:
        raise _invalid(f"invalid learning {label}")
    return value.strip()


def _text_list(value, label):
    if not isinstance(value, list) or not 1 <= len(value) <= 4:
        raise _invalid(f"invalid learning {label}")
    return [_validated_text(text, 160, label) for text in value]


def _normalize(value):
    return unicodedata.normalize("NFKC", value).casefold()


def _has_term(text, term):
    if term.isascii():
        return re.search(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])", text) is not None
    return term in text


def _same_intent(actions, text):
    actions = [_normalize(action) for action in actions]
    if any(_has_term(text, action) for action in actions):
        return True
    return any(any(_has_term(text, term) for term in family)
               and any(_has_term(action, term) for action in actions for term in family)
               for family in INTENT_TERMS)


def _method(title, summary, conditions, phrases):
    triggers = _text_list(phrases, "phrases")
    if any(len(_normalize(phrase)) < 3 for phrase in triggers):
        raise _invalid("learning phrases must contain at least three characters")
    return {"title": _validated_text(title, 160, "title"),
            "summary": _validated_text(summary, 480, "summary"),
            "conditions": _text_list(conditions, "conditions"), "phrases": triggers}


def _applicability(value):
    fields = {"required_phrases", "excluded_phrases", "action_tools"}
    if not isinstance(value, dict) or not fields <= set(value) <= fields | {"target_paths"}:
        raise _invalid("invalid learning applicability")
    required = _text_list(value["required_phrases"], "required phrases")
    exclusions = value["excluded_phrases"]
    exclusions = _text_list(exclusions, "excluded phrases") if exclusions != [] else []
    tools = _text_list(value["action_tools"], "action tools")
    if any(len(_normalize(phrase)) < 3 for phrase in required + exclusions):
        raise _invalid("learning applicability phrases must contain at least three characters")
    if any(not ID.fullmatch(tool) for tool in tools):
        raise _invalid("invalid actual tool name")
    targets = value.get("target_paths", [])
    targets = _text_list(targets, "target paths") if targets != [] else []
    for path in targets:
        if any(part in ("", ".", "..") for part in path.split("/")) or "\\" in path or ":" in path:
            raise _invalid("target paths must use workspace-relative paths with forward slashes")
    return {"required_phrases": required, "excluded_phrases": exclusions, "action_tools": tools,
            "target_paths": targets}


def _target_digest(path, platform):
    return hashlib.sha256((path.lower() if platform == "win32" else path).encode("utf-8")).hexdigest()


def _target_digests(value):
    if (not isinstance(value, list) or len(value) > 8
            or any(not isinstance(digest, str) or not DIGEST.fullmatch(digest) for digest in value)):
        raise _invalid("invalid request target evidence")
    return value


def _method_digest(body):
    if body.get("auto_target"):
        return sha256_digest([AUTO_SUMMARY, body["platform"], body["auto_target"]])
    return sha256_digest([body.get(key) for key in ("summary", "conditions", "actions", "platform", "applicability")])


def _observation(value):
    fields = {"session_id", "turn", "call_seq", "result_seq", "tool", "call_id", "status", "digest"}
    if not isinstance(value, dict) or not fields <= set(value) <= fields | {"target_digest"}:
        raise _invalid("a DSH source observation is required")
    if (any(not isinstance(value[key], str) or not ID.fullmatch(value[key])
            for key in ("session_id", "tool", "call_id"))
            or any(type(value[key]) is not int or not 0 <= value[key] < 2**53
                   for key in ("turn", "call_seq", "result_seq"))
            or value["turn"] == 0 or value["call_seq"] >= value["result_seq"]
            or value["status"] not in ("succeeded", "failed")
            or any(not isinstance(value[key], str) or not DIGEST.fullmatch(value[key])
                   for key in value.keys() & {"digest", "target_digest"})):
        raise _invalid("invalid DSH source observation")
    return value


class ProjectLearning:
    def __init__(self, store, scope):
        self.store = store
        self.scope = scope
        self.queries = QueryService(store)

    def _ref(self, row, kind):
        return {"project_id": self.scope.project_id, "object_type": kind,
                **{key: row[key] for key in ("object_id", "revision_id", "digest")}}

    def _row(self, pin, kind, *, current=False):
        fields = {"project_id", "object_type", "object_id", "revision_id", "digest"}
        if not isinstance(pin, dict) or set(pin) != fields:
            raise _invalid("an exact learning reference is required")
        try:
            ref = ObjectRef.from_dict(pin)
        except (ValueError, TypeError) as exc:
            raise _invalid("invalid learning reference") from exc
        if ref.project_id != self.scope.project_id or ref.object_type != kind:
            raise _invalid("learning reference is outside this project or has the wrong type")
        head = self.store.get_head(kind, ref.object_id, "current") if current else None
        row = self.store.get_revision(ref)
        if (row is None or row["digest"] != pin["digest"]
                or (current and (head is None or head["revision_id"] != ref.revision_id))):
            raise KernelError(stale_revision("learning reference has changed or is unavailable"))
        return ref, row, head

    def _append(self, h, kind, object_id, body, previous=None, expected=None):
        ref = h.records.append_revision(kind, object_id, body, "project-learning.v1", parent_ref=previous)
        h.records.publish_head(ref, "current", expected)
        return ref

    def _mutation(self, action, stable_key, body, write):
        require_scope(self.store, self.scope, "knowledge.write")
        command = f"project_learning.{action}"
        key = f"learn-{sha256_digest([action, stable_key])}"
        context = CommandContext(self.scope, key, key, sha256_digest(body))

        def commit(h):
            ref = write(h)
            h.outcome.object_refs = (ref,)
            h.audit(command, object_refs=[ref.to_dict()])

        receipt = UnitOfWork(self.store, context, command).execute(commit).to_dict()
        if receipt["status"] != "committed":
            return {"status": "rejected", "error": receipt["error"]}
        ref = ObjectRef.from_dict(receipt["object_refs"][0])
        row = self.store.get_revision(ref)
        return {"status": "accepted", "ref": {**ref.to_dict(), "digest": row["digest"]}}

    def _policy(self, as_of=None):
        head = self.store.get_head(POLICY, POLICY_ID, "current", as_of_seq=as_of)
        if head is None:
            return {"state": "legacy", "ref": None}
        row = self.store.get_revision(ObjectRef(self.scope.project_id, POLICY, POLICY_ID, head["revision_id"]))
        return {"state": "enabled" if row["payload"]["enabled"] else "disabled", "ref": {
            "project_id": self.scope.project_id, "object_type": POLICY, "object_id": POLICY_ID,
            "revision_id": head["revision_id"], "digest": row["digest"],
        }}

    def initialize_policy(self, *, enabled=True):
        """Called by trusted registration before making the new binding visible."""
        require_scope(self.store, self.scope, REVIEW_CAPABILITY)
        require_scope(self.store, self.scope, "knowledge.write")
        if type(enabled) is not bool:
            raise _invalid("learning policy requires an enabled boolean")
        current = self._policy()
        if current["ref"] is not None:
            if current["state"] != ("enabled" if enabled else "disabled"):
                raise KernelError(idempotency_conflict("new project has a different committed learning policy"))
            return {"status": "accepted", "ref": current["ref"]}
        return self.set_policy(ref=None, enabled=enabled)

    def set_policy(self, *, ref, enabled):
        require_scope(self.store, self.scope, REVIEW_CAPABILITY)
        if type(enabled) is not bool:
            raise _invalid("learning policy requires an enabled boolean")
        body = {"policy_id": "LRN-1", "version": "1.0.0", "enabled": enabled}

        def write(h):
            old = expected = None
            if ref is None:
                if self.store.get_head(POLICY, POLICY_ID, "current") is not None:
                    raise KernelError(stale_revision("learning policy already exists"))
            else:
                old, _, head = self._row(ref, POLICY, current=True)
                if old.object_id != POLICY_ID:
                    raise _invalid("wrong learning policy")
                expected = str(head["head_version"])
            return self._append(h, POLICY, POLICY_ID, body, previous=old, expected=expected)

        return self._mutation("policy", ref, [ref, body], write)

    def draft(self, *, title, summary, conditions, phrases, actions, platform, failure, repair):
        failure, repair = _observation(failure), _observation(repair)
        if (failure["status"] != "failed" or repair["status"] != "succeeded"
                or failure["session_id"] != repair["session_id"] or failure["turn"] != repair["turn"]
                or failure["result_seq"] >= repair["call_seq"] or platform not in PLATFORMS):
            raise _invalid("learning draft requires an observed failure followed by a repair in the same turn")
        candidate = {**_method(title, summary, conditions, phrases), "actions": _text_list(actions, "actions"),
                     "platform": platform, "state": "candidate"}
        identity = [failure["session_id"], failure["turn"], failure["result_seq"], repair["result_seq"]]
        object_id = f"learn-{sha256_digest(identity)}"

        def write(h):
            policy = self._policy()
            if policy["state"] == "disabled":
                raise KernelError(stale_revision("daily project learning is disabled"))
            source = self._append(h, OBSERVATION, object_id, {"observations": [failure, repair]})
            row = self.store.get_revision(source)
            automatic = (policy["state"] == "enabled" and failure["tool"] == repair["tool"] == "read"
                         and repair.get("target_digest") and repair["target_digest"] == failure.get("target_digest"))
            stored = {**candidate, "title": AUTO_TITLE, "summary": AUTO_SUMMARY,
                      "conditions": ["当前请求明确给出同一工作区文件"], "actions": ["read"],
                      "phrases": ["workspace file"], "auto_target": repair["target_digest"]} if automatic else candidate
            return self._append(h, EXPERIENCE, object_id,
                                {**stored, "source_refs": [{**source.to_dict(), "digest": row["digest"]}]})

        return self._mutation("draft", identity, [candidate, failure, repair], write)

    def review(self, *, action, ref, reason=None, **changes):
        require_scope(self.store, self.scope, REVIEW_CAPABILITY)
        if action not in TRANSITIONS:
            raise _invalid("invalid learning review action")
        reason = _validated_text(reason, 320, "review reason", optional=True)
        allowed, state = TRANSITIONS[action]
        applicability = changes.pop("applicability", None) if action == "allow" else None
        actions = changes.pop("actions", None) if action == "amend" else None
        if action == "amend" and set(changes) == {"title", "summary", "conditions", "phrases"}:
            changes = _method(**changes)
            if actions is not None:
                changes["actions"] = _text_list(actions, "actions")
        elif action == "amend" or changes:
            raise _invalid("invalid learning revision changes")
        if action == "amend":
            changes["applicability"] = None
            changes["auto_target"] = None
        if applicability is not None:
            changes["applicability"] = _applicability(applicability)
            changes["auto_target"] = None

        def write(h):
            old, row, head = self._row(ref, EXPERIENCE, current=True)
            body = row["payload"]
            if body["state"] not in allowed:
                raise KernelError(stale_revision("this transition is unavailable for the current learning state"))
            return self._append(h, EXPERIENCE, old.object_id, {**body, **changes, "state": state, "reason": reason},
                                previous=old, expected=str(head["head_version"]))

        return self._mutation(action, ref, [ref, reason, changes], write)

    def record_delivery(self, *, refs, policy_ref, session_id, turn, delivery_seq, digest, as_of_seq,
                        target_digests=None, context_bytes=None):
        if (not isinstance(refs, list) or not 1 <= len(refs) <= REFERENCE_LIMIT
                or len({sha256_digest(ref) for ref in refs}) != len(refs)
                or not isinstance(session_id, str) or not ID.fullmatch(session_id)
                or type(turn) is not int or not 0 < turn < 2**53
                or type(delivery_seq) is not int or not 0 <= delivery_seq < 2**53
                or not isinstance(digest, str) or not DIGEST.fullmatch(digest)
                or not isinstance(as_of_seq, str) or not re.fullmatch(r"[0-9]{1,19}", as_of_seq)
                or context_bytes is not None and (type(context_bytes) is not int or not 1 <= context_bytes <= 4096)):
            raise _invalid("invalid observed learning delivery")
        identity = [session_id, turn, delivery_seq]
        targets = _target_digests(target_digests if target_digests is not None else [])
        payload = {"experience_refs": refs, "policy_ref": policy_ref, "session_id": session_id, "turn": turn,
                   "delivery_seq": delivery_seq, "digest": digest, "as_of_seq": as_of_seq, "target_digests": targets}

        def write(h):
            summary_bytes = 0
            if policy_ref is not None:
                policy_identity, policy, _ = self._row(policy_ref, POLICY)
                if (policy_identity.object_id != POLICY_ID or not policy["payload"]["enabled"]
                        or policy["commit_seq"] > int(as_of_seq)):
                    raise _invalid("delivery did not originate from an enabled learning policy")
            for pin in refs:
                _, row, _ = self._row(pin, EXPERIENCE)
                body = row["payload"]
                automatic = bool(policy_ref is not None and body.get("auto_target")
                                 and body["state"] in ("allowed", "candidate"))
                if automatic and body["auto_target"] not in targets:
                    raise _invalid("automatically referenced experience lacks a matching request target")
                if (row["commit_seq"] > int(as_of_seq) or not automatic and (
                        body["state"] != "allowed" or policy_ref is not None and not body.get("applicability"))):
                    raise _invalid("delivery does not cite an eligible experience revision")
                summary = AUTO_SUMMARY if automatic else body["summary"]
                summary_bytes += len(summary.encode("utf-8"))
            if policy_ref is not None and summary_bytes > SUMMARY_BYTES:
                raise _invalid("delivery exceeds the bounded summary budget")
            budget = {"measurement": "utf8_bytes", "summary": summary_bytes, "context": context_bytes}
            return self._append(h, DELIVERY, f"delivery-{sha256_digest(identity)}", {**payload, "budget": budget})

        return self._mutation("delivery", identity, [payload, context_bytes], write)

    def record_use(self, *, ref, result, delivery_seq, note=None, delivery_ref=None):
        result = _observation(result)
        if type(delivery_seq) is not int or not 0 <= delivery_seq < result["call_seq"]:
            raise _invalid("the observed tool action must follow the delivered experience")
        note = _validated_text(note, 320, "use note", optional=True)
        identity = [ref, result["session_id"], result["turn"], result["result_seq"]]

        def write(h):
            experience, row, _ = self._row(ref, EXPERIENCE)
            body = row["payload"]
            if body["state"] != "allowed" and not (body["state"] == "candidate" and body.get("auto_target")):
                raise KernelError(stale_revision("this revision was never allowed"))
            policy_state = self._policy()["state"]
            action_state = "legacy_observation" if policy_state == "legacy" else "declared"
            if delivery_ref is not None:
                _, delivery, _ = self._row(delivery_ref, DELIVERY)
                source = delivery["payload"]
                if (source["session_id"], source["turn"], source["delivery_seq"]) != (
                    result["session_id"], result["turn"], delivery_seq,
                ) or ref not in source["experience_refs"] or delivery["principal_id"] != self.scope.principal_id:
                    raise _invalid("action is not tied to the claimed project delivery")
                if source["policy_ref"] is not None:
                    applicability = body.get("applicability") or {}
                    targets = [_target_digest(path, body["platform"]) for path in applicability.get("target_paths", ())]
                    tools = applicability.get("action_tools", ())
                    if body.get("auto_target"):
                        targets, tools = [body["auto_target"]], ["read"]
                    if targets:
                        action_state = ("action_observed" if result["tool"] in tools
                                        and result.get("target_digest") in targets
                                        and result.get("target_digest") in source["target_digests"] else "evidence_invalid")
            return self._append_usage(h, experience, {"experience_ref": ref, "delivery_seq": delivery_seq,
                "result": result, "note": note, "delivery_ref": delivery_ref,
                "action_state": action_state, "policy_state": policy_state})

        body = [ref, result, delivery_seq, note]
        if delivery_ref is not None:
            body.append(delivery_ref)
        return self._mutation("use", identity, body, write)

    def _append_usage(self, h, experience, body):
        oid = experience.object_id
        current = self.store.get_head(EXPERIENCE, oid, "current")
        head = self.store.get_head(USE, oid, "current")
        previous = ObjectRef(self.scope.project_id, USE, oid, head["revision_id"]) if head else None
        qualification = "current" if current and current["revision_id"] == experience.revision_id else "historical"
        return self._append(h, USE, oid, {**body, "qualification": qualification}, previous=previous,
                            expected=str(head["head_version"]) if head else None)

    def declare_use(self, *, ref, delivery_ref, note=None):
        note = _validated_text(note, 320, "use note", optional=True)

        def write(h):
            experience, _, _ = self._row(ref, EXPERIENCE)
            _, delivery, _ = self._row(delivery_ref, DELIVERY)
            if ref not in delivery["payload"]["experience_refs"] or delivery["principal_id"] != self.scope.principal_id:
                raise _invalid("the declared use must refer to a delivery by this host")
            return self._append_usage(h, experience, {"experience_ref": ref, "delivery_ref": delivery_ref,
                "delivery_seq": delivery["payload"]["delivery_seq"], "result": None, "note": note,
                "action_state": "declared", "policy_state": self._policy()["state"]})

        return self._mutation("declare", [ref, delivery_ref], [ref, delivery_ref, note], write)

    def record_independent_check(self, *, use_ref, checker, status, evidence_digest, attribution=None):
        """An authenticated local checker records its output against the exact use it checked."""
        require_scope(self.store, self.scope, CHECK_CAPABILITY)
        if (not isinstance(checker, str) or not ID.fullmatch(checker)
                or status not in ("passed", "failed")
                or not isinstance(evidence_digest, str) or not DIGEST.fullmatch(evidence_digest)):
            raise _invalid("independent check requires a named checker, outcome and evidence digest")
        body = {"use_ref": use_ref, "checker": checker, "status": status, "evidence_digest": evidence_digest}
        if attribution is not None:
            if (status != "failed" or not isinstance(attribution, dict)
                    or set(attribution) != {"cause", "severity", "action_digest", "target_digest", "reason"}
                    or attribution["cause"] not in ("method", "environment", "caller", "unknown")
                    or attribution["severity"] not in ("limited", "serious")
                    or any(not isinstance(attribution[key], str) or not DIGEST.fullmatch(attribution[key])
                           for key in ("action_digest", "target_digest"))):
                raise _invalid("invalid independent failure attribution")
            body["attribution"] = {**attribution, "reason": _validated_text(attribution["reason"], 320, "attribution")}
        identity = [use_ref, checker, evidence_digest]

        def write(h):
            _, use, _ = self._row(use_ref, USE)
            if use["principal_id"] == self.scope.principal_id:
                raise _invalid("the observer and independent checker must have different identities")
            if attribution is not None:
                usage = use["payload"]
                result = usage["result"]
                if (usage.get("action_state") != "action_observed"
                        or result["digest"] != attribution["action_digest"]
                        or result.get("target_digest") != attribution["target_digest"]):
                    raise _invalid("attribution requires an observed action and the exact checked target")
            return self._append(h, CHECK, f"check-{sha256_digest(identity)}", body)

        return self._mutation("independent_check", identity, body, write)

    @staticmethod
    def _outcome_id(ref):
        return f"outcome-{sha256_digest(ref)}"

    def link_verification(self, *, ref, verified_result_ref):
        require_scope(self.store, self.scope, REVIEW_CAPABILITY)

        def write(h):
            _, use, _ = self._row(ref, USE)
            _, source, _ = self._row(verified_result_ref, CHECK)
            check = source["payload"]
            if check["use_ref"] != ref:
                raise _invalid("independent check did not verify this exact use")
            usage = use["payload"]
            experience_ref = usage["experience_ref"]
            _, experience, _ = self._row(experience_ref, EXPERIENCE)
            attribution = check.get("attribution")
            counterexample = (usage.get("action_state") == "action_observed" and attribution is not None
                              and attribution["cause"] == "method")
            status = "verified_success" if check["status"] == "passed" else "verified_failure"
            oid = self._outcome_id(ref)
            head = self.store.get_head(OUTCOME, oid, "current")
            previous = ObjectRef(self.scope.project_id, OUTCOME, oid, head["revision_id"]) if head else None
            method = _method_digest(experience["payload"])
            outcome = self._append(h, OUTCOME, oid, {"use_ref": ref, "experience_ref": experience_ref,
                                "verified_result_ref": verified_result_ref, "method_digest": method,
                                "attribution": attribution, "business_status": status,
                                "status": "counterexample" if counterexample else status},
                                previous=previous, expected=str(head["head_version"]) if head else None)
            if counterexample and attribution["severity"] == "serious":
                block_id = self._block_id(experience_ref["object_id"], method)
                if self.store.get_head(BLOCK, block_id, "current") is None:
                    self._append(h, BLOCK, block_id, {"outcome_ref": outcome.to_dict()})
            return outcome

        return self._mutation("verify", [ref, verified_result_ref], [ref, verified_result_ref], write)

    def _outcome(self, use_ref, as_of=None):
        oid = self._outcome_id(use_ref)
        head = self.store.get_head(OUTCOME, oid, "current", as_of_seq=as_of)
        if not head:
            return {"status": "unknown"}
        row = self.store.get_revision(ObjectRef(self.scope.project_id, OUTCOME, oid, head["revision_id"]))
        body = row["payload"]
        try:
            _, source, _ = self._row(body["verified_result_ref"], CHECK)
        except KernelError:
            return {**body, "status": "unknown", "reason": "verification_source_unavailable"}
        return {**body, **{key: source["payload"][key] for key in ("checker", "evidence_digest")}}

    def _observations(self, body):
        result = []
        try:
            for pin in body["source_refs"]:
                _, row, _ = self._row(pin, OBSERVATION)
                result.extend(row["payload"]["observations"])
        except (KernelError, KeyError):
            return []
        return result

    @staticmethod
    def _block_id(object_id, method):
        return f"block-{sha256_digest([object_id, method])}"

    def _reference_reason(self, row, policy, as_of=None):
        body = row["payload"]
        if policy["state"] == "disabled":
            return "policy_disabled"
        automatic = policy["state"] == "enabled" and body.get("auto_target") and body["state"] == "candidate"
        if body["state"] != "allowed" and not automatic:
            return body["state"]
        if not self._observations(body):
            return "source_unavailable"
        if policy["state"] == "enabled":
            if not body.get("applicability") and not body.get("auto_target"):
                return "applicability_unreviewed"
            if self.store.get_head(BLOCK, self._block_id(row["object_id"], _method_digest(body)), "current",
                                   as_of_seq=as_of):
                return "serious_counterexample"
        return None

    def _current(self, limit, platform=None, *, automatic=False):
        filter_sql = ""
        if platform:
            filter_sql = "AND json_extract(r.payload_json, '$.platform')=? AND (json_extract(r.payload_json, '$.state')='allowed' "
            if automatic:
                filter_sql += ("OR (json_extract(r.payload_json, '$.state')='candidate' "
                               "AND json_type(r.payload_json, '$.auto_target')='text')")
            filter_sql += ") "
        rows = self.store.conn.execute(
            "SELECT r.object_id, r.revision_id, r.digest, r.commit_seq, r.payload_json "
            "FROM entity_head h JOIN revision r ON r.project_id=h.project_id AND r.type=h.type "
            "AND r.object_id=h.object_id AND r.revision_id=h.revision_id "
            "WHERE h.project_id=? AND h.type=? AND h.pointer_name='current' "
            + filter_sql + "ORDER BY h.updated_seq DESC, h.object_id LIMIT ?",
            (self.scope.project_id, EXPERIENCE, platform, limit) if platform else (self.scope.project_id, EXPERIENCE, limit),
        ).fetchall()
        return [{"object_id": oid, "revision_id": rid, "digest": digest, "commit_seq": seq,
                 "payload": json.loads(body)} for oid, rid, digest, seq, body in rows]

    def _uses(self, object_id, as_of):
        rows = self.store.conn.execute(
            "SELECT revision_id, digest, payload_json FROM revision "
            "WHERE project_id=? AND type=? AND object_id=? AND commit_seq<=? ORDER BY ordinal DESC LIMIT 6",
            (self.scope.project_id, USE, object_id, as_of),
        ).fetchall()
        result = []
        for rid, digest, body in rows:
            ref = self._ref({"object_id": object_id, "revision_id": rid, "digest": digest}, USE)
            result.append({"ref": ref, **json.loads(body), "outcome": self._outcome(ref, as_of)})
        return result

    def recall(self, *, text, platform, skip_refs=None, target_digests=None):
        require_scope(self.store, self.scope, "project.read")
        if not isinstance(text, str) or len(text) > 8192 or platform not in PLATFORMS:
            raise _invalid("invalid learning recall input")
        if skip_refs is None:
            skip_refs = []
        if not isinstance(skip_refs, list) or len(skip_refs) > REFERENCE_LIMIT:
            raise _invalid("invalid learning exclusions")
        target_digests = _target_digests(target_digests if target_digests is not None else [])
        normalized = _normalize(text)
        intent = _normalize(QUOTED.sub(" ", text))
        with self.queries._read_tx():
            as_of = self.queries._envelope().resolve_as_of(None)
            policy = self._policy()
            enabled = policy["state"] == "enabled"
            matches = []
            rows = self._current(RECALL_LIMIT + 1, platform, automatic=enabled) if policy["state"] != "disabled" else []
            for row in rows[:RECALL_LIMIT]:
                body = row["payload"]
                if self._ref(row, EXPERIENCE) in skip_refs:
                    continue
                automatic = enabled and bool(body.get("auto_target"))
                if automatic:
                    if (body["auto_target"] not in target_digests or NEGATED.search(intent)
                            or not _same_intent(["read"], intent) or self._reference_reason(row, policy)):
                        continue
                    matches.append((1, row, True))
                    continue
                if not _same_intent(body.get("actions", ()), intent):
                    continue
                score = max((len(word) for phrase in body["phrases"]
                             if (word := _normalize(phrase)) in normalized), default=0)
                if not score or self._reference_reason(row, policy):
                    continue
                if enabled:
                    applicable = body["applicability"]
                    if (not all(_has_term(intent, _normalize(term)) for term in applicable["required_phrases"])
                            or any(_has_term(normalized, _normalize(term)) for term in applicable["excluded_phrases"])
                            or applicable["target_paths"] and not any(
                                _target_digest(path, platform) in target_digests for path in applicable["target_paths"])):
                        continue
                matches.append((score, row, False))
            matches.sort(key=lambda item: (-item[0], -item[1]["commit_seq"], item[1]["object_id"]))
            experiences, used = [], 0
            size_omitted = False
            maximum = 2 if policy["state"] == "legacy" else REFERENCE_LIMIT
            for _, row, automatic in matches:
                if len(experiences) == maximum:
                    break
                item = {"ref": self._ref(row, EXPERIENCE), **{key: row["payload"][key]
                        for key in ("title", "summary", "conditions", "source_refs")}}
                if automatic:
                    item.update(title=AUTO_TITLE, summary=AUTO_SUMMARY, conditions=["当前请求明确给出同一工作区文件"],
                                reference_kind="observed_read_recovery")
                elif enabled:
                    item["reference_kind"] = "reviewed_method"
                size = len(item["summary"].encode("utf-8"))
                if policy["state"] == "enabled" and used + size > SUMMARY_BYTES:
                    size_omitted = True
                    continue
                used += size
                experiences.append(item)
            return {"project_id": self.scope.project_id, "store_id": self.scope.store_id,
                    "as_of_seq": str(as_of), "policy": policy, "experiences": experiences,
                    "summary_budget": {"measurement": "utf8_bytes", "limit": SUMMARY_BYTES, "used": used,
                                       "omitted": size_omitted} if policy["state"] == "enabled" else None,
                    "scan_limited": len(rows) > RECALL_LIMIT}

    def _page_entry(self, row, policy, as_of):
        reason = self._reference_reason(row, policy, as_of)
        return {"ref": self._ref(row, EXPERIENCE), **row["payload"],
                "reference_state": "eligible" if reason is None else "unavailable",
                "reference_reason": reason,
                "observations": self._observations(row["payload"]), "uses": self._uses(row["object_id"], as_of)}

    def _deliveries(self, as_of):
        rows = self.store.conn.execute(
            "SELECT object_id, revision_id, digest, payload_json FROM revision "
            "WHERE project_id=? AND type=? AND commit_seq<=? ORDER BY commit_seq DESC, object_id LIMIT 12",
            (self.scope.project_id, DELIVERY, as_of),
        ).fetchall()
        deliveries = []
        for oid, rid, digest, payload in rows:
            body = json.loads(payload)
            deliveries.append({"ref": self._ref({"object_id": oid, "revision_id": rid, "digest": digest}, DELIVERY),
                               **{key: body.get(key) for key in ("experience_refs", "policy_ref", "session_id", "turn",
                                                            "delivery_seq", "budget")}})
        return deliveries

    def page(self, cursor=None):
        from ..data.queries.watermarks import decode_page_token, encode_page_token

        require_scope(self.store, self.scope, "project.read")
        binding = dict(query="workbench.learning", project_id=self.scope.project_id,
                       store_id=self.scope.store_id, filter_hash=sha256_digest(self.scope.principal_id))
        requested, before, after = None, None, ""
        if cursor is not None:
            if not isinstance(cursor, str) or len(cursor) > 2048:
                raise _invalid("invalid learning cursor")
            requested, position = decode_page_token(cursor, **binding)
            seq, separator, after = position.partition(":")
            if not separator or not seq.isascii() or not seq.isdigit() or len(seq) > 19 or int(seq) > requested:
                raise _invalid("invalid learning cursor position")
            before = int(seq)
        with self.queries._read_tx():
            as_of = self.queries._envelope().resolve_as_of(requested)
            rows = self.store.conn.execute("""
                SELECT h.object_id,h.revision_id,r.digest,r.commit_seq,r.payload_json,h.commit_seq
                FROM head_history h JOIN revision r USING(project_id,type,object_id,revision_id)
                WHERE h.project_id=? AND h.type=? AND h.pointer_name='current'
                  AND h.commit_seq=(SELECT MAX(j.commit_seq) FROM head_history j WHERE
                    (j.project_id,j.type,j.object_id,j.pointer_name)=(h.project_id,h.type,h.object_id,h.pointer_name)
                    AND j.commit_seq<=?)
                  AND (? IS NULL OR h.commit_seq<? OR (h.commit_seq=? AND h.object_id>?))
                ORDER BY h.commit_seq DESC,h.object_id LIMIT ?
            """, (self.scope.project_id, EXPERIENCE, as_of, before, before, before, after, PAGE_LIMIT + 1)).fetchall()
            experiences = []
            policy = self._policy(as_of)
            for oid, rev, digest, seq, raw, _ in rows[:PAGE_LIMIT]:
                experiences.append(self._page_entry({"object_id": oid, "revision_id": rev, "digest": digest,
                                                     "commit_seq": seq, "payload": json.loads(raw)}, policy, as_of))
            can_review = self.scope.has("knowledge.write") and self.scope.has(REVIEW_CAPABILITY)
            next_cursor = None
            if len(rows) > PAGE_LIMIT:
                oid, *_, seq = rows[PAGE_LIMIT - 1]
                next_cursor = encode_page_token(**binding, as_of_seq=as_of, last_key=f"{seq}:{oid}")
            return {"project_id": self.scope.project_id, "store_id": self.scope.store_id,
                    "as_of_seq": str(as_of),
                    "can_review": can_review, "policy": {**policy, "can_edit": can_review},
                    "has_more": next_cursor is not None, "nextCursor": next_cursor,
                    "deliveries": self._deliveries(as_of), "experiences": experiences}
