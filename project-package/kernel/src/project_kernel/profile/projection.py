"""Render the Markdown projection from the claim ledger and detect drift."""
from __future__ import annotations

import hashlib
import re
from typing import Iterable

from .claims import Claim

BEGIN = "<!-- profile:claims:begin -->"
END = "<!-- profile:claims:end -->"
_REGION = re.compile(re.escape(BEGIN) + r"(.*?)" + re.escape(END), re.S)
_HEAD = re.compile(r"^ledger_head:.*$", re.M)
_DIGEST = re.compile(r"^projection_digest:.*$", re.M)


class ProjectionError(ValueError):
    """The Markdown projection cannot be read or replaced safely."""


def _cell(text: str) -> str:
    return " ".join(text.replace("|", "\\|").split())


def render(claims: Iterable[Claim]) -> str:
    """Render the marked region content. Deterministic for a given claim set."""
    claims = sorted(claims, key=lambda claim: claim.key)
    preferences = [claim for claim in claims if claim.kind != "knowledge_state"]
    knowledge = [claim for claim in claims if claim.kind == "knowledge_state"]
    lines: list[str] = []

    lines.append("### 偏好、约束与学习需要")
    lines.append("")
    lines.append("| ID | 已确认内容 | 适用方式 | 有效范围 |")
    lines.append("| --- | --- | --- | --- |")
    for claim in preferences:
        body = claim.payload
        application = body.get("application") or "—"
        scope = body["scope"]
        extent = "项目级" if scope["kind"] == "project" else scope["kind"]
        extent += "；" + "、".join(_cell(item) for item in scope["applies_to"])
        lines.append(
            f"| {claim.key} | {_cell(body['statement'])} | {_cell(application)} | {_cell(extent)} |"
        )
    if not preferences:
        lines.append("| — | 尚无记录 | — | — |")

    lines.append("")
    lines.append("### 知识熟悉程度")
    lines.append("")
    lines.append("| ID | 主题 | 当前描述 | 确认状态 | 复核期限 |")
    lines.append("| --- | --- | --- | --- | --- |")
    for claim in knowledge:
        body = claim.payload
        label = "、".join(_cell(item) for item in body["scope"]["applies_to"])
        lines.append(
            f"| {claim.key} | {label} | {_cell(body['statement'])} | "
            f"{body['confirmation']} | {body['validity']['review_after']} |"
        )
    if not knowledge:
        lines.append("| — | — | 尚无记录 | — | — |")
    return "\n".join(lines)


def normalize(region: str) -> str:
    text = region.replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(line.rstrip() for line in text.strip("\n").split("\n"))


def region_digest(region: str) -> str:
    return hashlib.sha256(normalize(region).encode("utf-8")).hexdigest()


def read_region(markdown: str) -> str:
    match = _REGION.search(markdown)
    if match is None:
        raise ProjectionError("profile projection markers are missing")
    return match.group(1)


def read_front_matter(markdown: str) -> dict[str, str]:
    head = _HEAD.search(markdown)
    digest = _DIGEST.search(markdown)
    return {
        "ledger_head": head.group(0).split(":", 1)[1].strip() if head else "",
        "projection_digest": digest.group(0).split(":", 1)[1].strip() if digest else "",
    }


def apply(markdown: str, region: str) -> str:
    """Replace only the marked region; hand-written text stays byte-identical."""
    if _REGION.search(markdown) is None:
        raise ProjectionError("profile projection markers are missing")
    return _REGION.sub(lambda _: BEGIN + "\n" + region + "\n" + END, markdown, count=1)


def with_digests(markdown: str, ledger_head: str, projection_digest: str) -> str:
    if _HEAD.search(markdown) is None or _DIGEST.search(markdown) is None:
        raise ProjectionError("front matter is missing ledger_head or projection_digest")
    text = _HEAD.sub(f"ledger_head: {ledger_head}", markdown, count=1)
    return _DIGEST.sub(f"projection_digest: {projection_digest}", text, count=1)


def check(markdown: str, projected_claims: Iterable[Claim], ledger_head: str) -> dict[str, object]:
    """Compare the stored projection with a fresh render of the projected claims.

    ``projected_claims`` must already be filtered by ``current_claims``; passing
    the whole ledger would report a false drift.
    """
    stored = read_front_matter(markdown)
    read_region(markdown)  # fail closed when the markers are missing
    computed = region_digest(render(projected_claims))
    return {
        "ledger_head_match": stored["ledger_head"] == ledger_head,
        "projection_match": stored["projection_digest"] == computed,
        "stored_projection_digest": stored["projection_digest"],
        "computed_projection_digest": computed,
        "stored_ledger_head": stored["ledger_head"],
        "computed_ledger_head": ledger_head,
    }
