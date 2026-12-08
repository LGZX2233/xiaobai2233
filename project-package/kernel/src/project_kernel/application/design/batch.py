"""records.commit_batch: one UnitOfWork, one commit_seq, one receipt.

The batch is atomic: every item runs through the same ``DesignService`` ops on
the same transaction connection (so an item may read revisions/heads written by
an earlier item of the same batch), and any business failure rolls the whole
transaction back and commits a single rejected receipt with the failing item
index and command in the message prefix. Replaying the same outer idempotency
key returns the original receipt only; it never replays the item list.

Invariants kept from design §2.4:

* items are 1..100 and the JCS-serialized batch is <= 262144 bytes (explicit
  BATCH_TOO_LARGE/INVALID_INPUT, never a silent truncation);
* only the batch whitelist may run; human-only and externally-effectful
  commands stay outside the batch surface at the schema layer *and* here;
* the batch does not widen capability: the outer trusted context only needs a
  project-bound read scope, and every item re-checks its own
  ``COMMAND_CAPABILITIES`` entry through ``require_scope``;
* one audit event ``records.batch_committed`` and one outbox delta
  (``consumer=context``, ``effect_id=commit-<commit_seq>``,
  ``effect_kind=records.changed``) are written in the same transaction.

Per-item ``CommandContext`` objects are internal construction aids only: the
receipt is the outer batch receipt and item contexts are never persisted.
"""

from __future__ import annotations

import json
import uuid
from typing import Any, Mapping

from ...contracts.digest import canonicalize, sha256_digest
from ...contracts.dto import CommandContext, ExpectedHead, ObjectRef
from ...contracts.errors import (
    BlockError,
    KernelError,
    invalid_input,
    permission_denied,
    scope_mismatch,
)
from ...data.store.records import Records
from ...data.store.store import Store
from ...data.store.uow import UnitOfWork
from ..security import require_scope
from .service import BATCH_REUSABLE_COMMANDS, DesignService

MAX_BATCH_ITEMS = 100
MAX_BATCH_BYTES = 262144

#: Stable error code for a size/count limit that only the service can see
#: (the 1..100 item count is also enforced by the v1_1 payload schema).
BATCH_TOO_LARGE = "BATCH_TOO_LARGE"


def batch_too_large(message: str) -> BlockError:
    return BlockError(
        code=BATCH_TOO_LARGE,
        message=message,
        retryable=False,
        category="input",
        safe_details=(),
        recovery_action="split the batch or reduce the per-item payload size",
        related_refs=(),
    )


def _prefixed(index: int, command: str, error: BlockError) -> BlockError:
    return BlockError(
        code=error.code,
        message=f"batch item {index} ({command}): {error.message}",
        retryable=error.retryable,
        category=error.category,
        safe_details=error.safe_details,
        recovery_action=error.recovery_action,
        related_refs=error.related_refs,
    )


def _item_idempotency_key(outer_key: str, index: int) -> str:
    # v1 CommandContext ids allow [A-Za-z0-9._:-] only, so the design's
    # "{outer}#{index}" spelling is not constructible; ":" keeps the same
    # outer-scoped, per-item uniqueness. The key is never persisted per item.
    candidate = f"{outer_key}:{index}"
    if len(candidate) <= 128:
        return candidate
    return f"{outer_key[: 128 - len(str(index)) - 1]}:{index}"


class _BatchRecords(Records):
    """Keep every revision while storing one final pointer snapshot per commit."""

    def publish_head(self, object_ref, pointer_name, expected_head_version=None):
        # Uncommitted intermediate pointer states are not visible to readers.
        # Removing only this transaction's history row lets the base CAS path
        # enforce every ordered update without changing the frozen v1 writer.
        self.conn.execute(
            "DELETE FROM head_history WHERE project_id=? AND type=? AND object_id=?"
            " AND pointer_name=? AND commit_seq=?",
            (object_ref.project_id, object_ref.object_type, object_ref.object_id,
             pointer_name, self.commit_seq),
        )
        return super().publish_head(object_ref, pointer_name, expected_head_version)


