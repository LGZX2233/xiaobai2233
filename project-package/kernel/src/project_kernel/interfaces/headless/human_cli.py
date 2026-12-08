"""Trusted human approval CLI.

This is the missing productized human entry. It composes the existing trusted
human server (``build_human_server``) with a locally verified console session:

* the human handle is minted only through ``mint_human`` with an explicit
  ``InteractionProof``; the proof source is the interactive console
  confirmation itself — a non-interactive stdin is refused, and the CLI never
  accepts a flag that self-claims humanity;
* ``decide``/``revoke`` print the full approval context (requester, task,
  candidate digest, verification refs, expiry) and require the operator to
  re-type the first 8 characters of the snapshot digest, tying the consent to
  the exact frozen snapshot instead of a rubber-stamped "yes";
* ``expire-due`` explicitly records elapsed approval TTLs in the configured
  store using the approval write capability;
* listing/showing uses the read-only query models over the same store; nothing
  is written by the read path and no provider is started.

The configured ``principal`` is the human operator's identity, and the
configured ``capabilities`` must include ``approval.decide`` for writes. An
optional identity registry gates those writes on the project being active.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sqlite3
import sys
import uuid
from pathlib import Path
from typing import Callable

from ...application.delivery.common import CAP_APPROVAL
from ...application.delivery.service import DeliveryService
from ...application.security import require_project_write
from ...bootstrap import build_human_server
from ...contracts import sha256_digest
from ...contracts.dto import CommandContext, ResolvedScope
from ...contracts.errors import KernelError
from ...data.identity.registry import IdentityRegistry
from ...data.queries.service import QueryService
from ...data.store.store import Store
from ...interfaces.rpc.invocation import InteractionProof, InvocationContextRegistry
from ...mode_policy import ModePolicy

PROOF_SOURCE = "local-console-confirmation"


class HumanCliError(RuntimeError):
    """A refused or failed CLI operation; the message is safe to display."""


def open_human_session(config: dict, *, read_only: bool = False) -> dict:
    """Compose the trusted human surface for one configured store.

    Required keys mirror the machine host config (store_path/project_id/
    store_id/principal/capabilities/mode); ``principal`` here is the human
    operator. No provider is started and no machine handle is minted.
    """
    required = {"store_path", "project_id", "store_id", "principal", "capabilities", "mode"}
    if (
        not isinstance(config, dict)
        or not required <= set(config)
        or not set(config) <= required | {"identity_registry"}
        or not isinstance(config["capabilities"], list)
    ):
        raise HumanCliError(
            "human config requires store_path/project_id/store_id/principal/capabilities/mode"
        )
    mode = ModePolicy.parse(config["mode"])
    for key in ("store_path", "project_id", "store_id", "principal"):
        if not isinstance(config[key], str) or not config[key]:
            raise HumanCliError(f"config {key} must be a non-empty string")
    capabilities = tuple(config["capabilities"])
    path = Path(config["store_path"])
    if not path.is_absolute():
        raise HumanCliError("store_path must be absolute")
    registry_root = None
    registry_config = config.get("identity_registry")
    if registry_config is not None:
        if (
            not isinstance(registry_config, dict)
            or set(registry_config) != {"data_root"}
            or not isinstance(registry_config["data_root"], str)
            or not Path(registry_config["data_root"]).is_absolute()
        ):
            raise HumanCliError('identity_registry supports only {"data_root": <absolute path>}')
        registry_root = Path(registry_config["data_root"])
    store = Store.open_project(
        path, config["project_id"], config["store_id"], read_only=read_only,
        require_identity=registry_root is not None,
    )
    identity_registry = None
    try:
        if registry_root is not None and not read_only:
            identity_registry = IdentityRegistry(registry_root, read_only=True)
        contexts = InvocationContextRegistry()
        server = build_human_server(
            store,
            principal=config["principal"],
            capabilities=capabilities,
            mode=mode,
            contexts=contexts,
            identity_registry=identity_registry,
        )
    except BaseException:
        if identity_registry is not None:
            identity_registry.close()
        store.close()
        raise
    return {
        "store": store, "contexts": contexts, "server": server, "config": config,
        "identity_registry": identity_registry,
    }


def _request(
    session: dict,
    command: str,
    payload: dict,
    idempotency_key: str,
    proof: InteractionProof | None = None,
) -> dict:
    """Send one human command through the trusted human server.

    The proof defaults to the interactive-console confirmation; the offline
    path (``record-offline``) supplies its own explicit proof instead — it
    never claims the console happened.
    """
    contexts: InvocationContextRegistry = session["contexts"]
    config = session["config"]
    handle = contexts.mint_human(
        config["principal"],
        tuple(config["capabilities"]),
        proof=proof
        or InteractionProof(
            source=PROOF_SOURCE,
            verified=True,
            detail="operator confirmed at an interactive local console",
        ),
        project_id=session["store"].project_id,
    )
    request = {
        "jsonrpc": "2.0",
        "id": "human-cli-" + uuid.uuid4().hex[:12],
        "method": "kernel.command",
        "params": {
            "protocol_version": "1.0.0",
            "selector": {"project_id": config["project_id"]},
            "invocation_context_id": handle,
            "command": command,
            "payload": payload,
            "idempotency_key": idempotency_key,
            "expected_heads": [],
        },
    }
    response = json.loads(
        session["server"].handle_line(json.dumps(request).encode("utf-8"))
    )
    contexts.revoke(handle)
    if "error" in response:
        raise HumanCliError(json.dumps(response["error"], ensure_ascii=False))
    return response["result"]


def _queue_entries(store: Store, status: str | None = None) -> list[dict]:
    entries = QueryService(store).approvals_queue(status=status)["data"]["queue"]
    return entries


def _find_entry(store: Store, approval_id: str) -> dict:
    for entry in _queue_entries(store):
        if entry["approval_id"] == approval_id:
            return entry
    raise HumanCliError(f"approval {approval_id!r} is not in the queue at the current watermark")


def show_context(entry: dict) -> str:
    """Render one approval's full decision context for the operator."""
    lines = [
        f"approval_id      : {entry.get('approval_id')}",
        f"status           : {entry.get('status')}",
        f"snapshot_id      : {entry.get('snapshot_id')}",
        f"snapshot_digest  : {entry.get('snapshot_digest')}",
        f"requested_by     : {entry.get('requested_by')}",
        f"expires_at       : {entry.get('expires_at') or '(never)'}",
        f"apply_started    : {entry.get('apply_started')}",
        f"task             : {entry.get('task_title')} ({(entry.get('task_ref') or {}).get('object_id')})",
        f"candidate_digest : {entry.get('candidate_digest')}",
        f"verifications    : {entry.get('verification_count', 0)} report(s)",
        f"delivery         : {json.dumps(entry.get('delivery'), ensure_ascii=False)}",
    ]
    for key in ("decision", "decided_by", "decision_reason", "revoke_reason", "supersede_reason"):
        if entry.get(key) is not None:
            lines.append(f"{key:<16} : {entry[key]}")
    return "\n".join(lines)


