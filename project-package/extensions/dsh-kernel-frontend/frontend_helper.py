"""Local DSH approval helper for explicitly configured test stores."""

from __future__ import annotations

import argparse
import hmac
import json
import re
import secrets
import sys
from dataclasses import dataclass
from pathlib import Path
from time import monotonic

from project_kernel.application.delivery.common import _expired_at
from project_kernel.application.delivery.service import DeliveryService
from project_kernel.contracts import ObjectRef, sha256_digest
from project_kernel.data.queries.service import QueryService
from project_kernel.interfaces.headless import human_cli
from project_kernel.interfaces.rpc.invocation import InteractionProof

PROTOCOL = "dsh-kernel-frontend/v1"
TOOL = "approve"
LEGACY_TOOL = "kernel_delivery_approval"
PROOF = "dsh-approval-audit:test-only"
MAX_LINE = 16_384
MAX_DISPLAY = 128 * 1024
CHALLENGE_TTL = 300
MAX_PENDING = 64
REQUEST = {"operation", "request_id", "host_auth"}
SCOPE = {"approval_id", "session_id", "call_id"}
DECISION = {"challenge_id", "shown_digest", "snapshot_digest", "decision", "dsh_audit"}
AUDIT = {"request_id", "asked_seq", "decided_seq", "tool_name", "call_id", "outcome"}


