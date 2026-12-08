"""Current-layout CLI; human authorization is supplied by a host wrapper only."""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any, Callable

from . import backfill as backfill_mod
from . import version_index
from .catalog import Catalog
from .rubric import rubric_ref
from .safe_io import SkillGrowthError, json_bytes, read_json, replace_registry
from .workflow import Evidence, LocalResponseProvider, Workflow


def _backfill(workflow: Workflow, *, write: bool) -> dict[str, Any]:
    data = backfill_mod.collect(workflow.root, workflow.catalog.scope)
    summary = backfill_mod.digest_summary(data["records"])
    result: dict[str, Any] = {
        "schema": data["schema"],
        "written": bool(write),
        "summary": summary,
        "skipped": len(data["skipped"]),
    }
    if not write:
        return result
    relative = f"{workflow.catalog.base}/assessments/backfill.json"
    backfill_mod.write(workflow.root, data, relative)
    index = version_index.backfill(
        version_index.load(workflow.root, workflow.catalog.scope), workflow.root
    )
    updated = backfill_mod.apply_to_index(index, data)
    for skill in updated["skills"]:
        for entry in skill["versions"]:
            entry["stale"] = {
                "reasons": version_index.stale_reasons(
                    workflow.root, entry, current_rubric=rubric_ref()
                ),
                "checked_at": data["generated_at"],
            }
    replace_registry(
        workflow.root,
        version_index.index_path(workflow.root, workflow.catalog.scope),
        json_bytes(updated),
    )
    result["index"] = version_index.index_path(workflow.root, workflow.catalog.scope)
    return result


def _check(workflow: Workflow) -> dict[str, Any]:
    index = version_index.load(workflow.root, workflow.catalog.scope)
    return version_index.check(index, workflow.root, current_rubric=rubric_ref())


