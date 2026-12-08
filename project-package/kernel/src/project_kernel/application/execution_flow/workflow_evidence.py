"""Exact, bounded execution evidence for the DSH task detail."""

from __future__ import annotations

import json
from itertools import islice
from math import isfinite

from ...contracts import ArtifactRef, ObjectRef
from ...contracts.errors import KernelError, reference_not_found
from ..attempt.integration_inputs import INPUT_MANIFEST
from ..security import require_scope
from .candidates import COMPARISON
from .candidates import SCHEMA as CANDIDATE_SCHEMA
from .checker import RECEIPT_TYPE
from .checker_analysis import CHECKER_SCHEMA

_ACCEPTANCE = "execution_flow_acceptance"
_BASELINE = "execution_flow_baseline"
_CANDIDATE = "candidate_manifest"
_MANIFEST = "execution_flow_change_manifest"
_PACKET = "execution_packet"
_CHECK_EVIDENCE = "execution_flow_check_evidence"
_SECTION_BYTES = 24000
_TEXT_LENGTH = 360
_EXACT_FIELDS = {"project_id", "object_type", "object_id", "revision_id", "digest"}


def _text(value, limit=_TEXT_LENGTH):
    if isinstance(value, str):
        return value[:limit] + ("…" if len(value) > limit else "")
    return None


def _observation(value):
    if isinstance(value, str):
        return _text(value)
    if isinstance(value, (bool, int)) or isinstance(value, float) and isfinite(value):
        return value
    return None


def _artifact(raw):
    try:
        return ArtifactRef(**raw).to_dict()
    except (TypeError, ValueError):
        return None


