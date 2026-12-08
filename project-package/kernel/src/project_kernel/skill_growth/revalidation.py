"""Host-invoked, isolated comparisons before an H5 candidate enters review."""

from __future__ import annotations

from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from typing import Any, Callable

from ..contracts.digest import digest_of_bytes, sha256_digest
from ..contracts.json_value import validate_json_value
from .safe_io import (
    SkillGrowthError,
    catalog_lock,
    immutable_write,
    json_bytes,
    json_loads,
    path_in,
    read_json,
)
from .workflow import Evidence, ProposalProvider, Workflow, _bundle, _exact_fields, _text

_USAGE = {"tokens", "cost", "rework"}
_MAX_CASES = 50
_MAX_NUMBER = 2**53 - 1
_MAX_STAGE_USAGE = _MAX_NUMBER // (1 + 4 * _MAX_CASES)
_CASE = {"id", "split", "input", "fixture", "assertions"}
_BUDGET = {
    "max_total_tokens",
    "max_total_seconds",
    "max_candidate_extra_tokens",
    "min_token_savings",
}
_SETTLED = {"succeeded", "failed", "completed", "cancelled", "partial"}
_CONDITIONS = {"model", "parameters", "tools", "permissions", "data", "checker"}


def _copy(value: Any) -> Any:
    validate_json_value(value)
    return json_loads(json_bytes(value))


def _nonnegative(
    value: Any, label: str, *, integer: bool = False, limit: int = _MAX_NUMBER
) -> None:
    valid_type = type(value) is int if integer else type(value) in (int, float)
    if not valid_type or not 0 <= value <= limit:
        raise SkillGrowthError(
            f"{label} must be a nonnegative bounded {'integer' if integer else 'number'}"
        )


def _usage(value: Any, currency: str | None) -> dict[str, Any]:
    if value is None:
        return {key: None for key in _USAGE}
    data = _exact_fields(value, _USAGE, "usage")
    for key, amount in data.items():
        if amount is not None:
            _nonnegative(amount, f"usage {key}", integer=key != "cost", limit=_MAX_STAGE_USAGE)
    if data["cost"] is not None and currency is None:
        raise SkillGrowthError("monetary usage requires a shared currency")
    return dict(data)


def _conditions(conditions: Any) -> dict[str, Any]:
    if not isinstance(conditions, dict) or not _CONDITIONS <= set(conditions):
        raise SkillGrowthError(
            "conditions must pin model, parameters, tools, permissions, data and checker"
        )
    if conditions.get("currency") is not None:
        _text(conditions["currency"], "currency")
    return _copy(conditions)


def _cases(cases: Any) -> list[dict[str, Any]]:
    if not isinstance(cases, list) or not 2 <= len(cases) <= _MAX_CASES:
        raise SkillGrowthError("revalidation requires between 2 and 50 paired cases")
    pinned = _copy(cases)
    case_ids: set[str] = set()
    splits: set[str] = set()
    split_fixtures: dict[str, set[str]] = {"normal": set(), "holdout": set()}
    for case in pinned:
        _exact_fields(case, _CASE, "case")
        case_id = _text(case["id"], "case id")
        if case_id in case_ids or case["split"] not in ("normal", "holdout"):
            raise SkillGrowthError("case ids must be unique and split must be normal or holdout")
        case_ids.add(case_id)
        splits.add(case["split"])
        split_fixtures[case["split"]].add(sha256_digest([case["input"], case["fixture"]]))
        assertions = case["assertions"]
        if not isinstance(assertions, list) or not 1 <= len(assertions) <= 100:
            raise SkillGrowthError("each case requires bounded, nonempty independent assertions")
        ids = {_text(item, "assertion id") for item in assertions}
        if len(ids) != len(assertions):
            raise SkillGrowthError("duplicate assertion id")
    if splits != {"normal", "holdout"}:
        raise SkillGrowthError("revalidation needs both normal and held-out cases")
    if split_fixtures["normal"] & split_fixtures["holdout"]:
        raise SkillGrowthError("a held-out case duplicates a normal scenario")
    return sorted(pinned, key=lambda case: case["split"] == "holdout")


