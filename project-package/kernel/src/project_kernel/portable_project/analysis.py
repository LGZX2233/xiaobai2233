"""Verify proposed explanations against a preview and its original material."""

from __future__ import annotations

from collections.abc import Callable
from pathlib import Path

from .files import MAX_TEXT, FileIssue, digest, normalized_text, read_bytes
from .manifest import MAX_QUOTE, document_ref, field_text, identifier, list_value, object_value


def source_quote(value: object) -> str:
    return field_text(value, MAX_QUOTE).replace("\r\n", "\n")


def verify_quote(
    root: Path, ref: dict, quote: str, originals: dict[str, tuple[str | None, str]]
) -> tuple[int, int]:
    path = ref["path"]
    if path not in originals:
        if len(originals) >= 64:
            raise FileIssue("analysis_original_limit", action="narrow-scope")
        try:
            raw = read_bytes(root, path, MAX_TEXT)
            originals[path] = (normalized_text(raw), digest(raw))
        except (FileIssue, OSError) as exc:
            raise FileIssue(
                "analysis_source_unreadable", path, "choose-verifiable-original"
            ) from exc
    text, byte_pin = originals[path]
    if ref.get("byteSha256", byte_pin) != byte_pin or (
        text is not None and "textSha256" in ref and ref["textSha256"] != digest(text.encode())
    ):
        raise FileIssue("analysis_source_changed", path, "reinspect")
    start = text.find(quote) if text is not None else -1
    if start < 0:
        raise FileIssue("analysis_quote_not_found", path, "read-original")
    if text.find(quote, start + 1) >= 0:
        raise FileIssue("analysis_quote_ambiguous", path, "quote-distinct-passage")
    first = text.count("\n", 0, start) + 1
    return first, first + quote.count("\n")


def verify_analysis(
    root: Path,
    analysis_value: object,
    selection_value: object,
    base: dict,
    project: dict,
    candidates: list[dict],
    verified_ref: Callable[[object], dict],
) -> dict:
    analysis = object_value(analysis_value)
    if analysis.get("base") != base:
        raise FileIssue("analysis_baseline_changed", action="reinspect")
    purpose = field_text(analysis.get("purpose"), 8000)
    if "priorStructure" not in analysis:
        return _verify_selection(
            root, selection_value, base, project, candidates, verified_ref,
            purpose, purpose, analysis.get("structureIntent"),
        )

    # Only the host collector supplies this earlier completed user turn. Recheck its
    # original proposal against today's material before reusing the user's decision.
    prior = object_value(analysis["priorStructure"])
    if set(prior) != {"purpose", "structureIntent", "selection"}:
        raise FileIssue("analysis_structure_requires_user_input", action="verify-request")
    earlier_purpose = field_text(prior["purpose"], 8000)
    if prior["structureIntent"] is None or analysis.get("structureIntent") not in (
        None, prior["structureIntent"]
    ):
        raise FileIssue("analysis_structure_requires_user_input", action="verify-request")
    earlier = _verify_selection(
        root, prior["selection"], base, project, candidates, verified_ref,
        earlier_purpose, earlier_purpose, prior["structureIntent"],
    )
    revised = _verify_selection(
        root, selection_value, base, project, candidates, verified_ref,
        purpose, earlier_purpose, earlier["structureIntent"],
    )
    if _module_structure(earlier["selection"]) != _module_structure(revised["selection"]):
        raise FileIssue("analysis_structure_requires_user_input", action="verify-request")
    revised["structureOrigin"] = {"purpose": earlier_purpose}
    return revised


def _module_structure(selection: dict) -> dict:
    structure = {}
    for row in selection.get("modules", []):
        key = row.get("candidateId", row.get("id"))
        structure[key] = {
            field: row[field]
            for field in ("id", "parentId", "parentCandidateId", "dependsOn", "archived")
            if field in row
        }
        structure[key]["document"] = row.get("doc", {}).get("path")
        structure[key]["sourcePaths"] = {
            item["doc"]["path"] for item in row.get("sources", [])
        }
    return structure