class _TaskEvidence:
    def __init__(self, store, task, mode, as_of, limit):
        self.store, self.task, self.mode = store, task, mode
        self.as_of, self.limit = as_of, min(limit, 25)
        self.truncated = set()
        self.rows = {}
        self.bundles = {}

    def read(self, raw, kind):
        if not isinstance(raw, dict) or raw.get("project_id") != self.store.project_id or raw.get("object_type") != kind:
            return None, None
        try:
            ref = ObjectRef.from_dict(raw)
        except (KeyError, TypeError, ValueError):
            return None, None
        if ref not in self.rows:
            self.rows[ref] = self.store.get_revision(ref, as_of_seq=self.as_of)
        row = self.rows[ref]
        if row is None or raw.get("digest", row["digest"]) != row["digest"]:
            return None, None
        return {**ref.to_dict(), "digest": row["digest"]}, row

    def pin(self, raw, kind):
        return self.read(raw, kind)[0]

    def current(self, ref):
        return bool(ref) and self.store.head_as_of(ref["object_type"], ref["object_id"], "current", self.as_of) == ref["revision_id"]

    def state(self, ref, *inputs):
        if not self.current(ref):
            return "history"
        return "current" if all(self.current(item) for item in inputs) else "stale"

    def take(self, values, coverage):
        selected = list(islice(values, self.limit + 1))
        if len(selected) > self.limit:
            self.truncated.add(coverage)
        return selected[:self.limit]

    def section(self, name, values):
        remaining = _SECTION_BYTES
        projected = []
        for value in self.take((value for value in values if value is not None), name):
            remaining -= len(json.dumps(value, ensure_ascii=True, separators=(",", ":"))) + 1
            if remaining < 0:
                self.truncated.add(name)
                break
            projected.append(value)
        return projected

    def objects(self, kind, name, *, command=None, exact=None):
        source = {
            _CANDIDATE: "(SELECT json_extract(r.payload_json, '$.attempt_ref') AS pin)",
            RECEIPT_TYPE: "(SELECT json_extract(r.payload_json, '$.inputs.attempt_ref') AS pin)",
            COMPARISON: "(SELECT json_extract(value, '$.attempt_ref') AS pin FROM json_each(r.payload_json, '$.candidates'))",
        }[kind]
        published_by = ""
        if command is not None:
            published_by = """AND EXISTS (
                SELECT 1 FROM command_receipt c, json_each(c.receipt_json, '$.object_refs') o
                WHERE c.commit_seq=r.commit_seq AND c.principal_id=r.principal_id
                  AND c.command_kind=? AND c.status IN ('accepted', 'committed')
                  AND json_extract(o.value, '$.project_id')=r.project_id
                  AND json_extract(o.value, '$.object_type')=r.type
                  AND json_extract(o.value, '$.object_id')=r.object_id
                  AND json_extract(o.value, '$.revision_id')=r.revision_id
            )"""
        pinned = "AND r.object_id=? AND r.revision_id=? AND r.digest=?" if exact is not None else ""
        identity = (exact["object_id"], exact["revision_id"], exact["digest"]) if exact is not None else ()
        rows = self.store.conn.execute(
            f"""SELECT r.object_id, r.revision_id, r.digest
                FROM revision r WHERE r.project_id=? AND r.type=? AND r.commit_seq<=?
                {pinned}
                AND EXISTS (
                    SELECT 1 FROM head_history h WHERE h.project_id=r.project_id AND h.type=r.type
                      AND h.object_id=r.object_id AND h.revision_id=r.revision_id
                      AND h.pointer_name='current' AND h.commit_seq<=?
                )
                AND EXISTS (
                    SELECT 1 FROM {source} ref JOIN revision a
                    ON a.project_id=r.project_id AND a.type='attempt'
                    AND a.object_id=json_extract(ref.pin, '$.object_id')
                    AND a.revision_id=json_extract(ref.pin, '$.revision_id')
                    AND (json_extract(ref.pin, '$.digest') IS NULL OR json_extract(ref.pin, '$.digest')=a.digest)
                    WHERE json_extract(ref.pin, '$.project_id')=a.project_id
                      AND json_extract(ref.pin, '$.object_type')=a.type AND a.commit_seq<=r.commit_seq
                      AND json_extract(a.payload_json, '$.task_ref.project_id')=a.project_id
                      AND json_extract(a.payload_json, '$.task_ref.object_type')='task'
                      AND json_extract(a.payload_json, '$.task_ref.object_id')=?
                      AND json_extract(a.payload_json, '$.mode')=?
                ) {published_by}
                ORDER BY r.commit_seq DESC, r.ordinal DESC LIMIT ?""",
            (self.store.project_id, kind, self.as_of, *identity, self.as_of, self.task.object_id, self.mode,
             *((command,) if command is not None else ()), 1 if exact is not None else self.limit + 1),
        )
        for oid, revision, digest in self.take(rows, name):
            raw = {**ObjectRef(self.store.project_id, kind, oid, revision).to_dict(), "digest": digest}
            yield self.read(raw, kind)

    def attempt(self, raw):
        ref, row = self.read(raw, "attempt")
        if row is None or row["payload"].get("mode") != self.mode:
            return None, None, None
        task = self.pin(row["payload"].get("task_ref"), "task")
        if task is None or task["object_id"] != self.task.object_id:
            return None, None, None
        return ref, row, task

    def bundle(self, raw, packet_ref):
        ref, row = self.read(raw, _ACCEPTANCE)
        if ref is None:
            return None
        key = ref["revision_id"], ref["object_id"], packet_ref["revision_id"], packet_ref["object_id"]
        self.bundles[key] = (ref, row["payload"], packet_ref)
        return ref

    def criteria_sources(self, packet_ref, *, full=False):
        _, row = self.read(packet_ref, _PACKET)
        packet = row["payload"]

        def entries(items):
            return items if full else self.take(items, "criteria")

        approved = set()
        for raw in entries(packet.get("requirement_refs", ())):
            _, requirement = self.read(raw, "requirement")
            if requirement:
                for linked in entries(requirement["payload"].get("acceptance_refs", ())):
                    pin = self.pin(linked, "acceptance")
                    if pin:
                        approved.add(ObjectRef.from_dict(pin))
        values = {}
        for raw in entries(packet.get("acceptance_refs", ())):
            ref, source = self.read(raw, "acceptance")
            if ref is None or ObjectRef.from_dict(ref) not in approved:
                continue
            for ordinal, item in enumerate(entries(source["payload"].get("acceptance_items", ()))):
                identity = item.get("item_id")
                values.setdefault(identity, []).append({"ref": ref, "ordinal": ordinal,
                                                        "criterion": _text(item.get("criterion"))})
        return values

    def criteria(self, packet_ref):
        return {identity: (sources[0]["criterion"], sources[0]["ref"]) if len(sources) == 1 else (None, None)
                for identity, sources in self.criteria_sources(packet_ref).items()}

    def acceptance(self, ref, body, packet_ref):
        criteria = self.criteria(packet_ref)
        return {
            "objectRef": ref, "packetRef": packet_ref, "sourceState": self.state(ref, packet_ref),
            "items": [self.acceptance_item(item, criteria) for item in self.take(body.get("items", ()), "acceptanceItems")],
        }

    def acceptance_item(self, item, criteria):
        criterion, criteria_ref = criteria.get(item["item_id"], (None, None))
        checker_kind = item["checker_ref"].get("object_type")
        checker = self.pin(item["checker_ref"], checker_kind) if checker_kind in {"checker", "recipe"} else None
        return {"id": item["item_id"], "criterion": _text(criterion), "criteriaRef": criteria_ref,
                "required": item["required"], "checkerRef": checker,
                "checkerVersion": item["checker_version"], "status": item["status"],
                "requiredEvidence": self.take(item["required_evidence"], "requiredEvidence")}

    def candidate(self, ref, row):
        body = row["payload"]
        attempt, _, _ = self.attempt(body.get("attempt_ref"))
        if attempt is None:
            return None
        artifacts = [_artifact(item) for item in self.take(body.get("artifacts", ()), "candidateArtifacts")]
        return {"objectRef": ref, "sourceState": self.state(ref, attempt), "attemptRef": attempt,
                "artifactRefs": [item for item in artifacts if item is not None], "candidateDigest": body.get("candidate_digest"),
                "changeManifestRef": self.pin(body.get("change_manifest_ref"), _MANIFEST)}

    def integration(self, attempt, packet_ref):
        ref, row = self.read(attempt.get("integration_inputs_ref"), INPUT_MANIFEST)
        if row is None:
            return None, [], attempt.get("integration_inputs_ref") is None
        body = row["payload"]
        if (body.get("status") != "ready" or self.pin(body.get("packet_ref"), _PACKET) != packet_ref
                or body.get("execution_root_ref") != attempt.get("execution_root_ref")
                or body.get("strategy_id") != attempt.get("strategy_id")):
            return None, [], False
        recorded = body.get("sources", ())
        sources = []
        for source in self.take(recorded, "integrationInputs"):
            attempt_ref, source_attempt, _ = self.attempt(source.get("attempt_ref"))
            cand, cand_row = self.read(source.get("candidate_ref"), _CANDIDATE)
            registration, reg_row = self.read(source.get("registration_ref"), "artifact")
            artifact = _artifact(source.get("artifact_ref"))
            if (not all((attempt_ref, cand, registration, artifact))
                    or self.pin(source_attempt["payload"].get("packet_ref"), _PACKET) != packet_ref
                    or self.pin(cand_row["payload"].get("attempt_ref"), "attempt") != attempt_ref
                    or self.pin(reg_row["payload"].get("source_ref"), "attempt") != attempt_ref
                    or reg_row["payload"].get("artifact") != artifact or artifact not in cand_row["payload"].get("artifacts", ())):
                self.truncated.add("integrationInputs")
                continue
            sources.append({"attemptRef": attempt_ref, "candidateRef": cand, "artifactRef": artifact,
                            "registrationRef": registration, "relativePath": _text(source.get("relative_path")),
                            "branchRef": self.pin(source.get("branch_ref"), "execution_flow_dispatch_branch"),
                            "formRef": self.pin(source.get("form_ref"), "execution_flow_branch_task_form")})
        return ref, sources, bool(recorded) and len(recorded) == len(sources)

    def check_result(self, result, attempt_ref, receipt_row, allowed_evidence, *, include_sample=False):
        provenance, values = [], []
        for raw in self.take(result.get("evidence_refs", ()), "checkEvidence"):
            evidence_ref, row = self.read(raw, _CHECK_EVIDENCE)
            if (row and raw in allowed_evidence and row["commit_seq"] < receipt_row["commit_seq"]
                    and self.pin(row["payload"].get("attempt_ref"), "attempt") == attempt_ref
                    and row["payload"].get("check_id") == result.get("check_id")
                    and row["payload"].get("evidence_mode") == self.mode):
                provenance.append(evidence_ref)
                evidence = row["payload"].get("evidence")
                if isinstance(evidence, dict):
                    values.append(evidence)
        recorded = values[0] if len(values) == 1 and len(provenance) == 1 else {}
        item = {"id": result.get("check_id"), "status": result.get("status"), "reason": _text(result.get("reason")),
                "evidenceRefs": provenance, "expected": _observation(recorded.get("expected")),
                "observed": _observation(recorded.get("observed"))}
        if include_sample and ("sample_ref" in recorded or "sample_id" in recorded):
            raw_sample = recorded.get("sample_ref")
            sample = self.pin(raw_sample, "sample") if isinstance(raw_sample, dict) and raw_sample.keys() == _EXACT_FIELDS else None
            sample_id = recorded.get("sample_id")
            if not isinstance(sample_id, str) or not 1 <= len(sample_id) <= 128:
                sample_id = None
            item.update(sampleId=sample_id or (sample and sample["object_id"]),
                        sampleRef=sample if sample_id is None or sample and sample["object_id"] == sample_id else None)
        return item

    def check(self, ref, row, *, include_details=True):
        body = row["payload"]
        inputs = body.get("inputs", {})
        attempt_ref, attempt_row, task_ref = self.attempt(inputs.get("attempt_ref"))
        if (attempt_ref is None or row["payload_schema"] != CHECKER_SCHEMA
                or row["principal_id"] == attempt_row["payload"].get("dispatch_principal_id")):
            return None
        attempt = attempt_row["payload"]
        packet = self.pin(attempt.get("packet_ref"), _PACKET)
        if packet is None:
            return None
        baseline, baseline_row = self.read(inputs.get("baseline_ref"), _BASELINE)
        if (baseline is None or baseline != self.pin(attempt.get("dispatch_baseline_ref"), _BASELINE)
                or inputs.get("acceptance_ref") != baseline_row["payload"].get("acceptance_ref")):
            return None
        acceptance = self.bundle(inputs.get("acceptance_ref"), packet)
        manifest = self.pin(body.get("manifest_ref"), _MANIFEST)
        summary = {"objectRef": ref, "attemptRef": attempt_ref, "taskRef": task_ref,
                   "packetRef": packet, "acceptanceRef": acceptance, "baselineRef": baseline,
                   "checkerVersion": _text(body.get("checker_version")), "verdict": body.get("verdict"),
                   "resultDigest": body.get("result_digest"), "manifestRef": manifest}
        bound = [attempt_ref, packet, acceptance, baseline, manifest]
        integration, sources, inputs_complete = self.integration(attempt, packet)
        if attempt.get("integration_inputs_ref") is not None:
            bound.append(integration)
            bound.extend(source[name] for source in sources for name in ("attemptRef", "candidateRef", "registrationRef", "branchRef", "formRef"))
        if not inputs_complete:
            bound.append(None)
            self.truncated.add("integrationInputs")
        if not include_details:
            return {**summary, "sourceState": self.state(ref, *bound)}
        evidence = self.take(inputs.get("evidence_refs", ()), "checkEvidence")
        results = self.take(body.get("checks", ()), "checkResults")
        issues = self.take(body.get("issues", ()), "checkerIssues")
        return {**summary, "sourceState": self.state(ref, *bound),
                "integrationInputsRef": integration, "inputs": sources, "integrationInputsComplete": inputs_complete,
                "results": [self.check_result(item, attempt_ref, row, evidence, include_sample=True) for item in results],
                "issues": [{"id": item.get("check_id"), "status": item.get("status"), "detail": _text(item.get("detail")),
                            "path": _text(item.get("path"))} for item in issues]}

    def comparison_entry(self, item):
        attempt, attempt_row, _ = self.attempt(item.get("attempt_ref"))
        candidate, row = self.read(item.get("candidate_ref"), _CANDIDATE)
        if attempt is None or candidate is None or self.pin(row["payload"].get("attempt_ref"), "attempt") != attempt:
            return None
        baseline = self.pin(item.get("baseline_ref"), _BASELINE)
        packet = self.pin(attempt_row["payload"].get("packet_ref"), _PACKET)
        acceptance = self.bundle(item.get("facts", {}).get("acceptance_ref"), packet) if packet else None
        return {"candidateRef": candidate, "attemptRef": attempt, "acceptanceRef": acceptance, "baselineRef": baseline,
                "profileRef": self.pin(item.get("profile_ref"), "execution_flow_comparability"),
                "checkerReceiptRef": self.pin(item.get("checker_receipt_ref"), RECEIPT_TYPE),
                "comparable": item.get("comparable"), "requiredGatePassed": item.get("required_gate_passed"),
                "checkerVerdict": item.get("checker_verdict"),
                "incomparableReasons": [_text(reason) for reason in self.take(item.get("incomparable_reasons", ()), "comparisonReasons")]}

    def comparison(self, ref, row):
        if row["payload_schema"] != CANDIDATE_SCHEMA:
            return None
        body = row["payload"]
        entries = (self.comparison_entry(item) for item in body["candidates"])
        candidates = self.take((item for item in entries if item is not None), "comparisonCandidates")
        if not candidates:
            return None
        pins = [item["candidateRef"] for item in candidates]
        pairs = (pair for pair in body["differences"] if pair["left"] in pins and pair["right"] in pins)
        differences = [{"left": pair["left"], "right": pair["right"], "differentFields": pair["different_fields"],
                        "comparable": pair["comparable"]} for pair in self.take(pairs, "comparisonPairs")]
        bound = [item[name] for item in candidates for name in ("candidateRef", "attemptRef", "acceptanceRef", "baselineRef", "profileRef", "checkerReceiptRef")]
        return {"objectRef": ref, "sourceState": self.state(ref, *bound), "ranking": body.get("ranking"),
                "candidates": candidates, "differences": differences, "partial": len(candidates) != len(body["candidates"])}


