"""Store-backed module exchange and cooperative file reservations for trusted hosts.

The host supplies authenticated workspace/module session bindings, chooses when
to deliver committed notices, and enforces its own file execution boundary.
"""

from __future__ import annotations

import re
import unicodedata
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Any

from ..contracts import sha256_digest
from ..contracts.dto import CommandContext, CommandReceipt, Cursor, ObjectRef, ResolvedScope
from ..contracts.errors import (
    KernelError,
    SafeDetail,
    invalid_input,
    permission_denied,
    reference_not_found,
    scope_mismatch,
    stale_revision,
)
from ..data.queries.service import QueryService
from ..data.queries.watermarks import ReadEnvelope
from ..data.store.store import Store
from ..data.store.uow import Handles, UnitOfWork
from ..domain.attempt.scope_boundary import validate_relative_file_path
from .security import require_scope

_EXCHANGE = "model_exchange"
_RESERVATION = "module_file_reservation"
_MODULE_ID = re.compile(r"[a-z][a-z0-9_-]{0,47}")
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}")
_SEQUENCE = re.compile(r"(?:0|[1-9][0-9]{0,18})")
_EVENT_KINDS = frozenset(
    {"model_exchange.question", "model_exchange.answer", "model_exchange.close"}
)


@dataclass(frozen=True)
class ExchangeFrame:
    as_of_seq: str
    selected_refs: tuple[ObjectRef, ...]

    def to_dict(self) -> dict[str, Any]:
        if not isinstance(self.as_of_seq, str) or not _SEQUENCE.fullmatch(self.as_of_seq):
            raise KernelError(invalid_input("exchange frame requires a decimal Store watermark"))
        if (
            not isinstance(self.selected_refs, tuple)
            or not 1 <= len(self.selected_refs) <= 64
            or any(not isinstance(ref, ObjectRef) for ref in self.selected_refs)
        ):
            raise KernelError(invalid_input("exchange frame requires 1 to 64 exact revision refs"))
        if len(set(self.selected_refs)) != len(self.selected_refs):
            raise KernelError(invalid_input("exchange frame repeats an exact revision ref"))
        return {
            "as_of_seq": self.as_of_seq,
            "selected_refs": [ref.to_dict() for ref in self.selected_refs],
        }


@dataclass(frozen=True)
class ExchangeNotice:
    cursor: Cursor
    revision_ref: ObjectRef
    digest: str
    kind: str
    status: str
    actor_module: str
    notification_module: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "cursor": self.cursor.to_dict(),
            "revision_ref": self.revision_ref.to_dict(),
            "digest": self.digest,
            "kind": self.kind,
            "status": self.status,
            "actor_module": self.actor_module,
            "notification_module": self.notification_module,
        }


@dataclass(frozen=True)
class ExchangeNoticePage:
    as_of_seq: str
    next_cursor: Cursor
    notices: tuple[ExchangeNotice, ...]
    has_more: bool

    def to_dict(self) -> dict[str, Any]:
        return {
            "as_of_seq": self.as_of_seq,
            "next_cursor": self.next_cursor.to_dict(),
            "notices": [notice.to_dict() for notice in self.notices],
            "has_more": self.has_more,
        }


def _identifier(value: str | None, label: str) -> str:
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise KernelError(invalid_input(f"invalid {label}"))
    return value


def _body(value: str) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > 8_192:
        raise KernelError(invalid_input("exchange body requires 1 to 8192 characters"))
    try:
        value.encode("utf-8")
    except UnicodeError as exc:
        raise KernelError(invalid_input("exchange body must be valid Unicode")) from exc
    return value


def _path_key(path: str) -> str:
    return unicodedata.normalize("NFC", path).casefold()


def _overlap(first: str, second: str) -> bool:
    return first == second or first.startswith(second + "/") or second.startswith(first + "/")


def _paths(values: Sequence[str], *, required: bool) -> tuple[str, ...]:
    if not isinstance(values, (tuple, list)) or not int(required) <= len(values) <= 64:
        raise KernelError(invalid_input("file paths must be an array of at most 64 literal paths"))
    paths = tuple(sorted(validate_relative_file_path(value) for value in values))
    try:
        for path in paths:
            path.encode("utf-8")
    except UnicodeError as exc:
        raise KernelError(invalid_input("file paths must be valid Unicode")) from exc
    keys = [_path_key(path) for path in paths]
    if any(_overlap(key, other) for index, key in enumerate(keys) for other in keys[:index]):
        raise KernelError(invalid_input("file paths must identify distinct, non-overlapping files"))
    return paths