def _budget(budget: Any) -> dict[str, Any]:
    data = _exact_fields(budget, _BUDGET, "budget")
    for key, amount in data.items():
        _nonnegative(amount, key, integer=key != "max_total_seconds")
    if not all(
        data[key] > 0 for key in ("max_total_tokens", "max_total_seconds", "min_token_savings")
    ):
        raise SkillGrowthError("total ceilings and minimum token savings must be positive")
    return dict(data)


def _totals(stages: list[dict[str, Any]]) -> dict[str, Any]:
    total: dict[str, Any] = {}
    for key in sorted(_USAGE):
        amounts = [stage[key] for stage in stages]
        total[key] = sum(amounts) if all(amount is not None for amount in amounts) else None
    return total


class Revalidation:
    """Run a precommitted plan in a trusted host on resettable fixtures.

    The executor applies only the supplied method in its fresh workdir and
    returns raw output, receipts and usage. The independent checker receives
    detached JSON containing those outputs and the pinned assertions. The host
    must enforce isolation, callback deadlines and the truth of its conditions
    and telemetry. An interrupted plan is retained for inspection and cannot
    dispatch again automatically. A completed plan only reuses its saved result.
    """

    def __init__(self, workflow: Workflow):
        self.workflow = workflow

    def _write(self, path: str, value: Any) -> dict[str, str]:
        encoded = json_bytes(value)
        immutable_write(self.workflow.root, path, encoded)
        return {"path": path, "digest": digest_of_bytes(encoded)}

    def _finished(self, result: dict[str, Any]) -> dict[str, Any]:
        payload = result["payload"]
        request_id = None
        if payload["disposition"] == "request_review":
            review = self.workflow.request_review(
                payload["candidate_id"], revalidation_id=result["id"]
            )
            request_id = review["id"]
        return {**result, "review_request_id": request_id}

    def run(
        self,
        *,
        skill_id: str,
        request: str,
        evidence: list[Evidence | dict[str, Any]],
        provider: ProposalProvider,
        conditions: dict[str, Any],
        cases: list[dict[str, Any]],
        budget: dict[str, Any],
        execute: Callable[[dict[str, Any], dict[str, Any], str, Path], dict[str, Any]],
        check: Callable[[dict[str, Any], dict[str, Any]], dict[str, Any]],
        proposal_usage: dict[str, Any] | Callable[[], dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        started = monotonic()
        workflow = self.workflow
        baseline = workflow.catalog.get(skill_id)
        bundle = _bundle(evidence)
        for item in bundle:
            content = item["content"]
            if (
                not isinstance(content, dict)
                or not isinstance(content.get("status"), str)
                or content["status"] not in _SETTLED
            ):
                raise SkillGrowthError("H5 generation requires settled source evidence")
            for key in ("request_id", "attempt_id"):
                identity = _text(content.get(key), f"evidence {key}")
                ref = item["ref"]
                if isinstance(ref, dict) and key in ref and ref[key] != identity:
                    raise SkillGrowthError(f"settled evidence {key} differs from its reference")
            if content.get("effect_state", "none") not in ("applied", "absent", "none"):
                raise SkillGrowthError("source evidence has an unresolved effect")
        if not callable(execute) or not callable(check) or execute is check:
            raise SkillGrowthError(
                "trusted executor and independent checker callbacks are required"
            )
        plan = {
            "schema_version": 1,
            "baseline": baseline.as_dict(),
            "request": _text(request, "request"),
            "evidence": [{"ref": item["ref"], "digest": item["digest"]} for item in bundle],
            "conditions": _conditions(conditions),
            "cases": _cases(cases),
            "budget": _budget(budget),
        }
        plan_digest = sha256_digest(plan)
        run_dir = f"{workflow.state_root}/revalidation-runs/{plan_digest}"
        plan_ref = self._write(f"{run_dir}/plan.json", plan)
        immutable_write(workflow.root, f"{run_dir}/baseline.md", baseline.body.encode("utf-8"))
        with catalog_lock(workflow.root, f"{run_dir}/run.lock"):
            result_path = f"{run_dir}/result.json"
            if path_in(workflow.root, result_path).exists():
                receipt = read_json(workflow.root, result_path)
                result = workflow.load(receipt["id"])
                if (
                    result["kind"] != "revalidation"
                    or result["payload"]["plan_digest"] != plan_digest
                ):
                    raise SkillGrowthError("saved result does not belong to the exact plan")
                return self._finished(result)
            marker = f"{run_dir}/started.json"
            if path_in(workflow.root, marker).exists():
                raise SkillGrowthError(
                    f"revalidation {plan_digest} previously started without a saved result; reconcile before any new attempt"
                )
            if monotonic() - started >= plan["budget"]["max_total_seconds"]:
                raise SkillGrowthError(
                    f"revalidation {plan_digest} exhausted its time budget before drafting"
                )
            self._write(marker, {"plan_digest": plan_digest})
            proposal_started = monotonic()
            try:
                candidate = workflow.draft_candidate(
                    request,
                    bundle,
                    provider,
                    source_skills=[baseline],
                    revalidation_plan_digest=plan_digest,
                )
            except Exception as exc:
                self._write(
                    f"{run_dir}/proposal-error.json",
                    {
                        "error_type": type(exc).__name__,
                        "wall_seconds": monotonic() - proposal_started,
                    },
                )
                raise
            currency = plan["conditions"].get("currency")
            try:
                proposal = _usage(
                    proposal_usage() if callable(proposal_usage) else proposal_usage, currency
                )
            except Exception:
                proposal = _usage(None, currency)
            proposal["wall_seconds"] = monotonic() - proposal_started
            result = self._compare(
                plan,
                plan_digest,
                plan_ref,
                bundle,
                baseline.body,
                candidate,
                run_dir,
                proposal,
                started,
                execute,
                check,
            )
            self._write(result_path, {"id": result["id"]})
            return self._finished(result)

    def _observe(self, case, conditions, body, path, execute, check, allow_check):
        currency = conditions.get("currency")
        began = monotonic()
        execution_error = None
        reported = None
        scratch = path_in(self.workflow.root, ".validation-tmp/skill-revalidation")
        scratch.mkdir(parents=True, exist_ok=True)
        try:
            with TemporaryDirectory(dir=scratch, prefix="arm-") as directory:
                reported = _copy(execute(_copy(case), _copy(conditions), body, Path(directory)))
                _exact_fields(reported, {"status", "output", "usage"}, "execution result")
                if reported["status"] not in ("completed", "failed", "unknown"):
                    raise SkillGrowthError("execution status must be completed, failed or unknown")
                usage = _usage(reported["usage"], currency)
                status = reported["status"]
        except Exception as exc:
            execution_error = type(exc).__name__
            usage = _usage(None, currency)
            status = "unknown"
        raw = (
            reported
            if reported is not None
            else {"status": status, "output": None, "usage": dict(usage)}
        )
        usage["wall_seconds"] = monotonic() - began
        raw_ref = self._write(f"{path}-raw.json", raw)
        result = {
            "status": status,
            "raw": raw_ref,
            "execute": usage,
            "checks": None,
            "check": None,
            "error_type": execution_error,
        }
        if status == "unknown" or usage["tokens"] is None or not allow_check(usage):
            return result
        began = monotonic()
        try:
            checked = _exact_fields(
                _copy(check(_copy(case), _copy(raw))), {"checks", "usage"}, "check result"
            )
            checks = _exact_fields(checked["checks"], set(case["assertions"]), "checks")
            if any(value is not None and type(value) is not bool for value in checks.values()):
                raise SkillGrowthError("assertion results must be boolean or unknown")
            check_usage = _usage(checked["usage"], currency)
        except Exception as exc:
            result["error_type"] = type(exc).__name__
            check_usage, checks = _usage(None, currency), None
        check_usage["wall_seconds"] = monotonic() - began
        result.update(checks=checks, check=check_usage)
        return result

    def _compare(
        self,
        plan,
        plan_digest,
        plan_ref,
        bundle,
        baseline_body,
        candidate,
        run_dir,
        proposal,
        started,
        execute,
        check,
    ):
        workflow = self.workflow
        payload = candidate["payload"]
        budget = plan["budget"]
        observations: list[dict[str, Any]] = []
        reasons: list[str] = []
        stages = [proposal]
        arms: dict[str, list[dict[str, Any]]] = {"baseline": [], "candidate": []}

        def budget_exhausted(
            *, before_dispatch: bool = False, next_usage: dict[str, Any] | None = None
        ) -> bool:
            tokens = _totals(stages + ([next_usage] if next_usage is not None else []))["tokens"]
            seconds = monotonic() - started
            if before_dispatch:
                return (
                    tokens is not None and tokens >= budget["max_total_tokens"]
                ) or seconds >= budget["max_total_seconds"]
            return (tokens is not None and tokens > budget["max_total_tokens"]) or seconds > budget[
                "max_total_seconds"
            ]

        if (
            payload["target_source"] != plan["baseline"]
            or payload["duplicate_existing"] is not None
        ):
            reasons.append("candidate_is_not_a_distinct_revision_of_baseline")
        if proposal["tokens"] is None:
            reasons.append("missing_proposal_usage")
        if not reasons:
            for index, case in enumerate(plan["cases"]):
                for arm, body in (("baseline", baseline_body), ("candidate", payload["body"])):
                    if budget_exhausted(before_dispatch=True):
                        reasons.append("trial_budget_exhausted")
                        break
                    path = f"{run_dir}/case-{index}-{arm}"
                    result = self._observe(
                        case,
                        plan["conditions"],
                        body,
                        path,
                        execute,
                        check,
                        lambda usage: not budget_exhausted(before_dispatch=True, next_usage=usage),
                    )
                    result.update(case_id=case["id"], split=case["split"], arm=arm)
                    self._write(f"{path}.json", result)
                    observations.append(result)
                    for stage in (result["execute"], result["check"]):
                        if stage is not None:
                            stages.append(stage)
                            arms[arm].append(stage)
                    if result["status"] == "unknown":
                        reasons.append("execution_effect_unknown")
                        break
                    if budget_exhausted(before_dispatch=result["check"] is None):
                        reasons.append("trial_budget_exhausted")
                        break
                    if result["checks"] is None or _totals(stages)["tokens"] is None:
                        reasons.append("missing_check_or_usage")
                        break
                if reasons:
                    break

        fixes = 0
        complete = len(observations) == 2 * len(plan["cases"]) and not reasons
        arm_totals = {
            arm: {
                **(_totals(items) if items else _usage(None, None)),
                "wall_seconds": sum(item["wall_seconds"] for item in items) if items else None,
            }
            for arm, items in arms.items()
        }
        total = _totals(stages)
        if complete:
            for control, treatment in zip(observations[::2], observations[1::2], strict=True):
                if control["status"] != "completed" or None in control["checks"].values():
                    reasons.append("baseline_result_inconclusive")
                if treatment["status"] != "completed" or any(
                    value is not True for value in treatment["checks"].values()
                ):
                    reasons.append("candidate_failed_required_assertion")
                fixes += sum(
                    value is False and treatment["checks"][key] is True
                    for key, value in control["checks"].items()
                )
            extra_tokens = arm_totals["candidate"]["tokens"] - arm_totals["baseline"]["tokens"]
            if extra_tokens > budget["max_candidate_extra_tokens"]:
                reasons.append("candidate_token_ceiling_exceeded")
            if fixes == 0 and -extra_tokens < budget["min_token_savings"]:
                reasons.append("no_measured_improvement")
        try:
            if workflow.catalog.get(plan["baseline"]["skill_id"]).as_dict() != plan["baseline"]:
                raise SkillGrowthError("baseline changed")
            workflow._verify_evidence(bundle, required=True)
            if workflow.load(candidate["id"])["payload_digest"] != candidate["payload_digest"]:
                raise SkillGrowthError("candidate changed")
        except Exception:
            reasons.append("source_drift_or_unavailable")
        seconds = monotonic() - started
        if seconds > budget["max_total_seconds"]:
            reasons.append("trial_budget_exhausted")
        return workflow._save(
            "revalidation",
            {
                "schema_version": 1,
                "candidate_id": candidate["id"],
                "candidate_digest": candidate["payload_digest"],
                "plan_digest": plan_digest,
                "plan": plan_ref,
                "baseline": plan["baseline"],
                "candidate_body_digest": payload["body_digest"],
                "observations": observations,
                "disposition": "request_review" if complete and not reasons else "keep_baseline",
                "reasons": sorted(set(reasons)),
                "fixed_assertions": fixes,
                "totals": {
                    "trial": {**total, "wall_seconds": seconds},
                    "complete": complete,
                    "scope": "observed_stages",
                    "currency": plan["conditions"].get("currency"),
                    "proposal": proposal,
                    "arms": arm_totals,
                    "human_review": {**_usage(None, None), "wall_seconds": None},
                },
            },
        )