def _require_confirmation(entry: dict, action: str, confirm: Callable[[str], str]) -> str:
    """Tie the human proof to the exact snapshot digest; no blanket 'yes'."""
    digest = str(entry.get("snapshot_digest") or "")
    prefix = digest[:8]
    if not prefix:
        raise HumanCliError("approval has no snapshot digest to confirm")
    print(show_context(entry))
    answer = confirm(
        f"To {action} this approval, re-type the first 8 characters of the "
        f"snapshot digest ({prefix}): "
    ).strip()
    if answer.lower() != prefix:
        raise HumanCliError(
            "confirmation does not match the snapshot digest; nothing was sent"
        )
    return prefix


def _check_capability(config: dict, command: str) -> None:
    if CAP_APPROVAL not in set(config["capabilities"]):
        raise HumanCliError(
            f"{command} requires the {CAP_APPROVAL!r} capability in the human config"
        )


def _expire_due(session: dict) -> dict:
    config = session["config"]
    _check_capability(config, "expire-due")
    store = session["store"]
    scope = ResolvedScope(
        project_id=config["project_id"],
        store_id=config["store_id"],
        principal_id=config["principal"],
        capabilities=frozenset(config["capabilities"]),
        mode=ModePolicy.parse(config["mode"]).value,
    )
    key = "cli-expire-due-" + uuid.uuid4().hex
    context = CommandContext(scope, key, key, sha256_digest({"action": "approval.expire_due"}))
    try:
        require_project_write(store, session["identity_registry"])
        expired = DeliveryService(store).settle_expired_queue(context)
    except KernelError as exc:
        raise HumanCliError(json.dumps(exc.error.to_dict(), ensure_ascii=False)) from exc
    return {"expired_approval_ids": expired}