def main(argv: list[str] | None = None, *, trusted_review: Callable[[dict[str, Any]], dict[str, Any]] | None = None, evidence_resolver: Callable[[Any], dict[str, Any]] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Explicit evidence-bound skill drafts and trial adoption")
    parser.add_argument("--root", required=True, help="existing repository root")
    parser.add_argument("--scope", required=True, choices=("shared", "project"))
    parser.add_argument("--state-root", default=".validation-tmp/skill-growth", help="repository-relative execution or temporary owner")
    commands = parser.add_subparsers(dest="command", required=True)
    catalog = commands.add_parser("catalog")
    catalog.add_argument("--skill-id")
    draft = commands.add_parser("draft")
    draft.add_argument("--request", required=True)
    draft.add_argument("--evidence", required=True, help="repo-relative JSON list of ref/digest/content")
    draft.add_argument("--provider", required=True, choices=("local-response",))
    draft.add_argument("--response", required=True, help="repo-relative offline provider response JSON")
    draft.add_argument("--source-skill", action="append", default=[])
    assess = commands.add_parser("assess")
    assess.add_argument("--skill-id", required=True)
    assess.add_argument("--request", required=True)
    assess.add_argument("--request-id", help="exact observation requestId; non-null scores require a host evidence resolver")
    assess.add_argument("--evidence", required=True)
    assess.add_argument("--provider", required=True, choices=("local-response",))
    assess.add_argument("--response", required=True)
    pending = commands.add_parser("request-review")
    pending.add_argument("--proposal-id", required=True)
    pending.add_argument("--revalidation-id", help="exact passing result for a revalidation-bound candidate (host evidence resolver required)")
    review = commands.add_parser("review", help="host wrapper only; no self-claimed human CLI flag")
    review.add_argument("--proposal-id", required=True)
    review.add_argument("--revalidation-id", help="exact passing result for a revalidation-bound candidate")
    adopt = commands.add_parser("adopt", help="host wrapper only; always trial/not_validated")
    adopt.add_argument("--candidate-id", required=True)
    adopt.add_argument("--review-id", required=True)
    propose = commands.add_parser("propose-decision", help="coverage and invariants; no human decision")
    propose.add_argument("--skill-id", required=True)
    propose.add_argument("--assessment", action="append", required=True)
    propose.add_argument("--scope-item", action="append", default=[])
    propose.add_argument("--covered", action="append", default=[])
    propose.add_argument("--uncovered", action="append", default=[])
    propose.add_argument("--exclude", action="append", default=[])
    propose.add_argument("--claims-benefit", action="store_true")
    propose.add_argument("--stale", action="append", default=[])
    decide = commands.add_parser("decide", help="host wrapper only; record a trusted decision over one exact proposal")
    decide.add_argument("--proposal-id", required=True)
    decide.add_argument("--decision", required=True, choices=("active", "review_required", "suspended", "retired"))
    decide.add_argument("--rationale", required=True)
    decide.add_argument("--decided-at", required=True)
    decide.add_argument("--actor", required=True)
    decide.add_argument("--review-after")
    read_decision = commands.add_parser("read-decision", help="read the recorded and current applicability of a decision")
    read_decision.add_argument("--decision-id", required=True)
    backfill = commands.add_parser("backfill", help="parse historical assessment Markdown into a machine view")
    backfill.add_argument("--write", action="store_true")
    commands.add_parser("check", help="validate digests, staleness and active decisions")
    args = parser.parse_args(argv)
    try:
        workflow = Workflow(args.root, scope=args.scope, state_root=args.state_root, trusted_review=trusted_review, evidence_resolver=evidence_resolver)
        if args.command == "catalog":
            result = workflow.catalog.get(args.skill_id).as_dict(include_body=True) if args.skill_id else [s.as_dict() for s in workflow.catalog.list()]
        elif args.command in {"draft", "assess"}:
            response = read_json(workflow.root, args.response)
            provider = LocalResponseProvider(response)
            bundle = read_json(workflow.root, args.evidence)
            if not isinstance(bundle, list):
                raise SkillGrowthError("evidence input must be a list")
            evidence = [Evidence.from_dict(item) for item in bundle]
            if args.command == "draft":
                result = workflow.draft_candidate(args.request, evidence, provider, source_skills=[Catalog(workflow.root, args.scope).get(item) for item in args.source_skill])
            else:
                result = workflow.assess(workflow.catalog.get(args.skill_id), args.request, evidence, provider, request_id=args.request_id)
        elif args.command == "request-review":
            result = workflow.request_review(args.proposal_id, revalidation_id=args.revalidation_id)
        elif args.command == "review":
            result = workflow.review(args.proposal_id, revalidation_id=args.revalidation_id)
        elif args.command == "propose-decision":
            result = workflow.propose_decision(
                skill=workflow.catalog.get(args.skill_id),
                assessments=args.assessment,
                scope_items=args.scope_item,
                covered_scope=args.covered,
                uncovered_scope=args.uncovered,
                exclusions=args.exclude,
                claims_benefit=args.claims_benefit,
                stale_reasons=args.stale,
            )
        elif args.command == "decide":
            result = workflow.decide(
                proposal_id=args.proposal_id,
                decision_value=args.decision,
                rationale=args.rationale,
                decided_by={"kind": "human", "principal": args.actor},
                decided_at=args.decided_at,
                review_after=args.review_after,
            )
        elif args.command == "read-decision":
            result = workflow.read_decision(args.decision_id)
        elif args.command == "backfill":
            result = _backfill(workflow, write=args.write)
        elif args.command == "check":
            result = _check(workflow)
        else:
            result = workflow.adopt(args.candidate_id, args.review_id)
        print(json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2))
        if args.command == "check" and result.get("problems"):
            return 1
        return 0
    except (SkillGrowthError, KeyError, OSError, TypeError) as exc:
        print(json.dumps({"status": "rejected", "error": str(exc)}, ensure_ascii=False), file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
