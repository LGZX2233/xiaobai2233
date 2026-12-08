"""Prepare and review a project combination through trusted local operator configuration."""

from __future__ import annotations

import argparse
import hmac
import json
import sys
from pathlib import Path

from ...application.project_combination import (
    CANDIDATE_ACTION,
    PACKAGE_ACTION,
    ProjectCombinationService,
    read_combination_view,
)
from ...application.security import require_scope
from ...contracts import canonicalize, sha256_digest
from ...contracts.dto import ObjectRef, ResolvedScope
from ...contracts.errors import KernelError
from ...data.queries.service import QueryService
from ...data.store.store import Store
from ...evidence.artifact_store import read_only_artifact_verifier
from ...mode_policy import ModePolicy
from ..rpc.invocation import InteractionProof, InvocationContextRegistry
from .human_cli import PROOF_SOURCE, HumanCliError


def _json_file(path):
    with path.open("rb") as stream:
        raw = stream.read(128 * 1024 + 1)
    if len(raw) > 128 * 1024:
        raise ValueError("combination input exceeds the file bound")
    return json.loads(raw)


def _read_config(path):
    config = _json_file(path)
    required = {"store_path", "project_id", "store_id", "principal", "capabilities", "mode"}
    if not isinstance(config, dict) or not required <= config.keys():
        raise ValueError("invalid local project combination configuration")
    path = Path(config["store_path"])
    if not path.is_absolute() or not path.is_file():
        raise ValueError("configured project Store must already exist at an absolute path")
    for field in ("capabilities", "trusted_reviewers", "execution_flow_checker_principals"):
        values = config.get(field, [])
        if not isinstance(values, list) or len(values) > 128 or any(not isinstance(s, str) or not s for s in values):
            raise ValueError(f"invalid combination configuration field {field}")
    scope = ResolvedScope(config["project_id"], config["store_id"], config["principal"],
                          frozenset(config["capabilities"]), ModePolicy.parse(config["mode"]).value)
    return config, path, scope


def _adoption_providers(config):
    if not {"artifact_root", "combination_signing_key_file"} <= config.keys():
        raise HumanCliError("the trusted artifact root and project combination signing key need configuration")
    root = Path(config["artifact_root"])
    secret_path = Path(config["combination_signing_key_file"])
    if not root.is_absolute() or not root.is_dir() or not secret_path.is_absolute() or not secret_path.is_file():
        raise HumanCliError("combination artifact root or signing key is unavailable")
    with secret_path.open("rb") as stream:
        secret = stream.read(33)
    if len(secret) != 32:
        raise HumanCliError("combination key file must contain 32 raw bytes")
    def sign(packet):
        return {"algorithm": "hmac-sha256", "value": hmac.digest(secret, canonicalize(packet), "sha256").hex()}

    return read_only_artifact_verifier(root), sign


def _adopt(service, key, ref, reason, confirm):
    packet = service.review_packet(ref, key, reason)
    row = service.store.get_revision(ObjectRef.from_dict(ref))
    evidence = row["payload"]
    challenge = sha256_digest(packet)
    print(json.dumps({"decision": packet, "packages": evidence["packages"], "coverage": evidence["coverage"],
                      "qualification": evidence["qualification"], "issues": evidence["issues"],
                      "evidence": evidence["evidence"], "decisionDigest": challenge}, ensure_ascii=False, indent=2),
          file=sys.stderr)
    if evidence["qualification"] != "ready":
        raise HumanCliError("the candidate needs eligible independent integration evidence before adoption")
    if confirm(f"To adopt this project combination, re-type the first 8 characters ({challenge[:8]}): ").strip().lower() != challenge[:8]:
        raise HumanCliError("confirmation does not match the candidate decision digest")
    contexts = InvocationContextRegistry()
    handle = contexts.mint_human(service.scope.principal_id, service.scope.capabilities,
                                 proof=InteractionProof(PROOF_SOURCE, True, "operator confirmed the exact project combination"),
                                 project_id=service.scope.project_id)
    try:
        return service.adopt(key, {"candidateRef": ref, "expectedDecisionDigest": challenge, "reason": reason},
                             human=contexts.resolve_required(handle))
    finally:
        contexts.revoke(handle)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("list")
    status = commands.add_parser("status")
    status.add_argument("--key", required=True)
    for name in ("seal", "propose", "adopt"):
        command = commands.add_parser(name)
        command.add_argument("--key", required=True)
        command.add_argument("--input", type=Path, required=True, help="JSON input, or exact candidate reference for adopt")
        if name == "adopt":
            command.add_argument("--reason", required=True)
    args = parser.parse_args(argv)
    store = None
    try:
        if args.command == "adopt" and not sys.stdin.isatty():
            raise HumanCliError("project combination adoption requires an interactive local console")
        config, path, scope = _read_config(args.config)
        read_only = args.command in {"list", "status"}
        store = Store.open_project(path, scope.project_id, scope.store_id, read_only=read_only, require_identity=True)
        if args.command == "adopt":
            verifier, signer = _adoption_providers(config)
        else:
            verifier, signer = read_only_artifact_verifier(config.get("artifact_root")), None
        service = ProjectCombinationService(store, scope, trusted_checkers=config.get("execution_flow_checker_principals", ()),
                                            trusted_reviewers=config.get("trusted_reviewers", ()),
                                            verifier=verifier, signer=signer)
        if args.command == "list":
            require_scope(store, scope, "project.read")
            queries = QueryService(store)
            with queries._read_tx():
                result = read_combination_view(store, queries._envelope().resolve_as_of(None))
        elif args.command == "status":
            result = service.operation(args.key)
            if result is None:
                result = {"status": "unknown", "code": "OPERATION_NOT_FOUND"}
        elif args.command == "adopt":
            result = _adopt(service, args.key, _json_file(args.input), args.reason, input)
        else:
            action = PACKAGE_ACTION if args.command == "seal" else CANDIDATE_ACTION
            result = service.execute(action, args.key, _json_file(args.input))
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 2 if result.get("status") in {"unknown", "rejected"} else 0
    except KernelError as exc:
        print(json.dumps({"status": "rejected", "error": exc.error.to_dict()}, ensure_ascii=False), file=sys.stderr)
        return 2
    except (ValueError, KeyError, TypeError, OSError, HumanCliError, EOFError) as exc:
        print(json.dumps({"status": "rejected", "reason": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2
    finally:
        if store is not None:
            store.close()


if __name__ == "__main__":
    raise SystemExit(main())
