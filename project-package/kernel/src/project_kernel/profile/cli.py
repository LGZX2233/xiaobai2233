"""Command line entry for the claim ledger and its Markdown projection.

Status: experimental. No RPC command, no background sync, no automatic rewrite.
Only ``render --write`` changes a file, and only the marked projection region.
"""
from __future__ import annotations

import argparse
import datetime
import json
import sys
from pathlib import Path

from .claims import (
    LedgerError,
    claim_states,
    current_claims,
    duplicate_keys,
    ledger_head,
    load_ledger,
    review_due,
)
from .projection import ProjectionError, apply, check, region_digest, render, with_digests
from .use import UseError, append_use, build_use, claims_to_review, load_uses

LEDGER = "kernel-management/knowledge/profile/claims.jsonl"
PROJECTION = "kernel-management/knowledge/用户学习画像.md"
USES = "kernel-management/knowledge/profile/uses.jsonl"


def _report(root: Path) -> dict[str, object]:
    ledger_file = root / LEDGER
    projection_file = root / PROJECTION
    uses_file = root / USES
    claims = load_ledger(ledger_file)
    head = ledger_head(claims)
    markdown = projection_file.read_text(encoding="utf-8")
    result = check(markdown, current_claims(claims), head)
    uses = load_uses(uses_file)
    states = claim_states(claims)
    return {
        "claims": len(claims),
        "current": len(current_claims(claims)),
        "state_counts": {state: list(states.values()).count(state) for state in sorted(set(states.values()))},
        "duplicate_keys": duplicate_keys(claims),
        "review_due": review_due(claims, datetime.date.today().isoformat()),
        "projection": result,
        "uses": len(uses),
        "claims_to_review": claims_to_review(uses),
        "errors": [
            item
            for item in (
                "duplicate claim keys" if duplicate_keys(claims) else None,
                "ledger_head does not match the ledger" if not result["ledger_head_match"] else None,
                "projection drifted from the ledger" if not result["projection_match"] else None,
            )
            if item
        ],
    }


def _cmd_check(args) -> int:
    try:
        report = _report(Path(args.root))
    except (LedgerError, ProjectionError, UseError) as exc:
        print(json.dumps({"errors": [str(exc)]}, ensure_ascii=False, indent=2))
        return 1
    print(json.dumps(report, ensure_ascii=False, indent=2))
    return 1 if report["errors"] else 0


def _cmd_list(args) -> int:
    claims = load_ledger(Path(args.root) / LEDGER)
    states = claim_states(claims)
    rows = [
        {
            "key": claim.key,
            "claim_id": claim.claim_id,
            "kind": claim.kind,
            "state": states[claim.claim_id],
            "review_after": claim.review_after,
        }
        for claim in claims
    ]
    print(json.dumps(rows, ensure_ascii=False, indent=2))
    return 0


def _cmd_render(args) -> int:
    root = Path(args.root)
    claims = load_ledger(root / LEDGER)
    head = ledger_head(claims)
    region = render(current_claims(claims))
    path = root / PROJECTION
    markdown = path.read_text(encoding="utf-8")
    updated = with_digests(apply(markdown, region), head, region_digest(region))
    if args.write:
        path.write_text(updated, encoding="utf-8", newline="\n")
        print(json.dumps({"written": str(path), "projection_digest": region_digest(region)}, ensure_ascii=False))
    else:
        print(json.dumps({"dry_run": True, "projection_digest": region_digest(region)}, ensure_ascii=False))
    return 0


def _cmd_use(args) -> int:
    rating: dict[str, object] = {}
    nulls: dict[str, str] = {}
    for item in args.null_reason:
        dim, _, reason = item.partition("=")
        nulls[dim] = reason
    for item in args.rating:
        dim, _, value = item.partition("=")
        rating[dim] = None if value in {"null", ""} else int(value)
    if nulls:
        rating["null_reasons"] = nulls
    payload = build_use(
        use_id=args.use_id,
        claims=args.claim,
        purpose=args.purpose,
        task_id=args.task,
        request_digest=args.request_digest,
        decision=args.decision,
        expected_effect=args.expected_effect,
        effect=args.effect,
        evidence_refs=args.evidence,
        rating=rating or None,
        resolved_at=args.settled_at,
        notes=args.notes,
    )
    append_use(Path(args.root) / USES, payload)
    print(json.dumps({"appended": str(Path(args.root) / USES), "use_id": args.use_id}, ensure_ascii=False))
    return 0


def main(argv: list[str] | None = None, *, root: str = ".") -> int:
    parser = argparse.ArgumentParser(prog="project_kernel.profile")
    parser.add_argument("--root", default=root)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("check")
    sub.add_parser("list")

    render_parser = sub.add_parser("render")
    render_parser.add_argument("--write", action="store_true")

    use_parser = sub.add_parser("use")
    use_parser.add_argument("--use-id", required=True)
    use_parser.add_argument("--claim", action="append", required=True)
    use_parser.add_argument("--purpose", required=True)
    use_parser.add_argument("--task", required=True)
    use_parser.add_argument("--request-digest", required=True)
    use_parser.add_argument("--decision", required=True)
    use_parser.add_argument("--expected-effect", required=True)
    use_parser.add_argument("--effect", default="unknown")
    use_parser.add_argument("--evidence", action="append", default=[])
    use_parser.add_argument("--rating", action="append", default=[])
    use_parser.add_argument("--null-reason", action="append", default=[])
    use_parser.add_argument("--settled-at")
    use_parser.add_argument("--notes")

    args = parser.parse_args(argv)
    handlers = {"check": _cmd_check, "list": _cmd_list, "render": _cmd_render, "use": _cmd_use}
    try:
        return handlers[args.command](args)
    except (LedgerError, ProjectionError, UseError) as exc:
        print(json.dumps({"errors": [str(exc)]}, ensure_ascii=False), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