class Refused(ValueError):
    """A rejection with a public, stable error code."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _text(value):
    return isinstance(value, str) and bool(value.strip()) and len(value) <= 256


def _hex(value):
    return isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) is not None


def _read(stream):
    def unique(pairs):
        data = dict(pairs)
        if len(data) != len(pairs):
            raise ValueError("duplicate fields")
        return data

    line = stream.readline(MAX_LINE + 1)
    if not line:
        return None
    if len(line) > MAX_LINE or not line.endswith(b"\n"):
        raise ValueError("invalid frame length")
    value = json.loads(line.decode("utf-8"), object_pairs_hook=unique)
    if not isinstance(value, dict):
        raise ValueError("invalid frame")
    return value


@dataclass(frozen=True)
class Challenge:
    scope: dict
    binding: dict
    shown_digest: str
    expires: float


class ApprovalHelper:
    def __init__(self, session, *, tool_name):
        self.session = session
        self.tool_name = tool_name
        self.store = session["store"]
        self.delivery = DeliveryService(self.store)
        self.queries = QueryService(self.store)
        self.pending: dict[str, Challenge] = {}

    def _current(self, kind, object_id):
        head = self.store.get_head(kind, object_id, "current")
        if head is None:
            raise Refused("STALE_APPROVAL", f"审批依据缺少当前 {kind} 记录")
        ref = ObjectRef(self.store.project_id, kind, object_id, head["revision_id"])
        row = self.store.get_revision(ref)
        if row is None or row["digest"] != sha256_digest(row["payload"]):
            raise Refused("STALE_APPROVAL", f"审批依据的 {kind} 摘要无法确认")
        return row["payload"], {"ref": ref.to_dict(), "digest": row["digest"]}

    def _exact_current(self, ref):
        payload, binding = self._current(ref["object_type"], ref["object_id"])
        if binding["ref"] != ref:
            raise Refused("STALE_APPROVAL", "当前记录与冻结的审批依据不一致")
        return payload, binding

    def _review(self, approval_id):
        approval, approval_ref = self._current("approval", approval_id)
        if approval.get("status") != "pending" or _expired_at(approval.get("expires_at")):
            raise Refused("APPROVAL_NOT_PENDING", "审批请求已处理或已过期")
        snapshot, snapshot_ref = self._current("delivery_snapshot", approval["snapshot_id"])
        body = snapshot["body"]
        digest = snapshot["digest"]
        if (
            body.get("evidence_mode") != "test"
            or sha256_digest(body) != digest
            or approval.get("snapshot_digest") != digest
            or not self.delivery._snapshot_eligible(snapshot)
        ):
            raise Refused("STALE_APPROVAL", "冻结快照或当前交付依据无法确认")

        reports = [self._exact_current(ref) for ref in body.get("verification_refs", ())]
        if not reports or any(
            not report.get("passed")
            or not report.get("complete")
            or report.get("validity") != "current"
            or report.get("evidence_mode") != "test"
            or report.get("candidate_digest") != body["candidate_digest"]
            for report, _ in reports
        ):
            raise Refused("STALE_APPROVAL", "交付需要完整且当前的 test 验收证据")
        candidates = {}
        for report, _ in reports:
            ref = report["candidate_manifest_ref"]
            if ref["object_id"] in candidates and candidates[ref["object_id"]]["ref"] == ref:
                continue
            candidate, candidate_ref = self._exact_current(ref)
            if candidate.get("candidate_digest") != body["candidate_digest"]:
                raise Refused("STALE_APPROVAL", "当前候选与冻结快照不一致")
            candidates[ref["object_id"]] = candidate_ref
        target, target_ref = self._exact_current(body["delivery"]["target_ref"])
        binding = {
            "project_id": self.store.project_id,
            "store_id": self.store.store_id,
            "approval": approval_ref,
            "snapshot": snapshot_ref,
            "snapshot_digest": digest,
            "candidates": list(candidates.values()),
            "target": target_ref,
            "verification": [ref for _, ref in reports],
        }
        display = (
            "请审阅以下 test 交付请求。允许一次会记录 test 审批，交付需另行执行。\n"
            f"审批请求 {approval_id}，请求者 {approval.get('requested_by')}。\n"
            f"任务 {body['task_ref']['object_id']}，过期时间 {approval.get('expires_at') or '未设置'}。\n"
            f"快照摘要 {digest}\n"
            + json.dumps(
                {
                    "交付目标": target,
                    "交付方式": body["delivery"],
                    "候选摘要": body["candidate_digest"],
                    "文件": body.get("artifacts", []),
                    "验收记录": binding["verification"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        if len(display.encode("utf-8")) > MAX_DISPLAY:
            raise Refused("DISPLAY_TOO_LARGE", "完整审阅内容超过宿主展示上限")
        return binding, display

    def handle(self, request):
        operation = request.get("operation")
        if operation not in ("prepare", "decide"):
            raise Refused("OPERATION_UNAVAILABLE", "此 helper 只提供 test 审批")
        expected = REQUEST | SCOPE | (DECISION if operation == "decide" else set())
        if set(request) != expected or not all(_text(request[key]) for key in SCOPE):
            raise Refused("INVALID_REQUEST", "请求字段或会话范围无效")
        scope = {key: request[key] for key in SCOPE}
        now = monotonic()
        self.pending = {key: item for key, item in self.pending.items() if item.expires > now}
        if operation == "prepare":
            if len(self.pending) >= MAX_PENDING:
                raise Refused("TOO_MANY_REVIEWS", "当前待审阅请求已达上限")
            with self.queries._read_tx():
                binding, display = self._review(scope["approval_id"])
            challenge_id = secrets.token_hex(32)
            shown = sha256_digest(
                {"challenge": challenge_id, "scope": scope, "binding": binding, "display": display}
            )
            self.pending[challenge_id] = Challenge(scope, binding, shown, now + CHALLENGE_TTL)
            return {
                "challenge_id": challenge_id,
                "shown_digest": shown,
                "snapshot_digest": binding["snapshot_digest"],
                "display_text": display,
            }

        return self._decide(request, scope)

    def _decide(self, request, scope):
        challenge_id = request["challenge_id"]
        challenge = self.pending.get(challenge_id) if _hex(challenge_id) else None
        if challenge is None or challenge.scope != scope:
            raise Refused("INVALID_CHALLENGE", "审阅挑战已过期、已消费或不属于本次调用")
        if (
            request["shown_digest"] != challenge.shown_digest
            or request["snapshot_digest"] != challenge.binding["snapshot_digest"]
            or request["decision"] != "approved"
        ):
            raise Refused("INVALID_CHALLENGE", "决定与已展示的快照不一致")
        audit = request["dsh_audit"]
        if (
            not isinstance(audit, dict)
            or set(audit) != AUDIT
            or not _text(audit["request_id"])
            or audit["tool_name"] != self.tool_name
            or audit["outcome"] != "allowed-once"
            or audit["call_id"] != scope["call_id"]
            or any(type(audit[key]) is not int for key in ("asked_seq", "decided_seq"))
            or not 0 <= audit["asked_seq"] < audit["decided_seq"] <= 2**53 - 1
        ):
            raise Refused("INVALID_AUDIT", "缺少本次宿主审阅的有效事件配对")

        del self.pending[challenge_id]
        with self.queries._read_tx():
            binding, _ = self._review(scope["approval_id"])
        if binding != challenge.binding:
            raise Refused("STALE_APPROVAL", "审阅后交付依据发生变化")
        audit_digest = sha256_digest(
            {"scope": scope, "audit": audit, "shown": challenge.shown_digest}
        )
        receipt = human_cli._request(
            self.session,
            "approval.decide",
            {
                "approval_id": scope["approval_id"],
                "decision": "approved",
                "snapshot_digest": binding["snapshot_digest"],
                "reason": f"[{PROOF}; real_human_identity_proven=false] shown={challenge.shown_digest}; audit={audit_digest}",
            },
            f"dsh-review-{audit_digest}",
            proof=InteractionProof(
                source=PROOF,
                verified=True,
                detail=f"test host bound snapshot and audit {audit_digest}",
            ),
        )["receipt"]
        if receipt["status"] not in {"committed", "accepted"}:
            raise Refused("APPROVAL_REFUSED", "Kernel 未提交批准，请检查当前审批事实")
        return {
            "receipt": receipt,
            "evidence_mode": "test",
            "real_human_identity_proven": False,
            "release_approved": False,
        }


def serve(config, source, output):
    store_path = config.get("store_path") if isinstance(config, dict) else None
    # Existing generated profiles retain their audit identity, with the same
    # single capability as newly registered approval bridges.
    legacy = (isinstance(config, dict) and config.get("principal") == "dsh-local-test-review-operator"
              and config.get("capabilities") == ["project.read", "approval.decide"])
    if (
        not isinstance(config, dict)
        or config.get("mode") != "test"
        or (not legacy and config.get("capabilities") != ["approval.decide"])
        or not isinstance(config.get("principal"), str)
        or (not legacy and not config["principal"].startswith("dsh-test-review-"))
        or not isinstance(store_path, str)
        or not Path(store_path).is_absolute()
        or not Path(store_path).is_file()
    ):
        raise ValueError("expected an existing isolated test store and a dsh-test-review principal")
    session_config = {**config, "capabilities": ["approval.decide"]}
    tool_names = session_config.pop("tool_names", "short")
    if tool_names not in ("short", "legacy"):
        raise ValueError("tool_names must be short or legacy")

    def write(value):
        output.write(json.dumps(value, ensure_ascii=True, separators=(",", ":")) + "\n")
        output.flush()

    bootstrap = _read(source)
    if (
        bootstrap is None
        or set(bootstrap) != {"operation", "protocol", "host_auth"}
        or bootstrap["operation"] != "bootstrap"
        or bootstrap["protocol"] != PROTOCOL
        or not _hex(bootstrap["host_auth"])
    ):
        raise ValueError("expected authenticated bootstrap")
    auth = bootstrap["host_auth"]
    session = human_cli.open_human_session(session_config)
    try:
        helper = ApprovalHelper(session, tool_name=LEGACY_TOOL if tool_names == "legacy" else TOOL)
        write({"request_id": "bootstrap", "ok": True, "result": {"ready": True}})
        while (request := _read(source)) is not None:
            request_id = request.get("request_id")
            incoming = request.get("host_auth")
            if (
                not _text(request_id)
                or request_id == "bootstrap"
                or not _hex(incoming)
                or not hmac.compare_digest(incoming, auth)
            ):
                raise ValueError("invalid request authentication")
            try:
                result = helper.handle(request)
                write({"request_id": request_id, "ok": True, "result": result})
            except Refused as error:
                write(
                    {
                        "request_id": request_id,
                        "ok": False,
                        "error": {"code": error.code, "message": str(error)},
                    }
                )
            except human_cli.HumanCliError:
                write(
                    {
                        "request_id": request_id,
                        "ok": False,
                        "error": {
                            "code": "APPROVAL_REFUSED",
                            "message": "Kernel 未提交批准，请检查当前审批事实",
                        },
                    }
                )
    finally:
        session["store"].close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host-jsonl", action="store_true", required=True)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    try:
        serve(json.loads(args.config.read_text(encoding="utf-8")), sys.stdin.buffer, sys.stdout)
    except (ValueError, OSError, human_cli.HumanCliError):
        # The host treats an unexpected end as unknown. Avoid logging auth or config.
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
