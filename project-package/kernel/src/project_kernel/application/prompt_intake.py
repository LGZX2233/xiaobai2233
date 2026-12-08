"""Deterministic prompt intake: the kernel's own structured reading of a task prompt.

This is the first, deliberately small "same-prompt self-analysis" mechanism the
2026-11-01/02 review asked for. It is **not** an LLM: the trusted host hands the
same task text to the kernel, and this service persists

* an ``observation`` record containing the raw prompt + byte digest, then
* a ``requirement`` record with extracted goals/constraints/acceptance/notes,
  explicit line spans and source provenance, and

so a role context can be assembled from kernel-generated facts instead of
host-handwritten facts seeded before the run. Anything the deterministic
extractor cannot classify stays in ``unknowns`` rather than being guessed.

Boundary: the kernel still owns no model loop/provider. A host that wants
semantic (LLM) analysis must supply its own analyzer; this module is the
contract-shaped deterministic slice that can be tested and audited today.
"""

from __future__ import annotations

import hashlib
import re
from typing import Any, Mapping

from ..contracts import ObjectRef, sha256_digest
from ..contracts.dto import CommandContext

OBJECT_TYPE = "semantic_record"
PROMPT_RECORD_PREFIX = "prompt-"
FACTS_RECORD_PREFIX = "prompt-facts-"
EXTRACTOR = "prompt-intake.v1"

_HEADINGS = {
    "goal": {"goal", "goals", "objective", "objectives", "目标", "目的"},
    "constraint": {"constraint", "constraints", "rules", "limits", "constraints:", "约束", "限制", "要求"},
    "acceptance": {"acceptance", "acceptance criteria", "verification", "tests", "验收", "验证", "测试"},
    "deliverable": {"deliverable", "deliverables", "outputs", "交付", "产物"},
    "note": {"notes", "context", "background", "备注", "背景", "说明"},
}
_BULLET = re.compile(r"^\s*(?:[-*•]|\d+[.)])\s+(.*\S)\s*$")
_HEADING = re.compile(r"^\s*(?:#{1,6}\s*)?([^:#：]{1,40})\s*[:：]?\s*$")
_CONSTRAINT_HINTS = re.compile(
    r"(must not|mustn't|do not|don't|never|only|no third|without|forbidden|prohibit|"
    r"不得|禁止|只能|仅|不要|必须不|不允许|无需|免安装|no external|stdlib)",
    re.IGNORECASE,
)
_ACCEPTANCE_HINTS = re.compile(
    r"(accept|verify|verif|test|pass|check|assert|验收|验证|测试|通过|检查)", re.IGNORECASE
)
_GOAL_HINTS = re.compile(
    r"(implement|add|fix|support|build|create|refactor|migrate|expose|return|write|"
    r"实现|新增|修复|支持|构建|重构|迁移|暴露|返回|编写)",
    re.IGNORECASE,
)
_UNKNOWN_HINTS = re.compile(
    r"(\?|tbd|todo|unknown|uncertain|open question|待定|不确定|未定|待确认)", re.IGNORECASE
)


def _digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _canonical(text: str) -> str:
    return text.replace("\r\n", "\n").replace("\r", "\n")


def analyze_prompt(prompt: str) -> dict[str, Any]:
    """Extract structured task facts deterministically; never invents facts."""
    if not isinstance(prompt, str) or not prompt.strip():
        raise ValueError("prompt must be non-empty text")
    text = _canonical(prompt)
    lines = text.split("\n")
    digest = _digest(text)
    title = next((line.strip().lstrip("#").strip() for line in lines if line.strip()), "")[:160]
    facts: dict[str, list[dict[str, Any]]] = {
        "goals": [], "constraints": [], "acceptance": [], "deliverables": [], "notes": [],
    }
    unknowns: list[str] = []
    current = "note"
    for index, line in enumerate(lines, start=1):
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith("#") or _HEADING.match(stripped) and len(stripped) <= 40 and " " not in stripped.rstrip(":"):
            candidate = _HEADING.match(stripped)
            label = (candidate.group(1) if candidate else "").strip().lower().rstrip(":")
            for section, names in _HEADINGS.items():
                if label in names:
                    current = "note" if section == "note" else section
                    break
            continue
        bullet = _BULLET.match(line)
        body = bullet.group(1) if bullet else stripped
        if not bullet and len(stripped) > 240:
            # long prose line: keep as note, do not pretend it is a task fact
            facts["notes"].append({"text": body[:240], "line_start": index, "line_end": index})
            continue
        if _UNKNOWN_HINTS.search(body):
            unknowns.append(body[:240])
            continue
        if current == "goal":
            bucket = "goals"
        elif current == "constraint":
            bucket = "constraints"
        elif current == "acceptance":
            bucket = "acceptance"
        elif current == "deliverable":
            bucket = "deliverables"
        elif _CONSTRAINT_HINTS.search(body):
            bucket = "constraints"
        elif _ACCEPTANCE_HINTS.search(body) and re.search(r"(test|验收|验证|通过|pass)", body, re.I):
            bucket = "acceptance"
        elif _GOAL_HINTS.search(body):
            bucket = "goals"
        else:
            bucket = "notes"
        line_end = index
        facts[bucket].append({
            "text": body[:240],
            "line_start": index,
            "line_end": line_end,
            "excerpt_sha256": _digest(body),
        })
    counts = {key: len(value) for key, value in facts.items()}
    digest_payload = {
        "prompt_sha256": digest,
        "extractor": EXTRACTOR,
        "title": title,
        "counts": counts,
        "unknowns": sorted(unknowns),
    }
    return {
        "schema": "prompt-intake/1",
        "extractor": EXTRACTOR,
        "prompt_sha256": digest,
        "prompt_bytes": len(text.encode("utf-8")),
        "line_count": len(lines),
        "title": title,
        "facts": facts,
        "counts": counts,
        "unknowns": sorted(unknowns),
        "digest": _digest(__import__("json").dumps(digest_payload, ensure_ascii=False, sort_keys=True)),
    }