def _verify_selection(
    root: Path,
    selection_value: object,
    base: dict,
    project: dict,
    candidates: list[dict],
    verified_ref: Callable[[object], dict],
    purpose: str,
    structure_purpose: str,
    structure_intent: object,
) -> dict:
    user_text = structure_purpose.replace("\r\n", "\n")
    structural_reason = None
    ending_quotes = {}
    if structure_intent is not None:
        reason = object_value(structure_intent)
        quote = source_quote(reason.get("quote"))
        if quote not in user_text:
            raise FileIssue("analysis_structure_quote_not_in_user_input", action="verify-request")
        structural_reason = {
            "quote": quote,
            "explanation": field_text(reason.get("explanation"), 1000),
        }
        for raw in list_value(reason.get("endExistingModules", []), 64):
            end = object_value(raw)
            module_id = identifier(end.get("id"))
            ending_quote = source_quote(end.get("quote"))
            if (
                set(end) != {"id", "quote"}
                or ending_quote not in user_text
                or module_id in ending_quotes
            ):
                raise FileIssue("analysis_invalid_module_ending", action="verify-request")
            ending_quotes[module_id] = ending_quote
        if ending_quotes:
            structural_reason["endExistingModules"] = [
                {"id": module_id, "quote": quote} for module_id, quote in ending_quotes.items()
            ]

    selection = object_value(selection_value)
    if set(selection) - {"project", "modules"}:
        raise FileIssue("analysis_unknown_selection_field")
    result, evidence, originals = {}, [], {}
    known = {item.get("candidateId", item.get("id")): item for item in candidates}

    def explain(row: dict, current: dict, *, kind: str, candidate_id: str | None = None) -> dict:
        allowed = {"name", "doc", "description", "sources"}
        if kind == "module":
            allowed |= {"id", "candidateId"}
            if structural_reason:
                allowed |= {"parentId", "parentCandidateId", "dependsOn", "archived"}
        if set(row) - allowed:
            raise FileIssue(
                "analysis_structure_requires_user_input"
                if kind == "module"
                else "analysis_unknown_selection_field",
                action="verify-request",
            )
        answer = dict(row)
        if "name" in answer:
            answer["name"] = field_text(row["name"])
        if "description" in answer:
            answer["description"] = field_text(row["description"], 32000)
        citations = []
        for item in list_value(row.get("sources", []), 24):
            if len(evidence) >= 128:
                raise FileIssue("analysis_evidence_limit", action="narrow-scope")
            source = object_value(item)
            # Model explanations never assert that their own guesses are declared facts.
            ref = verified_ref(document_ref(source.get("doc")))
            quote = source_quote(source.get("quote"))
            first, last = verify_quote(root, ref, quote, originals)
            line_label = f"第 {first} 行" if first == last else f"第 {first}–{last} 行"
            ref = {**ref, "locator": line_label}
            citations.append({"doc": ref, "basis": "inferred", "quote": quote})
            entry = {"kind": kind, "doc": ref, "quote": quote, "firstLine": first, "lastLine": last}
            if candidate_id is not None:
                entry["candidateId"] = candidate_id
            evidence.append(entry)
        if any(key in row for key in ("name", "description", "doc", "sources")) and not citations:
            raise FileIssue("analysis_explanation_without_evidence", action="cite-original")
        if not current and ("name" not in row or not citations):
            raise FileIssue("analysis_module_without_evidence", action="cite-original")
        if "doc" in row:
            doc = verified_ref(document_ref(row["doc"]))
            if not any(citation["doc"]["path"] == doc["path"] for citation in citations):
                raise FileIssue("analysis_document_without_evidence", doc["path"], "cite-original")
            answer["doc"] = doc
        if citations:
            retained = list(current.get("sources", []))
            for citation in citations:
                if citation not in retained:
                    retained.append(citation)
            answer["sources"] = retained
        return answer

    if "project" in selection:
        result["project"] = explain(object_value(selection["project"]), project, kind="project")
    if "modules" in selection:
        result["modules"] = []
        seen = set()
        for entry in list_value(selection["modules"], 64):
            row = object_value(entry)
            candidate_id = identifier(row.get("candidateId", row.get("id")))
            current = known.get(candidate_id)
            if not current and not structural_reason:
                raise FileIssue("analysis_structure_requires_user_input", action="verify-request")
            if candidate_id in seen:
                raise FileIssue("duplicate_candidate_id")
            seen.add(candidate_id)
            if current and row.get("id") is not None and row["id"] != current.get("id"):
                raise FileIssue("analysis_module_identity_changed", action="verify-request")
            if structural_reason and "archived" in row:
                module_id = row.get("id")
                if (
                    row["archived"] is not True
                    or not current
                    or current.get("basis") != "confirmed"
                    or current.get("archived")
                    or not isinstance(module_id, str)
                    or module_id != current.get("id")
                    or module_id not in ending_quotes
                ):
                    raise FileIssue("analysis_invalid_module_ending", action="verify-request")
                del ending_quotes[module_id]
            result["modules"].append(
                explain(row, current or {}, kind="module", candidate_id=candidate_id)
            )
        if not structural_reason:
            result["modules"].extend(
                {"candidateId": candidate_id} for candidate_id in known if candidate_id not in seen
            )
    if ending_quotes:
        raise FileIssue("analysis_invalid_module_ending", action="verify-request")
    if not evidence and not (structural_reason and structural_reason.get("endExistingModules")):
        raise FileIssue("analysis_no_verified_explanation", action="read-original")
    receipt = {
        "status": "verified",
        "purpose": purpose,
        "base": base,
        "selection": result,
        "evidence": evidence,
    }
    if structural_reason:
        receipt["structureIntent"] = structural_reason
    return receipt