def _selected_check(store, task, mode, as_of, limit, raw):
    unavailable = {"status": "unavailable"}
    if (not isinstance(raw, dict) or raw.keys() != _EXACT_FIELDS or
            raw["project_id"] != store.project_id or raw["object_type"] != RECEIPT_TYPE or
            not all(isinstance(value, str) for value in raw.values())):
        return unavailable
    # Use the same proof as the recent list, without spending its window on
    # this row. Both the check and its frozen acceptance have their own bounds.
    evidence = _TaskEvidence(store, task, mode, as_of, limit)
    records = evidence.objects(RECEIPT_TYPE, "checks", command="execution_flow.check", exact=raw)
    checks = evidence.section("checks", (evidence.check(*pair) for pair in records))
    if not checks or checks[0]["acceptanceRef"] is None:
        return unavailable
    acceptance = evidence.section("acceptance", (evidence.acceptance(*bundle) for bundle in evidence.bundles.values()))
    if not acceptance:
        return unavailable
    return {"status": "available", "check": checks[0], "acceptance": acceptance[0],
            "coverage": {"truncated": sorted(evidence.truncated)}}


def read_check_items(store, scope, task, as_of, check_ref, item_id, after, limit):
    evidence = _TaskEvidence(store, task, scope.mode, as_of, 25)
    records = evidence.objects(RECEIPT_TYPE, "checks", command="execution_flow.check", exact=check_ref)
    pair = next(records, None)
    check = evidence.check(*pair, include_details=False) if pair else None
    if not check or check["acceptanceRef"] is None:
        raise KernelError(reference_not_found("the checker receipt is unavailable for this work and mode"))
    _, receipt = pair
    body = receipt["payload"]
    _, acceptance = evidence.read(check["acceptanceRef"], _ACCEPTANCE)
    sources = evidence.criteria_sources(check["packetRef"], full=True)
    grouped = {}
    for ordinal, result in enumerate(body.get("checks", ())):
        grouped.setdefault(result["check_id"], []).append((ordinal, result))
    selected = []
    for identity in sorted(set(grouped) | {item["item_id"] for item in acceptance["payload"]["items"]}):
        if item_id is not None and identity != item_id:
            continue
        for ordinal, result in grouped.get(identity, ((0, None),)):
            key = identity + "\0" + f"{ordinal:010}"
            if key > after:
                selected.append((key, identity, ordinal, result))
            if len(selected) > limit:
                break
        if len(selected) > limit:
            break
    if item_id is not None and not selected and not after:
        raise KernelError(reference_not_found("the requested item was not part of this check or acceptance"))
    rows = []
    remaining = 480000
    for key, identity, ordinal, result in selected[:limit]:
        criteria = sources.get(identity, [])
        unique_source = criteria[0] if len(criteria) == 1 else {}
        observed = (evidence.check_result(result, check["attemptRef"], receipt, body["inputs"].get("evidence_refs", ()),
                                          include_sample=True) if result else
                    {"status": "not_run", "reason": "No recorded check for this acceptance item",
                     "expected": None, "observed": None, "evidenceRefs": [], "sampleId": None, "sampleRef": None})
        row = {"sampleId": None, "sampleRef": None, **observed, "id": f"{identity}:{ordinal}", "itemId": identity, "ordinal": ordinal,
               "criterion": unique_source.get("criterion"), "criteriaRef": unique_source.get("ref"),
               "criteriaSources": evidence.take(criteria, "criteria"),
               "ambiguous": len(criteria) > 1 or len(grouped.get(identity, ())) > 1,
               "source": "checker-receipt" if result else "acceptance", "sourceState": check["sourceState"]}
        remaining -= len(json.dumps(row, ensure_ascii=True, separators=(",", ":"))) + 1
        if remaining < 0 and rows:
            break
        rows.append(row)
    last = selected[len(rows) - 1][0] if len(selected) > len(rows) else None
    return rows, last, check, sorted(evidence.truncated)