def _exact(store, ref: ObjectRef) -> dict[str, Any]:
    row = store.get_revision(ref)
    return {**ref.to_dict(), "digest": row["digest"]}


class PromptIntakeService:
    """Persist prompt + extracted facts as semantic records with exact provenance."""

    def __init__(self, store):
        from .semantic_records.service import SemanticRecordService

        self.store = store
        self.records = SemanticRecordService(store)

    def _put_new(self, ctx, record_id, payload):
        head = self.store.get_head(OBJECT_TYPE, record_id, "current")
        if head is not None:
            ref = ObjectRef(self.store.project_id, OBJECT_TYPE, record_id, head["revision_id"])
            return {"object_ref": _exact(self.store, ref), "head_version": str(head["head_version"]), "existing": True}
        receipt = self.records.put(ctx, record_id, payload, expected_head_version="0")
        if receipt.status != "accepted":
            raise RuntimeError(f"prompt intake record rejected: {receipt.to_dict()}")
        ref = _exact(self.store, receipt.object_refs[0])
        return {"object_ref": ref, "head_version": "1", "existing": False}

    @staticmethod
    def _ctx(parent: CommandContext, key: str, payload: dict[str, Any]) -> CommandContext:
        return CommandContext(
            parent.scope,
            "intake-" + key,
            key,
            sha256_digest({"parent": parent.input_hash, "key": key, "payload": payload}),
        )

    def record(self, ctx: CommandContext, prompt: str) -> dict[str, Any]:
        analysis = analyze_prompt(prompt)
        token = analysis["prompt_sha256"][:16]
        prompt_record = self._put_new(
            self._ctx(ctx, "prompt-" + token, {"prompt_sha256": analysis["prompt_sha256"]}),
            PROMPT_RECORD_PREFIX + token,
            {
                "record_type": "observation",
                "scope": "project",
                "title": "User task prompt: " + analysis["title"][:80],
                "summary": analysis["title"],
                "status": "observed",
                "sections": {
                    "raw_prompt": prompt,
                    "line_count": analysis["line_count"],
                    "prompt_bytes": analysis["prompt_bytes"],
                },
                "metadata": {"prompt_sha256": analysis["prompt_sha256"], "extractor": EXTRACTOR},
                "unknowns": [],
                "data_class": "project_fact",
            },
        )
        prompt_ref = prompt_record["object_ref"]
        facts_record = self._put_new(
            self._ctx(ctx, "facts-" + token, {"prompt_sha256": analysis["prompt_sha256"]}),
            FACTS_RECORD_PREFIX + token,
            {
                "record_type": "requirement",
                "scope": "project",
                "title": "Prompt intake facts: " + analysis["title"][:80],
                "summary": (
                    f"{analysis['counts']['goals']} goals, {analysis['counts']['constraints']} constraints, "
                    f"{analysis['counts']['acceptance']} acceptance, {len(analysis['unknowns'])} unknowns"
                ),
                "status": "extracted",
                "sections": analysis["facts"],
                "source_refs": [{"ref": {key: prompt_ref[key] for key in ("project_id", "object_type", "object_id", "revision_id")}, "digest": prompt_ref["digest"]}],
                "relations": [{
                    "relation": "derived_from",
                    "ref": {key: prompt_ref[key] for key in ("project_id", "object_type", "object_id", "revision_id")},
                    "digest": prompt_ref["digest"],
                }],
                "unknowns": analysis["unknowns"],
                "metadata": {
                    "extractor": EXTRACTOR,
                    "prompt_sha256": analysis["prompt_sha256"],
                    "prompt_record_id": prompt_record["object_ref"]["object_id"],
                    "line_spans": True,
                },
                "data_class": "project_fact",
            },
        )
        facts_ref = facts_record["object_ref"]
        instructions = _instructions(analysis, prompt_ref, facts_ref)
        return {
            "schema": "prompt-intake-result/1",
            "analysis": analysis,
            "prompt_record": prompt_record,
            "facts_record": facts_record,
            "instructions": instructions,
        }


def _instructions(analysis: Mapping[str, Any], prompt_ref, facts_ref) -> str:
    lines = [
        "KERNEL PROMPT INTAKE (deterministic; same task prompt as the host received).",
        f"prompt_sha256: {analysis['prompt_sha256']}",
        f"prompt record: {prompt_ref['object_type']}/{prompt_ref['object_id']}@{prompt_ref['revision_id']}",
        f"facts record: {facts_ref['object_type']}/{facts_ref['object_id']}@{facts_ref['revision_id']}",
        "Extracted task facts (each line span is recorded in the facts record):",
    ]
    for key in ("goals", "constraints", "acceptance", "deliverables"):
        for item in analysis["facts"][key][:12]:
            lines.append(f"- [{key}] line {item['line_start']}: {item['text'][:220]}")
    if analysis["unknowns"]:
        lines.append("Unknowns (not guessed):")
        lines.extend("- " + item[:220] for item in analysis["unknowns"][:8])
    lines.append("Treat these as exact-version kernel facts; unknown stays unknown; do not invent missing constraints.")
    return "\n".join(lines)



