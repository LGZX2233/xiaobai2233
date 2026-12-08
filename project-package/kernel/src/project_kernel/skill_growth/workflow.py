"""Opt-in, evidence-bound skill drafts and human-reviewed trial adoption.

The injected review resolver is a deployment trust boundary, like the Kernel's
trusted invocation scope. Model JSON and the standalone CLI cannot create it.
This is not protection against an actor already allowed to edit local source.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
from dataclasses import dataclass
from datetime import date
from pathlib import Path
from typing import Any, Callable, Protocol

from ..contracts.digest import digest_of_bytes, sha256_digest
from . import promotion_policy
from .catalog import Catalog, ExactSkill, body_metadata, require_id, require_version
from .decision import DECISIONS
from .rubric import DIMENSIONS, NULL_REASONS, checks_for, rubric_ref
from .safe_io import (
    SkillGrowthError,
    catalog_lock,
    immutable_write,
    json_bytes,
    json_loads,
    path_in,
    read_bytes,
    read_json,
    replace_registry,
)

_HEX = re.compile(r"[a-f0-9]{64}\Z")
_ARTIFACT = re.compile(r"(candidate|assessment|review-request|review|adoption|decision|decision-proposal|revalidation)-[a-f0-9]{64}\Z")


def _object_schema(fields: set[str]) -> dict[str, Any]:
    return {"type": "object", "properties": {field: {} for field in sorted(fields)}, "required": sorted(fields), "additionalProperties": False}


def content_digest(content: Any) -> str:
    return hashlib.sha256(content.encode("utf-8")).hexdigest() if isinstance(content, str) else sha256_digest(content)


def _text(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value.encode("utf-8")) > 524288:
        raise SkillGrowthError(f"{label} must be nonempty bounded text")
    return value


def _exact_fields(value: Any, fields: set[str], label: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != fields:
        raise SkillGrowthError(f"{label} requires exactly {sorted(fields)}")
    return value


def _strings(value: Any, label: str, *, empty: bool = False) -> list[str]:
    if not isinstance(value, list) or len(value) > 100 or (not empty and not value):
        raise SkillGrowthError(f"{label} requires a bounded text list")
    return [_text(item, label) for item in value]


@dataclass(frozen=True)
class Evidence:
    ref: Any
    digest: str
    content: Any

    def __post_init__(self) -> None:
        if not isinstance(self.ref, (str, dict)) or not self.ref:
            raise SkillGrowthError("evidence needs a nonempty exact reference")
        encoded = json_bytes({"ref": self.ref, "content": self.content})
        if len(encoded) > 524288:
            raise SkillGrowthError("evidence exceeds size limit")
        if not isinstance(self.digest, str) or not _HEX.fullmatch(self.digest) or content_digest(self.content) != self.digest:
            raise SkillGrowthError("evidence content digest mismatch")

    @classmethod
    def from_dict(cls, value: dict[str, Any]) -> Evidence:
        _exact_fields(value, {"ref", "digest", "content"}, "evidence")
        return cls(**value)

    def as_dict(self) -> dict[str, Any]:
        # Return detached JSON so callers cannot mutate a persisted identity.
        return json_loads(json_bytes({"ref": self.ref, "digest": self.digest, "content": self.content}))


class ProposalProvider(Protocol):
    def generate(self, prompt: str, schema: dict[str, Any] | None = None, temperature: float = 0.7) -> dict[str, Any]: ...


class LocalResponseProvider:
    """Explicit offline response provider; does not claim an inference call."""
    def __init__(self, response: dict[str, Any]):
        self.response = json_loads(json_bytes(response))

    def generate(self, prompt: str, schema: dict[str, Any] | None = None, temperature: float = 0.0) -> dict[str, Any]:
        return json_loads(json_bytes(self.response))


def _bundle(evidence: list[Evidence | dict[str, Any]]) -> list[dict[str, Any]]:
    if not isinstance(evidence, list) or not evidence or len(evidence) > 100:
        raise SkillGrowthError("at least one explicit evidence item is required")
    result = [(item if isinstance(item, Evidence) else Evidence.from_dict(item)).as_dict() for item in evidence]
    keys = [sha256_digest(item["ref"]) for item in result]
    if len(set(keys)) != len(keys):
        raise SkillGrowthError("duplicate evidence reference")
    return sorted(result, key=lambda item: sha256_digest(item["ref"]))


def _citations(value: Any, evidence: list[dict[str, Any]], *, required: bool) -> list[dict[str, Any]]:
    if not isinstance(value, list) or len(value) > 100 or (required and not value):
        raise SkillGrowthError("non-null rating requires actual evidence citations")
    available = {sha256_digest(item["ref"]): item for item in evidence}
    result = []
    for citation in value:
        _exact_fields(citation, {"ref", "digest", "quote"}, "citation")
        item = available.get(sha256_digest(citation["ref"]))
        if item is None or citation["digest"] != item["digest"]:
            raise SkillGrowthError("citation is absent from the supplied evidence")
        quote = _text(citation["quote"], "evidence quote")
        content = item["content"] if isinstance(item["content"], str) else json.dumps(item["content"], ensure_ascii=False, sort_keys=True)
        if quote not in content:
            raise SkillGrowthError("citation quote is not present in actual evidence content")
        result.append(json_loads(json_bytes(citation)))
    return result


def _method_key(body: str, scope: dict[str, Any]) -> str:
    instructions = re.sub(r"\A---\r?\n.*?\r?\n---(?:\r?\n|$)", "", body, count=1, flags=re.S)
    return sha256_digest({"instructions": " ".join(instructions.split()), "scope": scope})


class Workflow:
    """Explicit file workflow. Nothing here is wired into automatic RPC loading.

    trusted_review(request) must resolve a current human decision from a trusted
    host channel. Its response is never read from a model or a local JSON file.
    It is called again before adoption, allowing revoked/changed decisions to
    invalidate an earlier review. Deployments own authentication of that channel.
    """
    def __init__(self, root: str | Path, *, state_root: str = ".validation-tmp/skill-growth", scope: str = "project", trusted_review: Callable[[dict[str, Any]], dict[str, Any]] | None = None, evidence_resolver: Callable[[Any], dict[str, Any]] | None = None):
        self.catalog = Catalog(root, scope)
        self.root = self.catalog.root
        if not isinstance(state_root, str) or not (state_root.startswith(".validation-tmp/") or state_root.startswith("kernel-management/executions/")):
            raise SkillGrowthError("workflow state must have an explicit temporary or execution owner")
        path_in(self.root, state_root)
        self.state_root = state_root.rstrip("/")
        if trusted_review is not None and not callable(trusted_review):
            raise SkillGrowthError("trusted review resolver must be injected as a callable")
        self.trusted_review = trusted_review
        if evidence_resolver is not None and not callable(evidence_resolver):
            raise SkillGrowthError("evidence resolver must be injected as a callable")
        self.evidence_resolver = evidence_resolver

    def _verify_evidence(self, bundle: list[dict[str, Any]], *, required: bool = False) -> bool:
        if self.evidence_resolver is None:
            if required:
                raise SkillGrowthError("non-null ratings/adoption require a trusted evidence resolver")
            return False
        for item in bundle:
            resolved = Evidence.from_dict(self.evidence_resolver(item["ref"])).as_dict()
            if resolved != item:
                raise SkillGrowthError("evidence no longer matches the resolved source")
        return True

    @staticmethod
    def _actual_use(bundle: list[dict[str, Any]], skill: ExactSkill, request_id: str | None = None, *, completed: bool = False, comparison: bool = False) -> bool:
        for item in bundle:
            content = item["content"]
            try:
                wrapper = json_loads(content) if isinstance(content, str) else content
                payload = wrapper.get("payload", wrapper)
                section = payload["sections"]
                use = section["observation"]
                exact = (payload.get("record_type") == "skill" and section.get("schema") == "skill_observation.v1" and section.get("method_exact") is True and use.get("observationType") in {"start", "finish", "correction"} and use.get("skillId") == skill.skill_id and use.get("version") == skill.version and use.get("bodyDigest") == skill.body_digest and content_digest(use.get("method", {}).get("body", "")) == skill.body_digest and use.get("invocationId") and (request_id is None or use.get("requestId") == request_id))
                outcome = use.get("outcome")
                finished = use.get("observationType") in {"finish", "correction"} and isinstance(outcome, dict) and outcome.get("status") in {"completed", "succeeded", "failed", "partial", "cancelled"}
                control = use.get("comparison")
                compared = False
                if isinstance(control, dict) and set(control) == {"baseline", "with_skill", "metric"}:
                    baseline, treatment, metric = (control[k] for k in ("baseline", "with_skill", "metric"))
                    references = (baseline, treatment)
                    exact_refs = all(isinstance(ref, dict) and set(ref) == {"kind", "recordId", "seq", "digest"} and isinstance(ref["kind"], str) and bool(ref["kind"]) and isinstance(ref["recordId"], str) and bool(ref["recordId"]) and isinstance(ref["seq"], str) and ref["seq"].isdigit() and int(ref["seq"]) > 0 and isinstance(ref["digest"], str) and _HEX.fullmatch(ref["digest"]) for ref in references)
                    numeric = isinstance(metric, dict) and set(metric) == {"name", "unit", "baseline", "with_skill", "limitations"} and all(type(metric.get(k)) in (int, float) and math.isfinite(metric[k]) for k in ("baseline", "with_skill"))
                    compared = bool(exact_refs and baseline != treatment and numeric and isinstance(metric["name"], str) and metric["name"].strip() and isinstance(metric["unit"], str) and metric["unit"].strip() and isinstance(metric["limitations"], list) and metric["limitations"] and all(isinstance(limit, str) and limit.strip() for limit in metric["limitations"]))
                if exact and (not completed or finished) and (not comparison or compared):
                    return True
            except (ValueError, AttributeError, KeyError, TypeError):
                continue
        return False

    def _save(self, kind: str, payload: dict[str, Any]) -> dict[str, Any]:
        digest = sha256_digest(payload)
        artifact = {"id": f"{kind}-{digest}", "kind": kind, "payload_digest": digest, "payload": payload}
        immutable_write(self.root, f"{self.state_root}/{artifact['id']}.json", json_bytes(artifact))
        return artifact

    def load(self, artifact_id: str) -> dict[str, Any]:
        if not isinstance(artifact_id, str) or not _ARTIFACT.fullmatch(artifact_id):
            raise SkillGrowthError("invalid artifact id")
        artifact = read_json(self.root, f"{self.state_root}/{artifact_id}.json")
        _exact_fields(artifact, {"id", "kind", "payload_digest", "payload"}, "artifact")
        digest = sha256_digest(artifact["payload"])
        if artifact["id"] != artifact_id or artifact["payload_digest"] != digest or artifact_id != f"{artifact['kind']}-{digest}":
            raise SkillGrowthError("artifact changed after it was saved")
        return artifact

    def _exact_sources(self, sources: list[ExactSkill]) -> list[dict[str, Any]]:
        result = []
        for source in sources:
            if not isinstance(source, ExactSkill):
                raise SkillGrowthError("source skills must be exact catalog results")
            current = Catalog(self.root, source.scope).get(source.skill_id)
            if current != source:
                raise SkillGrowthError("skill source is stale")
            result.append(source.as_dict())
        return sorted(result, key=lambda item: (item["scope"], item["skill_id"]))

    def draft_candidate(self, request: str, evidence: list[Evidence | dict[str, Any]], provider: ProposalProvider, *, source_skills: list[ExactSkill] | None = None, revalidation_plan_digest: str | None = None) -> dict[str, Any]:
        request = _text(request, "request")
        if revalidation_plan_digest is not None and (
            not isinstance(revalidation_plan_digest, str) or not _HEX.fullmatch(revalidation_plan_digest)
        ):
            raise SkillGrowthError("revalidation plan needs an exact SHA-256 digest")
        bundle = _bundle(evidence)
        source_verified = self._verify_evidence(bundle, required=revalidation_plan_digest is not None)
        sources = self._exact_sources(source_skills or [])
        fields = {"skill_id", "version", "body", "scope", "known_counterexamples", "stale_factors", "evidence_refs"}
        prompt = json.dumps({"operation": "draft_candidate", "instruction": "Propose a reusable method, never approval or activation. Include scope applies_to/prerequisites/exclusions and actual evidence refs with exact quotes. Unknown effects stay unknown.", "request": request, "source_skills": [s.as_dict(include_body=True) for s in (source_skills or [])], "evidence": bundle}, ensure_ascii=False)
        output = provider.generate(prompt, schema=_object_schema(fields), temperature=0.0)
        _exact_fields(output, fields, "candidate model output")
        skill_id = require_id(output["skill_id"])
        version = require_version(output["version"])
        if body_metadata(output["body"]) != (skill_id, version):
            raise SkillGrowthError("candidate body identity differs from proposal")
        scope = _exact_fields(output["scope"], {"applies_to", "prerequisites", "exclusions"}, "candidate scope")
        scope = {key: _strings(value, key) for key, value in scope.items()}
        known = _strings(output["known_counterexamples"], "known_counterexamples", empty=True)
        stale = _strings(output["stale_factors"], "stale_factors")
        citations = _citations(output["evidence_refs"], bundle, required=True)
        target_source = None
        duplicate_existing = None
        normalized = _method_key(output["body"], scope)
        for existing in self.catalog.list():
            if existing.skill_id == skill_id:
                target_source = existing.as_dict()
                if tuple(map(int, version.split("."))) <= tuple(map(int, existing.version.split("."))):
                    raise SkillGrowthError("revision must use a newer version; existing versions are immutable")
            # Scope may narrow an old method; body identity alone still needs explicit review.
            if _method_key(existing.body, scope) == normalized:
                duplicate_existing = existing.as_dict()
        candidate_key = sha256_digest({"method": normalized, "catalog_scope": self.catalog.scope})
        duplicates = []
        state = path_in(self.root, self.state_root)
        if state.exists():
            for path in sorted(state.glob("candidate-*.json")):
                prior = self.load(path.stem)
                if prior["payload"].get("candidate_key") == candidate_key:
                    duplicates.append(prior["id"])
        payload = {"schema_version": 1, "source_verified": source_verified, "status": "candidate", "validation_status": "not_validated", "catalog_scope": self.catalog.scope, "skill_id": skill_id, "version": version, "body": output["body"], "body_digest": content_digest(output["body"]), "scope": scope, "known_counterexamples": known, "stale_factors": stale, "request": request, "source_skills": sources, "target_source": target_source, "evidence": bundle, "evidence_digest": sha256_digest(bundle), "evidence_refs": citations, "candidate_key": candidate_key, "duplicate_existing": duplicate_existing}
        if revalidation_plan_digest is not None:
            payload["revalidation_plan_digest"] = revalidation_plan_digest
        result = self._save("candidate", payload)
        # Duplicate references are returned outside the immutable proposal identity.
        return {**result, "duplicates": [item for item in duplicates if item != result["id"]]}

    def assess(self, skill: ExactSkill, request: str, evidence: list[Evidence | dict[str, Any]], provider: ProposalProvider, *, request_id: str | None = None, assessor: dict[str, Any] | None = None, failure: dict[str, Any] | None = None) -> dict[str, Any]:
        sources = self._exact_sources([skill])
        bundle = _bundle(evidence)
        request = _text(request, "request")
        if request_id is not None:
            request_id = _text(request_id, "request_id")
        prompt = json.dumps({"operation": "assess_skill", "instruction": "Rate only this actual scoped use. Use 0/1/2/null independently, never a total or average. Each non-null rating requires actual supplied ref/digest and a verbatim evidence quote; missing evidence stays null. Do not score the user.", "skill": skill.as_dict(include_body=True), "request": request, "evidence": bundle}, ensure_ascii=False)
        output = provider.generate(prompt, schema=_object_schema({"dimensions", "unknowns"}), temperature=0.0)
        _exact_fields(output, {"dimensions", "unknowns"}, "assessment model output")
        _exact_fields(output["dimensions"], set(DIMENSIONS), "dimensions")
        ratings = {}
        for name in DIMENSIONS:
            rating = _exact_fields(output["dimensions"][name], {"score", "rationale", "limitations", "evidence_refs"}, name)
            score = rating["score"]
            if score is not None and (type(score) is not int or score not in {0, 1, 2}):
                raise SkillGrowthError("score must be 0, 1, 2 or null")
            ratings[name] = {"score": score, "rationale": _text(rating["rationale"], "rationale"), "limitations": _strings(rating["limitations"], "limitations"), "evidence_refs": _citations(rating["evidence_refs"], bundle, required=score is not None)}
        source_verified = self._verify_evidence(bundle, required=any(r["score"] is not None for r in ratings.values()))
        actual_use = self._actual_use(bundle, skill, request_id)
        checks: dict[str, dict[str, bool]] = {name: {} for name in DIMENSIONS}
        for name, rating in ratings.items():
            if rating["score"] is None:
                rating["null_reason"] = rating.get("null_reason") or "not_recorded"
                if rating["null_reason"] not in NULL_REASONS:
                    raise SkillGrowthError("unknown null_reason")
                rating["checks"] = {}
                continue
            if request_id is None:
                raise SkillGrowthError("non-null assessment requires explicit request_id")
            refs = {sha256_digest(item["ref"]) for item in rating["evidence_refs"]}
            cited = [item for item in bundle if sha256_digest(item["ref"]) in refs]
            verified = self._actual_use(
                cited, skill, request_id,
                completed=name != "applicability",
                comparison=name == "reuse_benefit",
            )
            if not verified:
                raise SkillGrowthError(f"{name} lacks cited exact same-request result or comparison")
            if name != "applicability":
                checks[name]["settled_outcome"] = True
            else:
                checks[name]["same_request_use"] = True
            if name == "reuse_benefit":
                checks[name]["comparison_present"] = True
            rating["checks"] = checks[name]
        unverified = []
        for name, rating in ratings.items():
            score = rating["score"]
            if score not in (1, 2):
                continue
            missing = sorted(set(checks_for(name, score)) - set(rating["checks"]))
            if missing:
                unverified.append({"dimension": name, "score": score, "missing": missing})
        if any(rating["score"] == 0 for rating in ratings.values()) and failure is None:
            unverified.append({"dimension": "failure", "score": 0, "missing": ["failure_attribution"]})
        if any(r["score"] == 0 for r in ratings.values()):
            recommendation = "review_required"
        elif unverified:
            recommendation = "review_required"
        elif all(r["score"] is not None for r in ratings.values()):
            recommendation = "eligible_for_decision"
        else:
            recommendation = "none"
        return self._save("assessment", {
            "schema_version": 2,
            "source_verified": source_verified,
            "actual_use": actual_use,
            "status": "proposed",
            "subject": sources[0],
            "rubric": rubric_ref(),
            "unit": {
                "request_id": request_id,
                "request_digest": content_digest(request),
                "scope_match": True,
                "prerequisites_met": [],
            },
            "assessor": assessor or {"kind": "unknown", "principal": "not-recorded"},
            "request": request,
            "request_id": request_id,
            "evidence": bundle,
            "evidence_digest": sha256_digest(bundle),
            "dimensions": ratings,
            "failure": failure,
            "unverified_checks": unverified,
            "recommendation": recommendation,
            "unknowns": _strings(output["unknowns"], "unknowns", empty=True),
        })

    def _qualified_dimensions(self, skill, assessment):
        if (assessment.get("rubric") != rubric_ref() or assessment.get("source_verified") is not True
                or assessment.get("actual_use") is not True):
            return {}
        bundle = assessment["evidence"]
        try:
            self._verify_evidence(bundle, required=True)
        except (OSError, ValueError, KeyError, TypeError):
            return {}
        by_ref = {sha256_digest(item["ref"]): item for item in bundle}
        request_id = assessment.get("unit", {}).get("request_id")
        dimensions = {}
        for name in DIMENSIONS:
            rating = assessment["dimensions"].get(name, {})
            score = rating.get("score")
            if type(score) is not int or score not in (0, 1, 2):
                continue
            for citation in rating["evidence_refs"]:
                source = by_ref[sha256_digest(citation["ref"])]
                if not self._actual_use([source], skill, request_id, completed=name != "applicability",
                                        comparison=name == "reuse_benefit"):
                    continue
                content = source["content"]
                wrapper = json_loads(content) if isinstance(content, str) else content
                section = wrapper.get("payload", wrapper)["sections"]
                qualification = section.get("qualification")
                if not isinstance(qualification, dict) or qualification.get("schema") != promotion_policy.POLICY["qualification_schema"]:
                    continue
                origin, scopes = qualification.get("origin_request_id"), qualification.get("scopes")
                action = qualification.get("action")
                checks_by_dimension = qualification.get("checks")
                checks = checks_by_dimension.get(name, []) if isinstance(checks_by_dimension, dict) else []
                if (qualification.get("prerequisites") != "met" or qualification.get("applicable") is not True
                        or not isinstance(origin, str) or not origin.strip() or len(origin) > 240
                        or not isinstance(scopes, list) or not scopes
                        or any(not isinstance(scope, str) or not scope.strip() for scope in scopes)
                        or not isinstance(checks, list) or any(not isinstance(check, str) for check in checks)
                        or not isinstance(action, dict) or set(action) != {"ref", "digest"}
                        or action["ref"] == source["ref"]):
                    continue
                action_source = by_ref.get(sha256_digest(action["ref"]))
                if not action_source or action_source["digest"] != action["digest"]:
                    continue
                observation = section["observation"]
                if name == "reuse_benefit":
                    comparison = observation["comparison"]
                    controls = (comparison["baseline"], comparison["with_skill"])
                    if any(by_ref.get(sha256_digest(control), {}).get("digest") != control["digest"]
                           for control in controls):
                        continue
                failure = qualification.get("failure")
                if not isinstance(failure, dict):
                    failure = {}
                outcome = observation.get("outcome")
                if ((isinstance(outcome, dict) and outcome.get("status") in {"partial", "cancelled"})
                        or failure.get("cause") in {"environment", "provider", "caller", "cancelled", "binding_mismatch"}):
                    continue
                dimensions.setdefault(name, []).append({"score": score, "request": request_id,
                    "origin": origin, "scopes": scopes,
                    "support": promotion_policy.supports_score(name, score, checks), "failure": failure})
        return dimensions

    def _promotion_basis(self, skill, assumptions):
        subject = self._exact_sources([skill])[0]
        assessments = assumptions["assessments"]
        rows, unavailable = [], []
        for artifact_id in assessments:
            artifact = self.load(artifact_id)
            if artifact["kind"] != "assessment" or artifact["payload"].get("subject") != subject:
                raise SkillGrowthError("decision basis needs assessments of the exact method bytes")
            dimensions = self._qualified_dimensions(skill, artifact["payload"])
            if not dimensions:
                unavailable.append(artifact_id)
            rows.append((artifact_id, dimensions))
        # An unselected valid counterexample still constrains the exact version.
        state = path_in(self.root, self.state_root)
        for path in sorted(state.glob("assessment-*.json")):
            if path.stem in assessments:
                continue
            artifact = self.load(path.stem)
            assessment = artifact["payload"]
            if assessment.get("subject") != subject or not any(
                    rating.get("score") == 0 for rating in assessment.get("dimensions", {}).values()):
                continue
            dimensions = self._qualified_dimensions(skill, assessment)
            zeroes = {name: [unit for unit in units if unit["score"] == 0] for name, units in dimensions.items()}
            rows.append((artifact["id"], zeroes))
        results = promotion_policy.evaluate(rows, scopes=assumptions["scope"], exclusions=assumptions["exclusions"],
            claims_benefit=assumptions["claims_benefit"],
            sources_current=assumptions["evidence_resolvable"] and not assumptions["stale_reasons"])
        return {"schema": "skill_promotion_proposal.v2", "subject": subject, "rubric": rubric_ref(),
                "policy": promotion_policy.policy_ref(), "basis": {**assumptions, "unqualified": unavailable}, **results}

    def propose_decision(self, *, skill: ExactSkill, assessments: list[str], scope_items: list[str], covered_scope: list[str] | None = None, uncovered_scope: list[str] | None = None, stale_reasons: list[str] | None = None, evidence_resolvable: bool = True, exclusions: list[str] | None = None, claims_benefit: bool = False) -> dict[str, Any]:
        """Record an immutable SDP-1 proposal. Coverage comes from resolved evidence."""
        if type(claims_benefit) is not bool or type(evidence_resolvable) is not bool:
            raise SkillGrowthError("decision applicability options must be booleans")
        assumptions = {"assessments": sorted(set(_strings(assessments, "assessments"))),
                       "scope": sorted(set(_strings(scope_items, "scope items", empty=True))),
                       "exclusions": sorted(set(_strings(exclusions or [], "exclusions", empty=True))),
                       "covered_scope_claimed": _strings(covered_scope or [], "claimed scope", empty=True),
                       "uncovered_scope": _strings(uncovered_scope or [], "uncovered scope", empty=True),
                       "stale_reasons": _strings(stale_reasons or [], "stale reasons", empty=True),
                       "claims_benefit": claims_benefit, "evidence_resolvable": evidence_resolvable}
        return self._save("decision-proposal", self._promotion_basis(skill, assumptions))

    def _current_promotion_basis(self, payload):
        skill = self.catalog.get(payload["subject"]["skill_id"])
        assumptions = {key: value for key, value in payload["basis"].items() if key != "unqualified"}
        return self._promotion_basis(skill, assumptions)

    def decide(self, *, proposal_id: str, decision_value: str, rationale: str, decided_by: dict[str, Any], decided_at: str, review_after: str | None = None, decision_id: str | None = None) -> dict[str, Any]:
        """Record a trusted human decision over the exact, still-current proposal."""
        proposal = self.load(proposal_id)
        payload = proposal["payload"]
        if proposal["kind"] != "decision-proposal" or payload.get("schema") != "skill_promotion_proposal.v2":
            raise SkillGrowthError("new decisions require a current SDP-1 proposal")
        if decision_value not in DECISIONS or DECISIONS.index(decision_value) < DECISIONS.index(payload["invariant_cap"]):
            raise SkillGrowthError(f"invariants cap this decision at {payload['invariant_cap']}")
        if decided_by.get("kind") != "human":
            raise SkillGrowthError("formal skill qualification requires a human decision")
        promotion_policy.decision_date(decided_at)
        if decision_value == "active" or review_after is not None:
            review_after = promotion_policy.review_date(decided_at, review_after)
        basis = {"operation": "skill_promotion_decision", "proposal_id": proposal_id,
                 "proposal_digest": proposal["payload_digest"], "decision": decision_value,
                 "rationale": _text(rationale, "rationale"), "decided_by": {
                     "kind": "human", "principal": _text(decided_by.get("principal"), "human principal"),
                 }, "decided_at": decided_at, "review_after": review_after}
        request = {"basis": basis, "request_digest": sha256_digest(basis)}
        if self._current_promotion_basis(payload) != payload:
            raise SkillGrowthError("skill decision basis changed; prepare a new proposal")
        authorization = self._authorize(request)
        if authorization["decision"] != "approve":
            raise SkillGrowthError("the trusted human decision did not approve this exact record")
        if self._current_promotion_basis(payload) != payload:
            raise SkillGrowthError("skill decision basis changed; prepare a new proposal")
        identifier = decision_id or "SD-" + request["request_digest"][:16]
        return self._save("decision", {**payload, **basis, "schema": "skill_promotion_decision.v2",
                                      "decision_id": identifier, "authorization": authorization})

    def read_decision(self, decision_id: str, *, today: date | None = None) -> dict[str, Any]:
        artifact = self.load(decision_id)
        if artifact["kind"] != "decision":
            raise SkillGrowthError("expected a skill decision")
        payload = artifact["payload"]
        effective = payload["decision"]
        reasons = []
        if effective == "active" and payload.get("schema") == "skill_promotion_decision.v2":
            proposal = current = None
            try:
                proposal = self.load(payload["proposal_id"])["payload"]
                current = self._current_promotion_basis(proposal)
            except (OSError, ValueError, KeyError, TypeError):
                pass
            if current is None or current != proposal:
                reasons.append("basis_changed")
            if promotion_policy.decision_date(payload["review_after"]) <= (today or date.today()):
                reasons.append("review_due")
            if reasons:
                effective = "suspended" if current and current["invariant_cap"] == "suspended" else "review_required"
        return {**artifact, "effective_decision": effective, "review_reasons": reasons}

    def _read_revalidation_file(self, reference: dict[str, str], expected_path: str) -> bytes:
        _exact_fields(reference, {"path", "digest"}, "revalidation evidence reference")
        if reference["path"] != expected_path:
            raise SkillGrowthError("revalidation evidence is outside its exact run path")
        data = read_bytes(self.root, expected_path)
        if digest_of_bytes(data) != reference["digest"]:
            raise SkillGrowthError("revalidation evidence bytes changed")
        return data

    def _verify_revalidation_files(self, proposal: dict[str, Any], result: dict[str, Any]) -> None:
        candidate = proposal["payload"]
        payload = result["payload"]
        run_dir = f"{self.state_root}/revalidation-runs/{payload['plan_digest']}"
        if read_json(self.root, f"{run_dir}/result.json") != {"id": result["id"]}:
            raise SkillGrowthError("revalidation run receipt changed")
        plan = json_loads(self._read_revalidation_file(payload.get("plan"), f"{run_dir}/plan.json"))
        baseline = candidate["target_source"]
        evidence_refs = [{"ref": item["ref"], "digest": item["digest"]} for item in candidate["evidence"]]
        if not isinstance(plan, dict) or not isinstance(baseline, dict) or (
            sha256_digest(plan) != payload["plan_digest"]
            or plan.get("baseline") != baseline or payload.get("baseline") != baseline
            or plan.get("request") != candidate["request"] or plan.get("evidence") != evidence_refs
            or payload.get("candidate_body_digest") != candidate["body_digest"]
        ):
            raise SkillGrowthError("revalidation plan no longer matches the exact candidate, baseline and evidence")
        if digest_of_bytes(read_bytes(self.root, f"{run_dir}/baseline.md")) != baseline["body_digest"]:
            raise SkillGrowthError("revalidation baseline bytes changed")

        cases = plan.get("cases")
        observations = payload.get("observations")
        if not isinstance(cases, list) or len(cases) < 2 or not isinstance(observations, list) or len(observations) != 2 * len(cases):
            raise SkillGrowthError("revalidation requires exact raw evidence for both arms of every case")
        for index, case in enumerate(cases):
            for offset, arm in enumerate(("baseline", "candidate")):
                observation = observations[2 * index + offset]
                if not isinstance(case, dict) or not isinstance(observation, dict) or (
                    observation.get("arm") != arm or observation.get("case_id") != case.get("id")
                    or observation.get("split") != case.get("split") or observation.get("status") != "completed"
                ):
                    raise SkillGrowthError("revalidation case observation changed")
                raw = json_loads(self._read_revalidation_file(observation.get("raw"), f"{run_dir}/case-{index}-{arm}-raw.json"))
                if not isinstance(raw, dict) or raw.get("status") != "completed":
                    raise SkillGrowthError("revalidation raw execution did not complete")

    def _revalidation_basis(self, proposal: dict[str, Any], revalidation_id: str | None) -> dict[str, str] | None:
        plan_digest = proposal["payload"].get("revalidation_plan_digest")
        if plan_digest is None:
            if revalidation_id is not None:
                raise SkillGrowthError("proposal has no bound revalidation plan")
            return None
        if revalidation_id is None:
            raise SkillGrowthError("proposal requires an exact passing revalidation")
        result = self.load(revalidation_id)
        payload = result["payload"]
        if result["kind"] != "revalidation" or not isinstance(payload, dict) or (
            payload.get("candidate_id") != proposal["id"]
            or payload.get("candidate_digest") != proposal["payload_digest"]
            or payload.get("plan_digest") != plan_digest
            or payload.get("disposition") != "request_review"
        ):
            raise SkillGrowthError("revalidation does not pass for this exact candidate and plan")
        self._verify_revalidation_files(proposal, result)
        return {"id": result["id"], "payload_digest": result["payload_digest"]}

    def _basis(self, proposal_id: str, *, require_evidence: bool = True, revalidation_id: str | None = None) -> dict[str, Any]:
        proposal = self.load(proposal_id)
        if proposal["kind"] not in {"candidate", "assessment"}:
            raise SkillGrowthError("review requires a candidate or assessment")
        payload = proposal["payload"]
        self._verify_evidence(payload["evidence"], required=require_evidence or "revalidation_plan_digest" in payload)
        if sha256_digest(_bundle(payload["evidence"])) != payload["evidence_digest"]:
            raise SkillGrowthError("evidence content changed")
        sources = payload.get("source_skills", [payload["subject"]] if "subject" in payload else [])
        for source in sources + ([payload["target_source"]] if payload.get("target_source") else []):
            if Catalog(self.root, source["scope"]).get(source["skill_id"]).as_dict() != source:
                raise SkillGrowthError("review basis source changed")
        if proposal["kind"] == "candidate":
            if payload["catalog_scope"] != self.catalog.scope or content_digest(payload["body"]) != payload["body_digest"]:
                raise SkillGrowthError("candidate scope/body changed")
            if not payload.get("target_source"):
                try:
                    self.catalog.get(payload["skill_id"])
                except KeyError:
                    pass
                else:
                    raise SkillGrowthError("new skill id appeared after proposal")
        basis = {"proposal_id": proposal_id, "proposal_digest": proposal["payload_digest"], "body_digest": payload.get("body_digest", payload.get("subject", {}).get("body_digest")), "evidence_digest": payload["evidence_digest"], "source_skills": sources, "target_source": payload.get("target_source"), "action": "adopt_trial" if proposal["kind"] == "candidate" else "review_assessment"}
        revalidation = self._revalidation_basis(proposal, revalidation_id)
        if revalidation is not None:
            basis["revalidation"] = revalidation
        return basis

    def _save_review_request(self, basis: dict[str, Any]) -> dict[str, Any]:
        return self._save("review-request", {"status": "pending_human", "basis": basis, "request_digest": sha256_digest(basis)})

    def request_review(self, proposal_id: str, *, revalidation_id: str | None = None) -> dict[str, Any]:
        basis = self._basis(proposal_id, require_evidence=False, revalidation_id=revalidation_id)
        return self._save_review_request(basis)

    def _authorize(self, request: dict[str, Any]) -> dict[str, Any]:
        if self.trusted_review is None:
            raise SkillGrowthError("trusted host human-review resolver required; model/local JSON cannot approve")
        authorization = self.trusted_review(json_loads(json_bytes(request)))
        _exact_fields(authorization, {"actor_kind", "decision", "decision_ref", "decision_digest", "request_digest"}, "trusted review result")
        if authorization["actor_kind"] != "human" or authorization["decision"] not in {"approve", "reject"} or authorization["request_digest"] != request["request_digest"]:
            raise SkillGrowthError("current exact human decision is missing or stale")
        _text(authorization["decision_ref"], "trusted decision reference")
        if not isinstance(authorization["decision_digest"], str) or not _HEX.fullmatch(authorization["decision_digest"]):
            raise SkillGrowthError("trusted decision requires exact digest")
        return json_loads(json_bytes(authorization))

    def review(self, proposal_id: str, *, revalidation_id: str | None = None) -> dict[str, Any]:
        request = self._save_review_request(self._basis(proposal_id, revalidation_id=revalidation_id))
        authorization = self._authorize(request["payload"])
        return self._save("review", {"status": "approved" if authorization["decision"] == "approve" else "rejected", "request": request["payload"], "authorization": authorization})

    def _discovery_projection(self, entry: dict[str, Any], body: str) -> tuple[str, bytes]:
        if entry.get("discovery_mode") == "inline":
            from .discovery import inline_projection

            return inline_projection(self.catalog.scope, entry, body)

        # Historical pointer entries can use a different management directory name.
        discovery = entry["discovery_entry"]
        name = require_id(entry.get("discovery_name", entry["skill_id"]))
        managed = (
            isinstance(discovery, str)
            and discovery.startswith("kernel-management/.agents/skills/")
            and discovery.endswith("/SKILL.md")
        )
        project = (
            self.catalog.scope == "project"
            and "discovery_name" in entry
            and discovery == f".agents/skills/{name}/SKILL.md"
        )
        if not (managed or project):
            raise SkillGrowthError("discovery path outside managed discovery owner")
        description = re.search(r"^description:\s*(.+)$", body, re.M).group(1)
        relative_source = Path(os.path.relpath(
            path_in(self.root, entry["source"]), path_in(self.root, discovery).parent
        )).as_posix()
        pointer = f'''---
name: {name}
description: {description}
metadata:
  skill-version: "{entry['version']}"
---

# Skill discovery entry

Scope: `{self.catalog.scope}`. Read the [exact trial method]({relative_source}) before use.

Status: `trial` / `not_validated`. This file only supplies discovery; it is not runtime authorization.
'''
        return discovery, pointer.encode("utf-8")

    def _adoption_targets(self, payload: dict[str, Any], candidate_id: str, review_id: str) -> tuple[dict[str, bytes], dict[str, Any], str]:
        registry = self.catalog.registry()
        for current in self.catalog.list():
            if current.skill_id != payload["skill_id"] and _method_key(current.body, payload["scope"]) == _method_key(payload["body"], payload["scope"]):
                raise SkillGrowthError("method became a duplicate after proposal")
        source = f"{self.catalog.base}/{payload['skill_id']}/SKILL.md"
        assessment_path = f"{self.catalog.base}/assessments/registry.json"
        discovery = f"kernel-management/.agents/skills/{self.catalog.scope}-{payload['skill_id']}/SKILL.md"
        old_entry = next((s for s in registry["skills"] if s["skill_id"] == payload["skill_id"]), {})
        assessment_path = old_entry.get("version_records", assessment_path)
        discovery = old_entry.get("discovery_entry", discovery)
        if assessment_path != f"{self.catalog.base}/assessments/registry.json":
            raise SkillGrowthError("assessment registry outside scoped owner")
        entry = {**old_entry, "skill_id": payload["skill_id"], "version": payload["version"], "source": source, "body_digest": payload["body_digest"], "status": "trial", "validation_status": "not_validated", "scope": payload["scope"], "review_ref": review_id, "candidate_ref": candidate_id, "version_records": assessment_path, "discovery_entry": discovery, "sync_status": "synced"}
        if old_entry:
            entry["previous_source"] = old_entry
        target = json_loads(json_bytes(registry))
        target["skills"] = [entry if item["skill_id"] == payload["skill_id"] else item for item in target["skills"]]
        if not old_entry:
            target["skills"].append(entry)
        self.catalog.validate_registry(target)
        assessment_file = path_in(self.root, assessment_path)
        assessments = read_json(self.root, assessment_path) if assessment_file.exists() else {"schema_version": "1.0.0", "library_scope": self.catalog.scope, "skills": []}
        if not isinstance(assessments, dict) or not isinstance(assessments.get("skills"), list):
            raise SkillGrowthError("invalid assessment registry")
        assessment_target = json_loads(json_bytes(assessments))
        methods = assessment_target["skills"]
        method = next((s for s in methods if s["skill_id"] == payload["skill_id"]), None)
        if method is None:
            method = {"skill_id": payload["skill_id"], "library_scope": self.catalog.scope, "versions": []}
            methods.append(method)
        if any(v["version"] == payload["version"] for v in method["versions"]):
            raise SkillGrowthError("assessment version already exists; history cannot be replaced")
        method.update({"path": source, "current_version": payload["version"], "discovery_entry": discovery})
        method["versions"].append({"version": payload["version"], "status": "trial", "validation_status": "not_validated", "body_digest": payload["body_digest"], "source": source, "scope": payload["scope"], "review_refs": [f"{self.state_root}/{review_id}.json"], "evidence_refs": [{"ref": e["ref"], "digest": e["digest"]} for e in payload["evidence"]]})
        discovery, discovery_body = self._discovery_projection(entry, payload["body"])
        self.catalog.check_discovery_destination(discovery)
        files = {source: payload["body"].encode("utf-8"), self.catalog.registry_path: json_bytes(target), assessment_path: json_bytes(assessment_target), discovery: discovery_body}
        return files, target, source

    def _finish_adoption(self, intent: dict[str, Any], candidate: dict[str, Any], review_id: str, receipt_path: str) -> dict[str, Any]:
        payload = candidate["payload"]
        for relative, change in intent["files"].items():
            current_path = path_in(self.root, relative)
            current = read_bytes(self.root, relative) if current_path.exists() else None
            desired = change["new"].encode("utf-8")
            before = None if change["old"] is None else change["old"].encode("utf-8")
            if current not in (before, desired):
                raise SkillGrowthError("adoption target changed; explicit reconciliation required")
        # The pending marker makes workflow Catalog readers fail closed until all
        # projections are synchronized. External editors must honor the same marker.
        for relative, change in intent["files"].items():
            desired = change["new"].encode("utf-8")
            if change["old"] is not None:
                immutable_write(self.root, f"{self.state_root}/catalog-history/{content_digest(change['old'])}.txt", change["old"].encode("utf-8"))
            if not path_in(self.root, relative).exists():
                immutable_write(self.root, relative, desired)
            elif read_bytes(self.root, relative) != desired:
                replace_registry(self.root, relative, desired)
        pending = path_in(self.root, f"{self.catalog.base}/.skill-growth-pending.json")
        if pending.exists():
            pending.unlink()
        current = self.catalog.get(payload["skill_id"])
        if current.body_digest != payload["body_digest"]:
            raise SkillGrowthError("adopted source differs from exact reviewed body")
        result = {"status": "trial", "validation_status": "not_validated", "sync_status": "synced", "candidate_id": candidate["id"], "review_id": review_id, "adopted": current.as_dict(), "projection_digests": {p: content_digest(v["new"]) for p, v in intent["files"].items()}}
        immutable_write(self.root, receipt_path, json_bytes(result))
        return result

    def adopt(self, candidate_id: str, review_id: str) -> dict[str, Any]:
        candidate = self.load(candidate_id)
        review = self.load(review_id)
        if candidate["kind"] != "candidate" or review["kind"] != "review" or review["payload"]["status"] != "approved":
            raise SkillGrowthError("adoption needs a candidate and approved exact review")
        request = review["payload"]["request"]
        if request["basis"]["proposal_id"] != candidate_id or self._authorize(request) != review["payload"]["authorization"]:
            raise SkillGrowthError("review decision changed or belongs to another proposal")
        revalidation = request["basis"].get("revalidation")
        revalidation_id = revalidation["id"] if revalidation is not None else None
        payload = candidate["payload"]
        self._verify_evidence(payload["evidence"], required=True)
        if payload["duplicate_existing"] is not None:
            raise SkillGrowthError("method duplicates an existing catalog skill")
        adoption_key = sha256_digest({"candidate_id": candidate_id, "review_id": review_id})
        receipt_path = f"{self.state_root}/adoptions/{adoption_key}.json"
        intent_path = f"{self.state_root}/adoptions/{adoption_key}.intent.json"
        pending_relative = f"{self.catalog.base}/.skill-growth-pending.json"
        with catalog_lock(self.root, f"{self.catalog.base}/.skill-growth.lock"):
            recovering = path_in(self.root, intent_path).exists()
            receipt_exists = path_in(self.root, receipt_path).exists()
            if recovering or receipt_exists:
                if self._revalidation_basis(candidate, revalidation_id) != revalidation:
                    raise SkillGrowthError("reviewed revalidation changed")
            for source_skill in payload["source_skills"]:
                # Allow only this internally locked recovery to inspect its own
                # pending projection. Ordinary Catalog reads still fail closed.
                if source_skill == payload.get("target_source") and recovering:
                    continue
                exact = Catalog(self.root, source_skill["scope"]).get(source_skill["skill_id"], _allow_pending=recovering and source_skill["scope"] == self.catalog.scope)
                if exact.as_dict() != source_skill:
                    raise SkillGrowthError("adoption dependency changed")
            if receipt_exists:
                previous = read_json(self.root, receipt_path)
                if self.catalog.get(payload["skill_id"]).as_dict() != previous["adopted"] or any(content_digest(read_bytes(self.root, p).decode("utf-8")) != digest for p, digest in previous["projection_digests"].items()):
                    raise SkillGrowthError("adopted source/projections changed; cannot reuse receipt")
                return previous
            if path_in(self.root, intent_path).exists():
                intent = read_json(self.root, intent_path)
                if path_in(self.root, pending_relative).exists():
                    pending = read_json(self.root, pending_relative)
                    if pending != {"adoption_key": adoption_key, "intent": intent_path, "intent_digest": sha256_digest(intent)}:
                        raise SkillGrowthError("interrupted intent content changed")
                if sha256_digest(intent["basis"]) != request["request_digest"] or intent["basis"] != request["basis"]:
                    raise SkillGrowthError("interrupted intent differs from exact human review")
                for relative in intent["files"]:
                    self.catalog.check_discovery_destination(relative)
                immutable_write(self.root, pending_relative, json_bytes({"adoption_key": adoption_key, "intent": intent_path, "intent_digest": sha256_digest(intent)}))
                immutable_write(self.root, intent["snapshot"], payload["body"].encode("utf-8"))
                return self._finish_adoption(intent, candidate, review_id, receipt_path)
            basis = self._basis(candidate_id, revalidation_id=revalidation_id)
            if basis != request["basis"] or sha256_digest(basis) != request["request_digest"]:
                raise SkillGrowthError("review basis changed")
            files, target, source = self._adoption_targets(payload, candidate_id, review_id)
            changes = {p: {"old": read_bytes(self.root, p).decode("utf-8") if path_in(self.root, p).exists() else None, "new": data.decode("utf-8")} for p, data in files.items()}
            snapshot = f"{self.catalog.base}/{payload['skill_id']}/versions/{payload['version']}/SKILL.md"
            if payload.get("target_source"):
                old = payload["target_source"]
                immutable_write(self.root, f"{self.catalog.base}/{old['skill_id']}/versions/{old['version']}/SKILL.md", read_bytes(self.root, old["source"]))
            intent = {"candidate_id": candidate_id, "review_id": review_id, "basis": basis, "source": source, "snapshot": snapshot, "files": changes}
            immutable_write(self.root, intent_path, json_bytes(intent))
            immutable_write(self.root, pending_relative, json_bytes({"adoption_key": adoption_key, "intent": intent_path, "intent_digest": sha256_digest(intent)}))
            immutable_write(self.root, snapshot, payload["body"].encode("utf-8"))
            return self._finish_adoption(intent, candidate, review_id, receipt_path)