def _utc_now_iso() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _record_offline(session: dict, file: Path) -> dict:
    """Record a decision made away from the console (non-TTY human path, D2).

    The decision file is the trust object: it must echo the FULL 64-hex
    snapshot digest of the frozen snapshot (same consent tie as re-typing the
    prefix at the console), name the human who decided, and carry a reason.
    The file's own sha256 and the named decider are recorded as an explicit
    ``offline-decision-record`` proof and folded into the reason, so the
    ledger shows both the decision and where it was made. The full digest
    echo — not a flag — is what makes the claim honest: whoever produced the
    file saw the exact frozen snapshot context.
    """
    if not file.is_file():
        raise HumanCliError(f"decision file {file} does not exist")
    raw = file.read_bytes()
    file_digest = hashlib.sha256(raw).hexdigest()
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise HumanCliError(f"decision file is not valid JSON: {exc}") from None
    if not isinstance(data, dict):
        raise HumanCliError("decision file must be a JSON object")
    if data.get("kind") == "human-review-package":
        data = data.get("approval") or {}
    missing = sorted(
        {"approval_id", "decision", "snapshot_digest", "reason", "decided_by"} - set(data)
    )
    if missing:
        raise HumanCliError(f"decision file is missing required fields: {', '.join(missing)}")
    if data["decision"] not in ("approved", "rejected"):
        raise HumanCliError("decision must be 'approved' or 'rejected'")
    if not str(data["reason"]).strip():
        raise HumanCliError("reason must be a non-empty string")
    if not str(data["decided_by"]).strip():
        raise HumanCliError("decided_by must name the human who made the decision")
    store: Store = session["store"]
    entry = _find_entry(store, data["approval_id"])
    digest = str(entry.get("snapshot_digest") or "")
    if not digest or str(data["snapshot_digest"]) != digest:
        raise HumanCliError(
            "snapshot_digest in the file does not echo the frozen snapshot digest; "
            "nothing was sent"
        )
    if entry.get("status") != "pending":
        raise HumanCliError(
            f"approval {data['approval_id']!r} is {entry.get('status')!r}, not pending; "
            "nothing was sent"
        )
    _check_capability(session["config"], "decide")
    attribution = (
        f"[offline decision record: decided_by {data['decided_by']}"
        + (f" at {data['decided_at']}" if data.get("decided_at") else "")
        + f"; file sha256 {file_digest[:12]}…]"
    )
    result = _request(
        session,
        "approval.decide",
        {
            "approval_id": data["approval_id"],
            "decision": data["decision"],
            "snapshot_digest": digest,
            "reason": f"{str(data['reason']).strip()} {attribution}",
        },
        idempotency_key=f"cli-offline-{data['approval_id']}-{digest[:8]}-{data['decision']}",
        proof=InteractionProof(
            source="offline-decision-record",
            verified=True,
            detail=(
                f"decision file {file.name} sha256:{file_digest} echoes the full "
                f"snapshot digest; decided_by {data['decided_by']}"
            ),
        ),
    )
    result["offline_record"] = {
        "file": str(file),
        "file_sha256": file_digest,
        "decided_by": data["decided_by"],
        "decided_at": data.get("decided_at"),
    }
    result["approval"] = _find_entry(store, data["approval_id"])
    return result


