"""Deterministic extractive rendering of one ledger snapshot for protocol v2."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping

from ..contracts import ObjectRef, sha256_digest
from ..contracts.errors import (
    KernelError,
    evidence_stale,
    invalid_input,
    required_fact_unknown,
    scope_mismatch,
)
from ..data.queries.context_render import ContextRenderQueries
from ..data.store.privacy import (
    SEMANTIC_RECORD_TYPE,
    WORKBENCH_PRIVATE_TYPES,
    semantic_scope_visible,
)
from ..data.store.store import Store
from ..knowledge.token_meter import DeterministicTokenMeter, TokenMeterPort

RENDERER_VERSION = "context-render-1.0.0"
SECTION_ORDER = (
    "header",
    "task",
    "requirement",
    "acceptance",
    "design",
    "scope",
    "verification",
    "changes",
    "decisions",
)
SECTION_TARGETS = {
    "header": 120,
    "task": 120,
    "requirement": 400,
    "acceptance": 300,
    "design": 200,
    "scope": 150,
    "verification": 150,
    "changes": 200,
    "decisions": 100,
}
SECTION_MINS = {
    "header": 0,
    "task": 16,
    "requirement": 24,
    "acceptance": 16,
    "design": 16,
    "scope": 12,
    "verification": 12,
    "changes": 12,
    "decisions": 12,
}
MAX_CHANGE_ROWS = 64
MAX_DECISION_ROWS = 64
MAX_PACKET_REFS = 64
MAX_MANDATORY_REFS = 64
MAX_VERIFICATION_OPERATION_ROWS = 64
MAX_RENDER_TOKENS = 1200


@dataclass
class _SectionDraft:
    lines: list[tuple[str, bool]] = field(default_factory=list)
    refs: dict[tuple[str, str, str], dict[str, Any]] = field(default_factory=dict)


class ContextRenderService:
    """Render a bounded card from the project store inside the caller's read tx."""

    def __init__(
        self, store: Store, meter: TokenMeterPort | None = None, *, session_id: str | None = None,
    ):
        self.store = store
        self.queries = ContextRenderQueries(store)
        self.meter = meter or DeterministicTokenMeter()
        self.session_id = session_id

    def render(self, payload: Mapping[str, Any], *, as_of_seq: int) -> dict[str, Any]:
        request = self._validate_request(payload, as_of_seq)
        task, task_ref, packet, stale_pins = self._resolve_task_and_packet(request, as_of_seq)
        selected = self._collect_pinned_records(request, packet["payload"], as_of_seq, stale_pins)
        selected["task"] = [task]
        selected["execution_packet"] = [packet]
        attempt, attempt_id = self._resolve_attempt(request, task_ref, as_of_seq)
        if attempt is not None:
            selected["attempt"] = [attempt]
        operation_rows, unknown_ops = self._collect_verification(attempt, attempt_id, as_of_seq, selected)
        sections = {name: _SectionDraft() for name in request["include"]}
        self._attach_section_refs(sections, task, packet, selected, stale_pins, operation_rows)
        self._fill_sections(
            sections, request, task, packet, selected, attempt_id, unknown_ops, stale_pins, as_of_seq
        )
        return self._assemble_card(
            request, task_ref, attempt_id, sections, unknown_ops, stale_pins, as_of_seq
        )

    def _resolve_task_and_packet(
        self, request: Mapping[str, Any], as_of_seq: int
    ) -> tuple[dict[str, Any], ObjectRef, dict[str, Any], list[dict[str, Any]]]:
        task_ref = request["task_ref"]
        task_rows, _ = self.queries.current_records_at(
            ("task",), as_of_seq, object_ids=(task_ref.object_id,), limit=1
        )
        task = task_rows[0] if task_rows else None
        if task is None:
            raise KernelError(required_fact_unknown("current task is missing at as_of_seq"))
        if task["revision_id"] != task_ref.revision_id:
            stale_pins: list[dict[str, Any]] = [
                self._stale_pin("request.task_ref", task_ref, task["revision_id"])
            ]
        else:
            stale_pins = []
        task_ref = self._ref(task)

        raw_packet_ref = task["payload"].get("packet_ref")
        if not isinstance(raw_packet_ref, Mapping):
            raise KernelError(required_fact_unknown("current task packet_ref is missing"))
        packet_pin = self._parse_ref(raw_packet_ref, "execution_packet")
        packets, _ = self.queries.current_records_at(
            ("execution_packet",),
            as_of_seq,
            object_refs=((packet_pin.object_type, packet_pin.object_id),),
            limit=1,
        )
        if not packets:
            raise KernelError(required_fact_unknown("current execution_packet is missing for task"))
        packet = packets[0]
        packet_payload = packet["payload"]
        packet_task = packet_payload.get("task_ref")
        if not isinstance(packet_task, Mapping):
            raise KernelError(required_fact_unknown("execution_packet task_ref is missing"))
        packet_task_ref = self._parse_ref(packet_task, "task")
        if packet_task_ref.object_id != task_ref.object_id:
            raise KernelError(invalid_input("execution_packet belongs to another task"))
        if packet["revision_id"] != packet_pin.revision_id:
            stale_pins.append(self._stale_pin("task.packet_ref", packet_pin, packet["revision_id"]))
        return task, task_ref, packet, stale_pins

    def _collect_pinned_records(
        self,
        request: Mapping[str, Any],
        packet_payload: Mapping[str, Any],
        as_of_seq: int,
        stale_pins: list[dict[str, Any]],
    ) -> dict[str, list[dict[str, Any]]]:
        selected: dict[str, list[dict[str, Any]]] = {}
        pin_specs = (
            ("requirement", "requirement_refs", "requirement", True),
            ("acceptance", "acceptance_refs", "acceptance", True),
            ("design", "design_ref", "design", True),
            ("environment", "environment_ref", "scope", False),
        )
        for object_type, payload_key, section_id, required in pin_specs:
            pins = self._packet_refs(packet_payload, payload_key, object_type)
            if not pins:
                if section_id in request["include"] and required:
                    raise KernelError(
                        required_fact_unknown(f"current {object_type} is mandatory but missing")
                    )
                continue
            pin_types = {pin.object_type for pin in pins}
            records, more = self.queries.current_records_at(
                pin_types,
                as_of_seq,
                object_refs={(pin.object_type, pin.object_id) for pin in pins},
                limit=MAX_PACKET_REFS,
            )
            if more:
                raise KernelError(required_fact_unknown(f"too many current {object_type} refs to render"))
            records_by_id = {
                (row["object_type"], row["object_id"]): row for row in records
            }
            for pin in pins:
                record = records_by_id.get((pin.object_type, pin.object_id))
                if record is None:
                    if section_id in request["include"] and required:
                        raise KernelError(
                            required_fact_unknown(f"current {object_type} is missing at as_of_seq")
                        )
                    continue
                selected.setdefault(object_type, []).append(record)
                if pin.revision_id != record["revision_id"]:
                    stale_pins.append(
                        self._stale_pin(f"packet.{payload_key}", pin, record["revision_id"])
                    )
        return selected

    def _resolve_attempt(
        self, request: Mapping[str, Any], task_ref: ObjectRef, as_of_seq: int
    ) -> tuple[dict[str, Any] | None, str]:
        attempt_ref = request.get("attempt_ref")
        if attempt_ref is not None:
            attempts, _ = self.queries.current_records_at(
                ("attempt",), as_of_seq, object_ids=(attempt_ref.object_id,), limit=1
            )
            attempt = attempts[0] if attempts else None
            if attempt is None:
                raise KernelError(invalid_input("attempt_ref is not a current attempt of the task"))
            if self._ref_id(attempt["payload"].get("task_ref")) != task_ref.object_id:
                raise KernelError(invalid_input("attempt_ref is not a current attempt of the task"))
            if attempt["revision_id"] != attempt_ref.revision_id:
                raise KernelError(evidence_stale("attempt_ref moved since the supplied revision"))
        else:
            attempts, _ = self.queries.current_records_at(
                ("attempt",),
                as_of_seq,
                payload_ref_field="task_ref",
                payload_ref_ids=(task_ref.object_id,),
                limit=1,
                newest_first=True,
            )
            attempt = attempts[0] if attempts else None
        return attempt, attempt["object_id"] if attempt else "none"

    def _collect_verification(
        self,
        attempt: dict[str, Any] | None,
        attempt_id: str,
        as_of_seq: int,
        selected: dict[str, list[dict[str, Any]]],
    ) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        verification_rows, _ = self.queries.current_records_at(
            ("verification",),
            as_of_seq,
            payload_ref_field="attempt_ref",
            payload_ref_ids=(attempt_id,) if attempt is not None else (),
            limit=1,
            newest_first=True,
        )
        verification = verification_rows[0] if verification_rows else None
        if verification is not None:
            selected["verification"] = [verification]
        operation_rows: list[dict[str, Any]] = []
        if attempt is not None:
            operation_rows, more = self.queries.current_records_at(
                ("verification_operation",),
                as_of_seq,
                payload_ref_field="attempt_ref",
                payload_ref_ids=(attempt_id,),
                payload_status="unknown",
                limit=MAX_VERIFICATION_OPERATION_ROWS,
            )
            if more:
                raise KernelError(
                    required_fact_unknown("too many unknown verification operations to render safely")
                )
        unknown_ops = self._unknown_verification_ops(operation_rows, {attempt_id} if attempt else set())
        return operation_rows, unknown_ops

    def _attach_section_refs(
        self,
        sections: dict[str, _SectionDraft],
        task: Mapping[str, Any],
        packet: Mapping[str, Any],
        selected: Mapping[str, Iterable[Mapping[str, Any]]],
        stale_pins: list[dict[str, Any]],
        operation_rows: Iterable[Mapping[str, Any]],
    ) -> None:
        self._put_ref(sections, "header", task)
        self._put_ref(sections, "header", packet)
        for records in selected.values():
            for record in records:
                if any(
                    pin["object_type"] == record["object_type"]
                    and pin["object_id"] == record["object_id"]
                    for pin in stale_pins
                ):
                    self._put_ref(sections, "header", record)
        for object_type, records in selected.items():
            section_id = {
                "task": "task",
                "requirement": "requirement",
                "acceptance": "acceptance",
                "design": "design",
                "environment": "scope",
                "attempt": "verification",
                "verification": "verification",
            }.get(object_type)
            for record in records:
                if section_id in sections:
                    self._put_ref(sections, section_id, record)
        self._put_ref(sections, "task", packet)
        self._put_ref(sections, "scope", packet)
        for operation in operation_rows:
            self._put_ref(sections, "header", operation)
            self._put_ref(sections, "verification", operation)

    def _fill_sections(
        self,
        sections: dict[str, _SectionDraft],
        request: Mapping[str, Any],
        task: Mapping[str, Any],
        packet: Mapping[str, Any],
        selected: Mapping[str, Iterable[Mapping[str, Any]]],
        attempt_id: str,
        unknown_ops: list[dict[str, Any]],
        stale_pins: list[dict[str, Any]],
        as_of_seq: int,
    ) -> None:
        self._build_section_lines(
            sections,
            request,
            task,
            packet,
            selected,
            attempt_id,
            unknown_ops,
            stale_pins,
        )
        self._add_mandatory_refs(sections, request["mandatory_refs"], as_of_seq)
        related_ids = {
            record["object_id"] for records in selected.values() for record in records
        }
        if "changes" in sections:
            self._add_changes(sections["changes"], related_ids, request.get("since"), as_of_seq)
        if "decisions" in sections:
            decisions, more = self.queries.current_records_at(
                ("approval", "decision", "design_decision", "delivery_snapshot"),
                as_of_seq,
                any_payload_ref_ids=related_ids,
                limit=MAX_DECISION_ROWS,
                newest_first=True,
            )
            self._add_decisions(sections["decisions"], decisions, more)

    def _assemble_card(
        self,
        request: Mapping[str, Any],
        task_ref: ObjectRef,
        attempt_id: str,
        sections: dict[str, _SectionDraft],
        unknown_ops: list[dict[str, Any]],
        stale_pins: list[dict[str, Any]],
        as_of_seq: int,
    ) -> dict[str, Any]:
        rendered, meta = self._fit_sections(sections, request)
        refs = self._dedup_refs(
            ref for section in rendered for ref in section["_refs"]
        )
        basis_digest = sha256_digest(
            {
                "as_of_seq": str(as_of_seq),
                "refs": [
                    {
                        "object_type": ref["object_type"],
                        "object_id": ref["object_id"],
                        "revision_id": ref["revision_id"],
                        "digest": ref["digest"],
                    }
                    for ref in refs
                ],
                "renderer_version": RENDERER_VERSION,
            }
        )
        card = "\n\n".join(section["text"] for section in rendered)
        render_digest = sha256_digest({"card": card, "renderer_version": RENDERER_VERSION})
        stable_prefix = rendered[0]["text"]
        tail = "\n\n".join(
            section["text"] for section in rendered if section["section_id"] in {"changes", "decisions"}
        )
        card_tokens = self.meter.estimate_tokens(card)
        token_estimation = "exact" if self.meter.is_exact() else "estimated"
        omitted_refs = [
            {"section": section["section_id"], "reason": reason}
            for section in rendered
            for reason in section["omitted"]
        ]
        freshness = {
            "stale_refs": stale_pins,
            "omitted_refs": omitted_refs,
            "mandatory_missing": [],
            "unrecorded_change": False,
            "unknown_verification_ops": unknown_ops,
        }
        return {
            "schema_version": "2.0.0",
            "renderer_version": RENDERER_VERSION,
            "render_id": "render-" + render_digest[:24],
            "project_id": self.store.project_id,
            "task_id": task_ref.object_id,
            "attempt_id": attempt_id,
            "purpose": request["purpose"],
            "as_of_seq": str(as_of_seq),
            "token_budget": request["token_budget"],
            "token_estimation": token_estimation,
            "card": card,
            "card_tokens": card_tokens,
            "render_digest": render_digest,
            "basis_digest": basis_digest,
            "sections": [
                {
                    key: section[key]
                    for key in (
                        "section_id",
                        "stable",
                        "tokens",
                        "target_tokens",
                        "cap_tokens",
                        "truncated",
                        "omitted",
                        "refs",
                        "section_digest",
                    )
                }
                for section in rendered
            ],
            "envelope": {
                "envelope_id": "render-envelope-" + basis_digest[:20],
                "epoch": 1,
                "stable_prefix": stable_prefix,
                "stable_prefix_digest": sha256_digest({"stable_prefix": stable_prefix}),
                "tail": tail,
                "tail_digest": sha256_digest({"tail": tail}),
            },
            "freshness": freshness,
            "stale_pins": stale_pins,
            "unknown_verification_ops": unknown_ops,
            "render_meta": meta,
            "mandatory_refs": [ref.to_dict() for ref in request["mandatory_refs"]],
        }

    def _validate_request(self, payload: Mapping[str, Any], as_of_seq: int) -> dict[str, Any]:
        if not isinstance(payload, Mapping):
            raise KernelError(invalid_input("context.render payload must be an object"))
        try:
            task_ref = ObjectRef.from_dict(payload["task_ref"])
            attempt_ref = (
                ObjectRef.from_dict(payload["attempt_ref"])
                if payload.get("attempt_ref") is not None
                else None
            )
            mandatory_refs = tuple(ObjectRef.from_dict(item) for item in payload.get("mandatory_refs", ()))
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input("context.render references are invalid")) from exc
        if task_ref.object_type != "task":
            raise KernelError(invalid_input("task_ref must reference a task"))
        if attempt_ref is not None and attempt_ref.object_type != "attempt":
            raise KernelError(invalid_input("attempt_ref must reference an attempt"))
        if task_ref.project_id != self.store.project_id or any(
            ref.project_id != self.store.project_id for ref in (*mandatory_refs, *((attempt_ref,) if attempt_ref else ()))
        ):
            raise KernelError(scope_mismatch("context.render ref belongs to another project"))
        purpose = payload["purpose"]
        budget = payload["token_budget"]
        context_limit = payload["model_context_limit"]
        output_reserve = payload["output_reserve"]
        if budget > context_limit - output_reserve:
            raise KernelError(invalid_input("token_budget exceeds model_context_limit - output_reserve"))
        if budget > MAX_RENDER_TOKENS:
            raise KernelError(invalid_input(f"token_budget exceeds context.render limit {MAX_RENDER_TOKENS}"))
        if len(mandatory_refs) > MAX_MANDATORY_REFS:
            raise KernelError(invalid_input(f"mandatory_refs exceeds limit {MAX_MANDATORY_REFS}"))
        include = tuple(payload["include"])
        if "header" not in include or not ({"task", "requirement"} & set(include)):
            raise KernelError(invalid_input("include must contain header and task or requirement"))
        since = payload.get("since")
        since_seq = int(since["commit_seq"]) if since is not None else None
        if since_seq is not None and since_seq > as_of_seq:
            raise KernelError(invalid_input("since.commit_seq is ahead of as_of_seq"))
        return {
            "task_ref": task_ref,
            "attempt_ref": attempt_ref,
            "mandatory_refs": mandatory_refs,
            "purpose": purpose,
            "token_budget": budget,
            "model_context_limit": context_limit,
            "output_reserve": output_reserve,
            "include": tuple(name for name in SECTION_ORDER if name in include),
            "since": {"commit_seq": since_seq} if since_seq is not None else None,
        }

    def _packet_refs(
        self, payload: Mapping[str, Any], payload_key: str, expected_type: str
    ) -> list[ObjectRef]:
        raw = payload.get(payload_key)
        if raw is None:
            return []
        raw_refs = raw if isinstance(raw, list) else [raw]
        if len(raw_refs) > MAX_PACKET_REFS:
            raise KernelError(
                required_fact_unknown(f"execution_packet {payload_key} exceeds limit {MAX_PACKET_REFS}")
            )
        refs = []
        for item in raw_refs:
            if not isinstance(item, Mapping):
                raise KernelError(invalid_input(f"execution_packet {payload_key} ref is invalid"))
            refs.append(self._parse_ref(item, expected_type))
        return refs

    @staticmethod
    def _selected_rows(
        selected: Mapping[str, Iterable[Mapping[str, Any]]], object_type: str
    ) -> tuple[Mapping[str, Any], ...]:
        rows = selected.get(object_type, ())
        return tuple(rows)

    def _build_section_lines(
        self,
        sections: dict[str, _SectionDraft],
        request: Mapping[str, Any],
        task: Mapping[str, Any],
        packet: Mapping[str, Any],
        selected: Mapping[str, Iterable[Mapping[str, Any]]],
        attempt_id: str,
        unknown_ops: list[dict[str, Any]],
        stale_pins: list[dict[str, Any]],
    ) -> None:
        task_payload = task["payload"]
        if "header" in sections:
            self._line(sections["header"], "ledger authority: current recorded state only")
            self._line(sections["header"], "unrecorded chat instructions are outside this query")
            self._line(sections["header"], f"purpose: {self._value(request['purpose'])}")
            for stale in stale_pins:
                self._line(
                    sections["header"],
                    f"stale pin: {stale['source']} ({stale['object_type']}); current head used",
                    protected=True,
                )
            if unknown_ops:
                self._line(
                    sections["header"],
                    f"unknown verification operations: {len(unknown_ops)}; provider outcome unknown",
                    protected=True,
                )
        if "task" in sections:
            self._fields(sections["task"], task_payload, ("title", "goal", "description", "status", "phase", "mode"))
            self._line(sections["task"], "dispatch_packet: present")
            self._fields(sections["task"], packet["payload"], ("revoked",))
        if "requirement" in sections:
            requirements = self._selected_rows(selected, "requirement")
            for index, record in enumerate(requirements, 1):
                self._line(sections["requirement"], f"requirement {index}/{len(requirements)}")
                self._fields(
                    sections["requirement"],
                    record["payload"],
                    ("source_text", "negative_requirements", "assumptions",
                     "title", "summary", "statement", "description", "constraints", "success_criteria",
                     "acceptance_criteria", "confirmed_assumptions"),
                )
        if "acceptance" in sections:
            acceptances = self._selected_rows(selected, "acceptance")
            items = [
                item
                for record in acceptances
                for item in record["payload"].get("acceptance_items", ())
            ]
            self._line(sections["acceptance"], f"acceptance_records: {len(acceptances)}")
            self._line(sections["acceptance"], f"acceptance_items: {len(items)}")
            for item in items:
                self._line(sections["acceptance"], self._json(item))
        if "design" in sections:
            for record in self._selected_rows(selected, "design"):
                payload = record["payload"]
                self._fields(
                    sections["design"], payload,
                    ("rationale", "interface_refs", "selected_strategy_id"),
                )
                options = payload.get("options", ())
                selected_id = payload.get("selected_strategy_id")
                selected_option = next(
                    (item for item in options if item.get("strategy_id") == selected_id),
                    options[0] if options else None,
                )
                if selected_option is None:
                    continue
                self._fields(
                    sections["design"], selected_option,
                    ("strategy_id", "title", "hypothesis", "risks", "environment_requirements"),
                )
        if "scope" in sections:
            scope = packet["payload"].get("scope", {})
            self._fields(
                sections["scope"], scope,
                ("read_paths", "write_paths", "required_sandbox_level", "network_policy_ref"),
            )
            environments = (
                *self._selected_rows(selected, "environment"),
                *self._selected_rows(selected, "environment_probe"),
            )
            if environments:
                for env in environments:
                    self._fields(
                        sections["scope"], env["payload"],
                        ("status", "mode", "sandbox_level", "network_policy"),
                    )
            else:
                self._line(sections["scope"], "environment: no current environment report")
        if "verification" in sections:
            self._line(sections["verification"], f"attempt_id: {attempt_id}")
            verifications = self._selected_rows(selected, "verification")
            verification = verifications[0] if verifications else None
            if verification is None:
                self._line(sections["verification"], "latest verification: none")
            else:
                self._fields(
                    sections["verification"], verification["payload"],
                    ("result", "passed", "validity", "evidence_mode", "reasons", "incomplete_reasons"),
                )
                self._line(sections["verification"], f"checks: {len(verification['payload'].get('checks', ())) }")
            for operation in unknown_ops:
                self._line(sections["verification"], f"unknown operation: {operation['object_ref']['object_id']}")
        if "changes" in sections:
            if request.get("since") is None:
                self._line(sections["changes"], "since: first render")
            else:
                self._line(sections["changes"], f"since_commit_seq: {request['since']['commit_seq']}")
        if "decisions" in sections:
            self._line(sections["decisions"], "recorded decisions and approvals only")

    def _add_mandatory_refs(
        self, sections: dict[str, _SectionDraft], refs: Iterable[ObjectRef], as_of_seq: int
    ) -> None:
        refs = tuple(refs)
        if not refs:
            return
        rows, more = self.queries.current_records_at(
            {ref.object_type for ref in refs},
            as_of_seq,
            object_refs={(ref.object_type, ref.object_id) for ref in refs},
            limit=MAX_MANDATORY_REFS,
        )
        if more:
            raise KernelError(required_fact_unknown("mandatory refs exceed the bounded current-read limit"))
        by_identity = {(row["object_type"], row["object_id"]): row for row in rows}
        seen: set[tuple[str, str, str]] = set()
        for ref in refs:
            identity = (ref.object_type, ref.object_id, ref.revision_id)
            if identity in seen:
                continue
            seen.add(identity)
            row = by_identity.get((ref.object_type, ref.object_id))
            if row is None or ref.object_type in WORKBENCH_PRIVATE_TYPES or (
                ref.object_type == SEMANTIC_RECORD_TYPE
                and not semantic_scope_visible(row["payload"], self.session_id)
            ):
                raise KernelError(required_fact_unknown("mandatory ref body is missing at as_of_seq"))
            if row["revision_id"] != ref.revision_id:
                raise KernelError(evidence_stale("mandatory ref is stale at as_of_seq"))
            section_id = {
                "environment": "scope",
                "environment_probe": "scope",
                "attempt": "verification",
                "verification": "verification",
            }.get(ref.object_type, ref.object_type if ref.object_type in sections else "task")
            if section_id not in sections:
                section_id = next(iter(sections))
            self._put_ref(sections, section_id, {
                "object_type": ref.object_type,
                "object_id": ref.object_id,
                "revision_id": ref.revision_id,
                "digest": row["digest"],
            })
            self._line(sections[section_id], f"mandatory material: {self._json(row['payload'])}", protected=True)

    def _add_changes(
        self,
        section: _SectionDraft,
        related_ids: set[str],
        since: Mapping[str, Any] | None,
        as_of_seq: int,
    ) -> None:
        if since is None:
            return
        rows, more = self.queries.revisions_since(
            ("task", "execution_packet", "requirement", "acceptance", "design"),
            related_ids,
            since_seq=since["commit_seq"],
            as_of_seq=as_of_seq,
            limit=MAX_CHANGE_ROWS,
        )
        if not rows:
            self._line(section, "changed: none")
        for row in rows:
            self._put_ref_for_section(section, row)
            self._line(
                section,
                f"{row['object_type']} revision {row['revision_id']} at seq {row['commit_seq']}",
            )
        if more:
            self._line(section, f"[omitted changes beyond bounded limit {MAX_CHANGE_ROWS}]")

    def _add_decisions(
        self,
        section: _SectionDraft,
        current: Iterable[Mapping[str, Any]],
        more: bool,
    ) -> None:
        rows = list(current)
        rows.sort(key=lambda row: (row["commit_seq"], row["object_type"], row["object_id"]))
        if not rows:
            self._line(section, "decisions: none")
        for row in rows[:MAX_DECISION_ROWS]:
            self._put_ref_for_section(section, row)
            self._line(section, f"{row['object_type']}: {self._json(row['payload'])}")
        if more:
            self._line(section, f"[omitted decisions beyond bounded limit {MAX_DECISION_ROWS}]")

    def _fit_sections(
        self, sections: dict[str, _SectionDraft], request: Mapping[str, Any]
    ) -> tuple[list[dict[str, Any]], dict[str, Any]]:
        minimum_render = [
            self._render_section(name, sections[name], 1) for name in request["include"]
        ]
        minimum_card = "\n\n".join(section["text"] for section in minimum_render)
        minimum_card_tokens = self.meter.estimate_tokens(minimum_card)
        accepted: list[dict[str, Any]] | None = None
        accepted_step = 0
        resolver_rounds = 0
        for step in range(40, 0, -1):
            resolver_rounds += 1
            rendered = [self._render_section(name, sections[name], step) for name in request["include"]]
            card = "\n\n".join(section["text"] for section in rendered)
            tokens = self.meter.estimate_tokens(card)
            if tokens <= request["token_budget"]:
                accepted = rendered
                accepted_step = step
                break
        if accepted is None:
            raise KernelError(
                required_fact_unknown(
                    f"mandatory render material needs at least {minimum_card_tokens} estimated tokens; "
                    f"token_budget is {request['token_budget']}"
                )
            )
        card = "\n\n".join(section["text"] for section in accepted)
        tokens = self.meter.estimate_tokens(card)
        estimation = "exact" if self.meter.is_exact() else "estimated"
        return accepted, {
            "scale_step": accepted_step,
            "scale_steps": 40,
            "scale": f"{accepted_step}/40",
            "resolver_rounds": resolver_rounds,
            "min_card_tokens": max(1, minimum_card_tokens),
            "card_tokens_128_aligned": ((tokens + 127) // 128) * 128,
            "sections_requested": list(request["include"]),
            "sections_rendered": list(request["include"]),
            "token_estimation": estimation,
        }

    def _render_section(self, name: str, draft: _SectionDraft, step: int) -> dict[str, Any]:
        target = SECTION_TARGETS[name]
        cap = max(SECTION_MINS[name], target * step // 40)
        heading = f"[{name}]"
        protected_text = "\n".join([heading, *(value for value, protected in draft.lines if protected)])
        cap = max(cap, self.meter.estimate_tokens(protected_text))
        accepted: list[tuple[str, bool]] = [(heading, True)]
        omitted_count = 0
        for value, protected in draft.lines:
            text = value
            candidate = "\n".join([line for line, _ in accepted] + [text])
            if protected or self.meter.estimate_tokens(candidate) <= cap:
                accepted.append((text, protected))
                continue
            omitted_count += 1
        if omitted_count:
            while True:
                marker = f"[omitted {omitted_count} line(s); token budget]"
                lines = [line for line, _ in accepted] + [marker]
                text = "\n".join(lines)
                if self.meter.estimate_tokens(text) <= cap:
                    break
                optional_index = next(
                    (index for index in range(len(accepted) - 1, 0, -1) if not accepted[index][1]),
                    None,
                )
                if optional_index is None:
                    cap = self.meter.estimate_tokens(text)
                    break
                accepted.pop(optional_index)
                omitted_count += 1
        else:
            lines = [line for line, _ in accepted]
            text = "\n".join(lines)
        final_tokens = self.meter.estimate_tokens(text)
        if final_tokens > cap:
            cap = final_tokens
        omitted = ["token_budget"] * omitted_count
        refs = sorted(draft.refs.values(), key=self._ref_key)
        section_digest = sha256_digest(
            {
                "section_id": name,
                "text": text,
                "refs": [
                    {"object_ref": self._object_ref(ref), "digest": ref["digest"]}
                    for ref in refs
                ],
                "renderer_version": RENDERER_VERSION,
            }
        )
        return {
            "section_id": name,
            "stable": name == "header",
            "tokens": final_tokens,
            "target_tokens": target,
            "cap_tokens": cap,
            "truncated": bool(omitted),
            "omitted": omitted,
            "refs": [
                {"object_ref": self._object_ref(ref), "digest": ref["digest"]}
                for ref in refs
            ],
            "section_digest": section_digest,
            "text": text,
            "_refs": refs,
        }

    @staticmethod
    def _line(section: _SectionDraft, value: str, *, protected: bool = False) -> None:
        section.lines.append((value, protected))

    def _fields(
        self, section: _SectionDraft, payload: Mapping[str, Any], fields: Iterable[str]
    ) -> None:
        found = False
        for name in fields:
            if name in payload and payload[name] is not None:
                self._line(section, f"{name}: {self._value(payload[name])}")
                found = True
        if not found and not section.lines:
            self._line(section, "current value: none")

    def _put_ref(
        self, sections: Mapping[str, _SectionDraft], section_id: str, row: Mapping[str, Any]
    ) -> None:
        section = sections.get(section_id)
        if section is None:
            return
        self._put_ref_for_section(section, row)

    def _put_ref_for_section(self, section: _SectionDraft, row: Mapping[str, Any]) -> None:
        ref = {
            "project_id": self.store.project_id,
            "object_type": row["object_type"],
            "object_id": row["object_id"],
            "revision_id": row["revision_id"],
        }
        key = (ref["object_type"], ref["object_id"], ref["revision_id"])
        section.refs[key] = {**ref, "digest": row["digest"]}

    def _parse_ref(self, raw: Mapping[str, Any], expected_type: str) -> ObjectRef:
        try:
            ref = ObjectRef.from_dict(dict(raw))
        except (KeyError, TypeError, ValueError) as exc:
            raise KernelError(invalid_input(f"execution_packet {expected_type} ref is invalid")) from exc
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch(f"execution_packet {expected_type} ref crosses project scope"))
        allowed_types = {expected_type}
        if expected_type == "environment":
            allowed_types.add("environment_probe")
        if ref.object_type not in allowed_types:
            raise KernelError(invalid_input(f"execution_packet ref must reference {expected_type}"))
        return ref

    def _unknown_verification_ops(
        self, records: Iterable[Mapping[str, Any]], attempt_ids: set[str]
    ) -> list[dict[str, Any]]:
        found = []
        for row in records:
            payload = row["payload"]
            if payload.get("status") != "unknown":
                continue
            if self._ref_id(payload.get("attempt_ref")) not in attempt_ids:
                continue
            ref = self._ref(row)
            found.append(
                {
                    "object_ref": ref.to_dict(),
                    "status": "unknown",
                    "message": str((payload.get("error") or {}).get("message") or "provider result is unknown"),
                }
            )
        return sorted(found, key=lambda item: item["object_ref"]["object_id"])

    @staticmethod
    def _ref_id(value: Any) -> str | None:
        return str(value.get("object_id")) if isinstance(value, Mapping) and value.get("object_id") else None

    def _ref(self, row: Mapping[str, Any]) -> ObjectRef:
        return ObjectRef(
            self.store.project_id,
            row["object_type"],
            row["object_id"],
            row["revision_id"],
        )

    @staticmethod
    def _stale_pin(source: str, pin: ObjectRef, current_revision: str) -> dict[str, Any]:
        return {
            "source": source,
            "object_type": pin.object_type,
            "object_id": pin.object_id,
            "pinned_revision_id": pin.revision_id,
            "current_revision_id": current_revision,
        }

    def _value(self, value: Any) -> str:
        if isinstance(value, str):
            return value
        if isinstance(value, (dict, list, tuple)):
            return self._json(value)
        if value is None:
            return "-"
        return str(value)

    def _json(self, value: Any) -> str:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))

    @staticmethod
    def _object_ref(ref: Mapping[str, Any]) -> dict[str, str]:
        return {
            key: str(ref[key])
            for key in ("project_id", "object_type", "object_id", "revision_id")
        }

    @staticmethod
    def _ref_key(ref: Mapping[str, Any]) -> tuple[str, str, str, str]:
        return (ref["object_type"], ref["object_id"], ref["revision_id"], ref["digest"])

    @staticmethod
    def _dedup_refs(refs: Iterable[Mapping[str, Any]]) -> list[dict[str, Any]]:
        by_key = {
            (ref["object_type"], ref["object_id"], ref["revision_id"], ref["digest"]): dict(ref)
            for ref in refs
        }
        return [by_key[key] for key in sorted(by_key)]