class RecordsBatchService:
    def __init__(
        self,
        store: Store,
        design: DesignService,
        *,
        command_capabilities: Mapping[str, str],
        batch_commands: frozenset[str] = BATCH_REUSABLE_COMMANDS,
    ):
        self.store = store
        self.design = design
        self.command_capabilities = dict(command_capabilities)
        self.batch_commands = frozenset(batch_commands)

    # -- helpers -----------------------------------------------------------
    def _item_context(
        self, outer: CommandContext, index: int, item: Mapping[str, Any]
    ) -> CommandContext:
        command = item["command"]
        raw_heads = item.get("expected_heads", ())
        expected: list[ExpectedHead] = []
        for raw in raw_heads:
            head = ExpectedHead(
                ObjectRef.from_dict(raw["object_ref"]),
                raw["pointer_name"],
                raw["expected_head_version"],
            )
            if head.object_ref.project_id != outer.scope.project_id:
                raise KernelError(scope_mismatch("expected head belongs to another project"))
            expected.append(head)
        input_hash = sha256_digest(
            {
                "command": command,
                "expected_heads": [h.to_dict() for h in expected],
                "payload": item["payload"],
            }
        )
        return CommandContext(
            scope=outer.scope,
            command_id="cmd-" + uuid.uuid4().hex[:12],
            idempotency_key=_item_idempotency_key(outer.idempotency_key, index),
            input_hash=input_hash,
            expected_heads=tuple(expected),
        )

    def _check_limits(self, payload: Mapping[str, Any], items: list[Any]) -> None:
        if len(items) > MAX_BATCH_ITEMS:
            raise KernelError(
                batch_too_large(
                    f"records.commit_batch accepts at most {MAX_BATCH_ITEMS} items, "
                    f"got {len(items)}"
                )
            )
        try:
            size = len(canonicalize(payload))
        except (TypeError, ValueError) as exc:  # pragma: no cover - envelope prevents this
            raise KernelError(invalid_input("records.commit_batch payload is not JSON")) from exc
        if size > MAX_BATCH_BYTES:
            raise KernelError(
                batch_too_large(
                    f"records.commit_batch payload is {size} canonical bytes; "
                    f"the limit is {MAX_BATCH_BYTES}"
                )
            )

    # -- entry -------------------------------------------------------------
    def commit_batch(self, outer: CommandContext, payload: Mapping[str, Any]) -> dict[str, Any]:
        raw_items = payload.get("items")
        if not isinstance(raw_items, list) or not raw_items:
            raise KernelError(
                invalid_input("records.commit_batch requires a non-empty items array")
            )
        items = list(raw_items)
        self._check_limits(payload, items)

        # Cheap pre-flight so an obviously unsupported command never opens a
        # transaction; the v1_1 payload schema already blocks it at the edge.
        for index, item in enumerate(items):
            if not isinstance(item, Mapping):
                raise KernelError(
                    invalid_input(f"records.commit_batch item {index} is not an object")
                )
            command = item.get("command")
            if command not in self.batch_commands:
                raise KernelError(
                    _prefixed(
                        index,
                        str(command),
                        invalid_input(f"command {command!r} is not allowed in records.commit_batch"),
                    )
                )

        committed: list[dict[str, Any]] = []

        def cb(h) -> None:
            records = h.records
            h.records = _BatchRecords(
                records.conn, records.project_id, records.commit_seq,
                records.command_id, records.principal_id,
            )
            all_refs: list[ObjectRef] = []
            for index, item in enumerate(items):
                command = item["command"]
                item_ctx = self._item_context(outer, index, item)
                capability = self.command_capabilities.get(command)
                try:
                    if capability is None:
                        raise KernelError(
                            permission_denied("command has no configured capability policy")
                        )
                    require_scope(self.store, item_ctx.scope, capability)
                    self.design.run_op(command, h, item_ctx, item["payload"])
                except KernelError as error:
                    raise KernelError(_prefixed(index, command, error.error)) from error
                item_refs = tuple(h.outcome.object_refs)
                h.outcome.object_refs = ()
                all_refs.extend(item_refs)
                committed.append(
                    {
                        "index": index,
                        "command": command,
                        "status": "committed",
                        "object_refs": [ref.to_dict() for ref in item_refs],
                    }
                )
            h.audit(
                "records.batch_committed",
                {
                    "item_count": len(items),
                    "batch_digest": sha256_digest(payload),
                    "items": [
                        {
                            "index": entry["index"],
                            "command": entry["command"],
                            "object_refs": entry["object_refs"],
                            "digest": sha256_digest(items[entry["index"]]["payload"]),
                        }
                        for entry in committed
                    ],
                },
                event_schema="v1_1",
            )
            h.outbox.enqueue(
                "context",
                f"commit-{h.records.commit_seq}",
                "records.changed",
                payload_ref=json.dumps([ref.to_dict() for ref in all_refs], ensure_ascii=False),
            )
            h.outcome.object_refs = tuple(all_refs)

        uow = UnitOfWork(self.store, outer, "records.commit_batch")
        receipt = uow.execute(cb)
        result: dict[str, Any] = {"receipt": receipt.to_dict()}
        if uow.did_commit and receipt.status == "committed":
            result["items"] = committed
        return result
