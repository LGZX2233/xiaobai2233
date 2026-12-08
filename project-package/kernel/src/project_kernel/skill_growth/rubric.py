"""Versioned rubric for skill reuse assessment.

The rubric is data, not prose: the digest of this canonical mapping is what an
assessment binds to, so a score can always be traced to the anchors that
produced it. Changing any anchor changes the digest and therefore the version
that new assessments must cite.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any

RUBRIC_ID = "skill-reuse-rubric"
RUBRIC_VERSION = "2.0.0"
DIMENSIONS = ("correctness", "applicability", "reuse_benefit", "maintainability")
NULL_REASONS = (
    "not_observed",
    "no_control",
    "unsettled_outcome",
    "conflicting_evidence",
    "out_of_scope",
    "insufficient_independence",
    "not_recorded",
)
FAILURE_CLASSES = ("method_defect", "scope_mismatch", "stale_assumption", "caller_misuse", "none")
ATTRIBUTIONS = ("method", "caller", "environment", "unknown")

RUBRIC: dict[str, Any] = {
    "id": RUBRIC_ID,
    "version": RUBRIC_VERSION,
    "unit": "one exact skill version, one request, one observation scope",
    "dimensions": {
        "correctness": {
            "0": "方法导致实质错误或违反已确认要求",
            "1": "结果可用，但需要带证据的局部纠正",
            "2": "观察范围内结果符合要求且无需实质纠正",
            "checks_for_2": ["settled_outcome"],
        },
        "applicability": {
            "0": "声称适用但关键前提不成立，或选错方法",
            "1": "适用条件有歧义，需要额外判断",
            "2": "记录的适用条件明确覆盖本次场景",
            "checks_for_2": ["same_request_use"],
        },
        "reuse_benefit": {
            "0": "相较对照增加工作或没有预期收益",
            "1": "有局部收益，但仍需明显人工补充",
            "2": "有证据显示减少重复工作、错误或读者理解负担",
            "checks_for_1": ["comparison_present"],
            "checks_for_2": ["comparison_present", "delta_beyond_noise", "replication_2"],
        },
        "maintainability": {
            "0": "内容过重、过时或维护成本使本次使用难以继续",
            "1": "有可识别的维护或阅读成本，仍可使用",
            "2": "本次可用内容精简、容易维护和读取",
            "checks_for_2": ["reader_confirmed"],
        },
    },
    "rules": [
        "null keeps its reason; a null without a reason is not a judgement",
        "any 2 names at least one limitation",
        "any 0 names a failure class and who it is attributable to",
        "no total, average, weight or user ability score",
        "scores never route execution, grant permission or accept delivery",
    ],
    "null_reasons": list(NULL_REASONS),
}


def canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def rubric_digest() -> str:
    return hashlib.sha256(canonical(RUBRIC).encode("utf-8")).hexdigest()


def rubric_ref() -> dict[str, str]:
    return {"id": RUBRIC_ID, "version": RUBRIC_VERSION, "digest": rubric_digest()}


def checks_for(dimension: str, score: int) -> list[str]:
    """Machine-checkable preconditions the rubric requires for this score."""
    if score not in (0, 1, 2):
        raise ValueError("score must be 0, 1 or 2")
    entry = RUBRIC["dimensions"][dimension]
    if score < 2:
        return list(entry.get(f"checks_for_{score}", []))
    return list(entry.get("checks_for_2", []))