class ModelExchangeService:
    """Explicitly assembled in-process API for the trusted workspace host."""

    def __init__(self, store: Store, participants: Mapping[str, ResolvedScope]):
        if not participants:
            raise KernelError(invalid_input("at least one trusted module binding is required"))
        self.store = store
        self._participants = dict(participants)
        self._sessions: dict[tuple[str, str], str] = {}
        workspaces = set()
        for module, scope in self._participants.items():
            if not isinstance(module, str) or not _MODULE_ID.fullmatch(module):
                raise KernelError(invalid_input("invalid module id in exchange binding"))
            require_scope(store, scope)
            session_id = _identifier(scope.session_id, "session id")
            workspaces.add(_identifier(scope.workspace_id, "workspace id"))
            session = (scope.principal_id, session_id)
            if session in self._sessions:
                raise KernelError(invalid_input("a trusted session cannot represent two modules"))
            self._sessions[session] = module
        if len(workspaces) != 1:
            raise KernelError(scope_mismatch("exchange bindings must share one workspace"))
        self.workspace_id = workspaces.pop()

    def _module(self, scope: ResolvedScope, capability: str) -> str:
        require_scope(self.store, scope, capability)
        if scope.workspace_id != self.workspace_id:
            raise KernelError(scope_mismatch("exchange caller is in another workspace"))
        module = self._sessions.get((scope.principal_id, scope.session_id))
        if module is None or not self._participants[module].has(capability):
            raise KernelError(permission_denied("exchange caller has no authorized module binding"))
        return module

    def _envelope(self) -> ReadEnvelope:
        return ReadEnvelope(self.store.conn, self.store.project_id, self.store.store_id)

    def _validate_frame(self, frame: ExchangeFrame) -> None:
        as_of = self._envelope().resolve_as_of(frame.as_of_seq)
        for ref in frame.selected_refs:
            if ref.project_id != self.store.project_id:
                raise KernelError(scope_mismatch("exchange frame references another project"))
            if self.store.get_revision(ref, as_of_seq=as_of) is None:
                raise KernelError(
                    reference_not_found("exchange frame revision is unavailable at its watermark")
                )

    def _execute(
        self,
        scope: ResolvedScope,
        module: str,
        command: str,
        key: str,
        body: dict[str, Any],
        write: Callable[[Handles], None],
    ) -> CommandReceipt:
        _identifier(key, "idempotency key")
        namespace = {"workspace_id": self.workspace_id, "module_id": module}
        context = CommandContext(
            scope,
            command,
            "exchange-" + sha256_digest({**namespace, "key": key}),
            sha256_digest({**namespace, "command": command, "body": body}),
        )
        return UnitOfWork(self.store, context, command).execute(write)

    def _current(self, kind: str, object_id: str) -> tuple[ObjectRef | None, str]:
        head = self.store.get_head(kind, object_id, "current")
        if head is None:
            return None, "0"
        ref = ObjectRef(self.store.project_id, kind, object_id, head["revision_id"])
        return ref, str(head["head_version"])

    def _revision(self, ref: ObjectRef, kind: str) -> dict[str, Any]:
        if ref.project_id != self.store.project_id:
            raise KernelError(scope_mismatch("revision references another project"))
        row = self.store.get_revision(ref) if ref.object_type == kind else None
        if row is None or row["payload_schema"] != kind + ".v1":
            raise KernelError(reference_not_found("exchange or reservation revision was not found"))
        if row["payload"]["workspace_id"] != self.workspace_id:
            raise KernelError(scope_mismatch("revision references another workspace"))
        return row

    def _publish(
        self,
        handles: Handles,
        kind: str,
        object_id: str,
        payload: dict[str, Any],
        parent: ObjectRef | None,
        expected_version: str,
        event: str,
    ) -> None:
        ref = handles.records.append_revision(kind, object_id, payload, kind + ".v1", parent)
        handles.records.publish_head(ref, "current", expected_version)
        handles.outcome.object_refs = (ref,)
        handles.audit(event)

    def _exchange_object_id(self, exchange_id: str) -> str:
        return "exchange-" + sha256_digest(
            [self.workspace_id, _identifier(exchange_id, "exchange id")]
        )

    def ask(
        self,
        scope: ResolvedScope,
        exchange_id: str,
        recipient_module: str,
        body: str,
        frame: ExchangeFrame,
        *,
        idempotency_key: str,
        files: Sequence[str] = (),
    ) -> CommandReceipt:
        module = self._module(scope, "model_exchange.write")
        object_id = self._exchange_object_id(exchange_id)
        if (
            not isinstance(recipient_module, str)
            or recipient_module == module
            or recipient_module not in self._participants
        ):
            raise KernelError(
                invalid_input("question requires a different registered target module")
            )
        payload = {
            "workspace_id": self.workspace_id,
            "exchange_id": exchange_id,
            "kind": "question",
            "status": "open",
            "question_ref": None,
            "answer_refs": [],
            "asker_module": module,
            "recipient_module": recipient_module,
            "notification_module": recipient_module,
            "actor_module": module,
            "actor_principal": scope.principal_id,
            "body": _body(body),
            "context": frame.to_dict(),
            "files": list(_paths(files, required=False)),
        }

        def write(handles: Handles) -> None:
            self._validate_frame(frame)
            self._publish(
                handles, _EXCHANGE, object_id, payload, None, "0", "model_exchange.question"
            )

        return self._execute(scope, module, "model_exchange.ask", idempotency_key, payload, write)

    def answer(
        self,
        scope: ResolvedScope,
        question_ref: ObjectRef,
        body: str,
        frame: ExchangeFrame,
        *,
        expected_head_version: str,
        idempotency_key: str,
    ) -> CommandReceipt:
        return self._update(
            scope,
            question_ref,
            body,
            frame,
            "answer",
            "answered",
            expected_head_version,
            idempotency_key,
        )

    def close(
        self,
        scope: ResolvedScope,
        question_ref: ObjectRef,
        body: str,
        frame: ExchangeFrame,
        *,
        expected_head_version: str,
        idempotency_key: str,
        cancelled: bool = False,
    ) -> CommandReceipt:
        if type(cancelled) is not bool:
            raise KernelError(invalid_input("cancelled must be a boolean"))
        return self._update(
            scope,
            question_ref,
            body,
            frame,
            "close",
            "cancelled" if cancelled else "closed",
            expected_head_version,
            idempotency_key,
        )

    def _update(
        self,
        scope: ResolvedScope,
        question_ref: ObjectRef,
        body: str,
        frame: ExchangeFrame,
        kind: str,
        status: str,
        expected_version: str,
        key: str,
    ) -> CommandReceipt:
        module = self._module(scope, "model_exchange.write")
        if not isinstance(expected_version, str) or not _SEQUENCE.fullmatch(expected_version):
            raise KernelError(invalid_input("expected head version must be a decimal string"))
        operation = {
            "question_ref": question_ref.to_dict(),
            "body": _body(body),
            "context": frame.to_dict(),
            "expected_version": expected_version,
            "status": status,
        }

        def write(handles: Handles) -> None:
            question = self._revision(question_ref, _EXCHANGE)["payload"]
            if question["kind"] != "question":
                raise KernelError(
                    invalid_input("exchange update requires the original question ref")
                )
            asker, recipient = question["asker_module"], question["recipient_module"]
            actor, target = (recipient, asker) if kind == "answer" else (asker, recipient)
            if module != actor:
                raise KernelError(
                    permission_denied("this module cannot perform the exchange update")
                )
            parent, version = self._current(_EXCHANGE, question_ref.object_id)
            if parent is None or version != expected_version:
                raise KernelError(stale_revision("exchange head changed"))
            current = self._revision(parent, _EXCHANGE)["payload"]
            if current["status"] in {"closed", "cancelled"}:
                raise KernelError(stale_revision("exchange is already terminal"))
            self._validate_frame(frame)
            answers = list(current["answer_refs"])
            if current["kind"] == "answer":
                answers.append(parent.to_dict())
            payload = {
                **question,
                "kind": kind,
                "status": status,
                "question_ref": operation["question_ref"],
                "answer_refs": answers,
                "notification_module": target,
                "actor_module": module,
                "actor_principal": scope.principal_id,
                "body": operation["body"],
                "context": operation["context"],
            }
            self._publish(
                handles,
                _EXCHANGE,
                question_ref.object_id,
                payload,
                parent,
                version,
                f"model_exchange.{kind}",
            )

        return self._execute(scope, module, f"model_exchange.{kind}", key, operation, write)

    def read_revision(self, scope: ResolvedScope, ref: ObjectRef) -> dict[str, Any]:
        module = self._module(scope, "model_exchange.read")
        row = self._revision(ref, _EXCHANGE)
        payload = row["payload"]
        if module not in {payload["asker_module"], payload["recipient_module"]}:
            raise KernelError(permission_denied("this module is not an exchange participant"))
        return {"object_ref": ref.to_dict(), **row}

    def read_current(self, scope: ResolvedScope, exchange_id: str) -> dict[str, Any]:
        self._module(scope, "model_exchange.read")
        ref, version = self._current(_EXCHANGE, self._exchange_object_id(exchange_id))
        if ref is None:
            raise KernelError(reference_not_found("exchange does not exist"))
        return {**self.read_revision(scope, ref), "head_version": version}

    def read_notices(
        self, scope: ResolvedScope, after: Cursor, *, as_of_seq: str | None = None, limit: int = 100
    ) -> ExchangeNoticePage:
        module = self._module(scope, "model_exchange.read")
        as_of = self._envelope().resolve_as_of(as_of_seq)
        if int(after.commit_seq) > as_of or type(limit) is not int or not 1 <= limit <= 1000:
            raise KernelError(invalid_input("notice cursor or page limit is outside its range"))
        events = QueryService(self.store).events_read(
            after, as_of_seq=as_of, limit=min(limit + 1, 1000)
        )
        has_more = len(events) > limit or len(events) == limit == 1000
        cursor = after
        notices = []
        for event in events[:limit]:
            cursor = Cursor(event["commit_seq"], event["event_index"])
            if event["event_type"] not in _EVENT_KINDS:
                continue
            ref = ObjectRef.from_dict(event["object_refs"][0])
            row = self.store.get_revision(ref, as_of_seq=as_of)
            if row is None:
                raise KernelError(reference_not_found("committed exchange notice has no revision"))
            payload = row["payload"]
            if (
                payload["workspace_id"] == self.workspace_id
                and payload["notification_module"] == module
            ):
                notices.append(
                    ExchangeNotice(
                        cursor,
                        ref,
                        row["digest"],
                        payload["kind"],
                        payload["status"],
                        payload["actor_module"],
                        payload["notification_module"],
                    )
                )
        return ExchangeNoticePage(str(as_of), cursor, tuple(notices), has_more)

    def _reservation_id(self, module: str) -> str:
        return "files-" + sha256_digest([self.workspace_id, module])

    def current_file_reservation(self, scope: ResolvedScope) -> ObjectRef | None:
        module = self._module(scope, "model_exchange.read")
        ref, _ = self._current(_RESERVATION, self._reservation_id(module))
        if ref is not None and self._revision(ref, _RESERVATION)["payload"]["status"] == "active":
            return ref
        return None

    def reserve_files(
        self, scope: ResolvedScope, files: Sequence[str], *, idempotency_key: str
    ) -> CommandReceipt:
        module = self._module(scope, "model_exchange.write")
        paths = _paths(files, required=True)
        keys = tuple(_path_key(path) for path in paths)
        object_id = self._reservation_id(module)
        payload = {
            "workspace_id": self.workspace_id,
            "module_id": module,
            "paths": list(paths),
            "status": "active",
        }

        def write(handles: Handles) -> None:
            for reservation_id in self.store.current_head_ids(_RESERVATION):
                ref, _ = self._current(_RESERVATION, reservation_id)
                row = self.store.get_revision(ref) if ref is not None else None
                if row is None or row["payload_schema"] != _RESERVATION + ".v1":
                    raise KernelError(
                        reference_not_found("current file reservation has no valid revision")
                    )
                active = row["payload"]
                if active["workspace_id"] != self.workspace_id or active["status"] != "active":
                    continue
                claimed = [_path_key(path) for path in active["paths"]]
                if reservation_id == object_id or any(
                    _overlap(path, other) for path in keys for other in claimed
                ):
                    raise KernelError(
                        replace(
                            stale_revision(
                                "shared file reservation conflicts with an active reservation"
                            ),
                            safe_details=(SafeDetail("holder_module", active["module_id"]),),
                            related_refs=(ref,),
                            recovery_action="coordinate with the holding module and retry with a new key after release",
                        )
                    )
            parent, version = self._current(_RESERVATION, object_id)
            self._publish(
                handles, _RESERVATION, object_id, payload, parent, version, "module_files.reserved"
            )

        return self._execute(scope, module, "module_files.reserve", idempotency_key, payload, write)

    def release_files(
        self, scope: ResolvedScope, reservation_ref: ObjectRef, *, idempotency_key: str
    ) -> CommandReceipt:
        module = self._module(scope, "model_exchange.write")
        object_id = self._reservation_id(module)

        def write(handles: Handles) -> None:
            if reservation_ref.object_id != object_id:
                raise KernelError(
                    permission_denied("a module can release only its own reservation")
                )
            payload = self._revision(reservation_ref, _RESERVATION)["payload"]
            parent, version = self._current(_RESERVATION, object_id)
            if parent != reservation_ref or payload["status"] != "active":
                raise KernelError(
                    stale_revision("file reservation is no longer active at this revision")
                )
            self._publish(
                handles,
                _RESERVATION,
                object_id,
                {**payload, "status": "released"},
                parent,
                version,
                "module_files.released",
            )

        return self._execute(
            scope, module, "module_files.release", idempotency_key, reservation_ref.to_dict(), write
        )