def run_command(
    session: dict,
    argv: list[str],
    *,
    confirm: Callable[[str], str],
) -> dict:
    """Execute one CLI subcommand; returns the JSON-serialisable result."""
    parser = argparse.ArgumentParser(prog="human_cli")
    sub = parser.add_subparsers(dest="command", required=True)
    list_parser = sub.add_parser("list")
    list_parser.add_argument("--status", default=None)
    show_parser = sub.add_parser("show")
    show_parser.add_argument("approval_id")
    decide = sub.add_parser("decide")
    decide.add_argument("approval_id")
    decide.add_argument("decision", choices=("approved", "rejected"))
    decide.add_argument("--reason", required=True)
    revoke = sub.add_parser("revoke")
    revoke.add_argument("approval_id")
    revoke.add_argument("--reason", required=True)
    sub.add_parser("expire-due", help="record expired pending approvals")
    # Non-TTY paths (D2, 20261027-phase1-evidence-review): export the review
    # package for offline reading; record a decision made away from the console.
    export = sub.add_parser("export")
    export.add_argument("approval_id")
    export.add_argument("--out", default=None, help="write the package JSON here instead of stdout")
    record = sub.add_parser("record-offline")
    record.add_argument("--file", required=True, type=Path)
    args = parser.parse_args(argv)
    store: Store = session["store"]
    if args.command == "list":
        return {"queue": _queue_entries(store, args.status)}
    if args.command == "export":
        entry = _find_entry(store, args.approval_id)
        package = {
            "kind": "human-review-package",
            "exported_at": _utc_now_iso(),
            "approval": entry,
            "context": show_context(entry),
            "instructions": {
                "how_to_decide": (
                    "add decision ('approved'|'rejected'), reason and decided_by to the "
                    "'approval' object, keeping snapshot_digest as the FULL 64-hex digest, "
                    "then run: record-offline --file <package file>"
                ),
                "consent_rule": (
                    "snapshot_digest must echo the exact frozen snapshot digest; a mismatch "
                    "is refused before anything is sent"
                ),
            },
        }
        if args.out:
            out = Path(args.out)
            out.write_text(
                json.dumps(package, ensure_ascii=False, indent=2, sort_keys=True),
                encoding="utf-8",
            )
            return {"written": str(out), "approval_id": entry["approval_id"]}
        return package
    if args.command == "record-offline":
        return _record_offline(session, args.file)
    if args.command == "expire-due":
        return _expire_due(session)
    entry = _find_entry(store, args.approval_id)
    if args.command == "show":
        return {"approval": entry, "context": show_context(entry)}
    if args.command in ("decide", "revoke"):
        # refuse before asking the operator anything
        _check_capability(session["config"], args.command)
    prefix = _require_confirmation(entry, args.command, confirm)
    digest = entry["snapshot_digest"]
    if args.command == "decide":
        _check_capability(session["config"], args.command)
        result = _request(
            session,
            "approval.decide",
            {
                "approval_id": args.approval_id,
                "decision": args.decision,
                "snapshot_digest": digest,
                "reason": args.reason,
            },
            idempotency_key=f"cli-decide-{args.approval_id}-{prefix}-{args.decision}",
        )
    else:
        _check_capability(session["config"], args.command)
        result = _request(
            session,
            "approval.revoke",
            {
                "approval_id": args.approval_id,
                "snapshot_digest": digest,
                "reason": args.reason,
            },
            idempotency_key=f"cli-revoke-{args.approval_id}-{prefix}",
        )
    result["approval"] = _find_entry(store, args.approval_id)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python -m project_kernel.interfaces.headless.human_cli",
        description="Trusted human approval entry",
    )
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument(
        "command_args", nargs=argparse.REMAINDER,
        help=(
            "list [--status S] | show ID | decide ID approved|rejected --reason R | "
            "revoke ID --reason R | export ID | record-offline --file FILE | expire-due"
        ),
    )
    args = parser.parse_args(argv)
    command_args = args.command_args
    if command_args and command_args[0] == "--":
        command_args = command_args[1:]
    # Decide and revoke use an interactive console confirmation.
    if command_args and command_args[0] in ("decide", "revoke") and not sys.stdin.isatty():
        print(
            json.dumps({"error": "human CLI requires an interactive console (stdin is not a TTY); use export/record-offline for the offline path"}),
            file=sys.stderr,
        )
        return 2
    try:
        session = open_human_session(
            json.loads(args.config.read_text(encoding="utf-8")),
            read_only=bool(command_args and command_args[0] in {"list", "show", "export"}),
        )
    except (HumanCliError, KernelError, OSError, ValueError, sqlite3.Error) as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 2
    store = session["store"]
    try:
        result = run_command(session, command_args, confirm=lambda prompt: input(prompt))
        print(json.dumps(result, ensure_ascii=False, indent=2, sort_keys=True))
        receipts = (
            [r["receipt"] for r in [result] if isinstance(r.get("receipt"), dict)]
        )
        failed = any(r.get("status") == "rejected" for r in receipts)
        return 1 if failed else 0
    except HumanCliError as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 2
    finally:
        store.close()
        if session["identity_registry"] is not None:
            session["identity_registry"].close()


if __name__ == "__main__":
    raise SystemExit(main())