def read_execution_evidence(store, scope, task, forms, as_of, limit, *, check_ref=None):
    require_scope(store, scope, "project.read")
    evidence = _TaskEvidence(store, task, scope.mode, as_of, limit)
    for form in forms:
        body = form["payload"]
        packet = evidence.pin(body.get("design_packet_ref"), _PACKET)
        if packet is not None:
            evidence.bundle(body.get("acceptance_ref"), packet)
    candidates = evidence.section("candidates", (evidence.candidate(*pair) for pair in evidence.objects(_CANDIDATE, "candidates")))
    checks = evidence.section("checks", (evidence.check(*pair) for pair in evidence.objects(RECEIPT_TYPE, "checks", command="execution_flow.check")))
    comparisons = evidence.section("comparisons", (evidence.comparison(*pair) for pair in evidence.objects(COMPARISON, "comparisons", command="execution_flow.compare")))
    acceptance = evidence.section("acceptance", (evidence.acceptance(*bundle) for bundle in evidence.bundles.values()))
    result = {"acceptance": acceptance, "candidates": candidates, "checks": checks, "comparisons": comparisons,
              "coverage": {"truncated": sorted(evidence.truncated)}}
    if check_ref is not None:
        result["selectedCheck"] = _selected_check(store, task, scope.mode, as_of, limit, check_ref)
    return result
