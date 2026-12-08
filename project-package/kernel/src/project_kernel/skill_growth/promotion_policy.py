"""SDP-1 decision policy over trusted, scope-bound skill assessment evidence."""

from __future__ import annotations

from datetime import date, datetime, timedelta

from ..contracts.digest import sha256_digest
from .rubric import DIMENSIONS, checks_for
from .safe_io import SkillGrowthError

REQUIRED_DIMENSIONS = ("correctness", "applicability", "maintainability")
POLICY = {
    "id": "SDP-1",
    "version": "1.0.0",
    "required_dimensions": list(REQUIRED_DIMENSIONS),
    "minimum_per_dimension": 3,
    "minimum_independent_pairs": 2,
    "review_days": 30,
    "qualification_schema": "skill_decision_evidence.v1",
    "open_zero_cap": "review_required",
    "method_redline_cap": "suspended",
}


def policy_ref():
    return {"id": POLICY["id"], "version": POLICY["version"], "digest": sha256_digest(POLICY)}


def evaluate(rows, *, scopes, exclusions, claims_benefit, sources_current):
    request_origins = {}
    for _, dimensions in rows:
        for units in dimensions.values():
            for unit in units:
                request_origins.setdefault(unit["request"], set()).add(unit["origin"])
    ambiguous = {request for request, origins in request_origins.items() if len(origins) > 1}
    coverage = {}
    findings = set()
    severe = False
    for name in DIMENSIONS:
        scored = []
        origins = set()
        zero_origins = set()
        covered_scopes = set()
        for assessment_id, dimensions in rows:
            for unit in dimensions.get(name, ()):
                if unit["request"] in ambiguous:
                    continue
                score, origin, support = unit["score"], unit["origin"], unit["support"]
                if score == 0:
                    failure = unit.get("failure") or {}
                    if failure.get("disposition") in {"invalid_evidence", "resolved"}:
                        continue
                    findings.add(assessment_id)
                    zero_origins.add(origin)
                    serious_correctness = name == "correctness" and failure.get("material") is True
                    severe = severe or (failure.get("cause") == "method"
                                        and (serious_correctness or failure.get("redline") is True))
                    continue
                if not support:
                    continue
                scored.append(score)
                origins.add(origin)
                covered_scopes.update(unit["scopes"])
        coverage[name] = {"best": max(scored) if scored else None, "independent_requests": len(origins),
                          "origin_request_ids": sorted(origins), "counterexamples": len(zero_origins),
                          "covered_scope": sorted(covered_scopes),
                          "null_reasons": [] if origins else ["qualified_evidence_unavailable"]}

    minimum = POLICY["minimum_per_dimension"]
    pair_minimum = POLICY["minimum_independent_pairs"]
    pairs = coverage["reuse_benefit"]["independent_requests"]
    coverage["reuse_benefit"]["independent_pairs"] = pairs
    adequate_scope = bool(scopes) and all(set(scopes) <= set(coverage[name]["covered_scope"])
                                         for name in REQUIRED_DIMENSIONS)
    if pairs < pair_minimum:
        coverage["reuse_benefit"]["best"] = None
        coverage["reuse_benefit"]["null_reasons"] = ["insufficient_independence"]
    invariants = [
        {"id": f"minimum_{name}", "result": coverage[name]["independent_requests"] >= minimum,
         "note": f"{coverage[name]['independent_requests']} / {minimum} reliable origin requests"}
        for name in REQUIRED_DIMENSIONS
    ]
    invariants.extend([
        {"id": "scope_supported", "result": adequate_scope and not set(scopes) & set(exclusions),
         "note": "Each adopted scope requires support on all three required dimensions."},
        {"id": "origins_consistent", "result": not ambiguous,
         "note": "Each observed request resolves to one trusted origin."},
        {"id": "evidence_current", "result": sources_current, "note": "Sources and rubric are current."},
        {"id": "benefit_basis", "result": not claims_benefit or pairs >= pair_minimum,
         "note": f"{pairs} / {pair_minimum} relevant independent pairs for a benefit claim"},
        {"id": "no_open_zero", "result": not findings, "note": f"{len(findings)} open zero-score assessments"},
        {"id": "no_method_redline", "result": not severe, "note": "No attributable material failure or redline."},
    ])
    return {"coverage": coverage, "invariants": invariants, "counterexamples": sorted(findings),
            "ambiguous_requests": sorted(ambiguous),
            "invariant_cap": "suspended" if severe else "active" if all(i["result"] for i in invariants)
            else "review_required",
            "benefit_status": "verified" if pairs >= pair_minimum else "not_verified"}


def supports_score(name, score, checks):
    needed = set(checks_for(name, score)) - {"replication_2"}
    if name == "reuse_benefit" and score > 0:
        needed.update(("comparison_present", "delta_beyond_noise"))
    return needed <= set(checks)


def decision_date(value):
    try:
        return date.fromisoformat(value)
    except (TypeError, ValueError):
        try:
            instant = datetime.fromisoformat(value)
            if instant.tzinfo is not None:
                return instant.date()
        except (TypeError, ValueError):
            pass
        raise SkillGrowthError("decision requires an ISO calendar date or timestamp with time zone") from None


def review_date(decided_at, review_after):
    start = decision_date(decided_at)
    try:
        latest = start + timedelta(days=POLICY["review_days"])
        review = date.fromisoformat(review_after) if review_after is not None else latest
    except (OverflowError, TypeError, ValueError):
        raise SkillGrowthError("review_after must be an ISO calendar date") from None
    if not start < review <= latest:
        raise SkillGrowthError(f"review date must be after the decision and within {POLICY['review_days']} days")
    return review.isoformat()
