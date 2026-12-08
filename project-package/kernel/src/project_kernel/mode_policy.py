"""Central mode policy for trusted runtime composition and mode guards.

``Mode`` is the runtime type used by composition roots.  JSON/configuration
boundaries may carry the enum value as a string, but that conversion is kept at
the boundary so an untyped value cannot silently select an authorization mode.
Persisted scope snapshots remain strings for contract compatibility; policy
predicates accept those internal values and validate them before making a
decision.
"""

from __future__ import annotations

from typing import Final

from .contracts.enums import EvidenceMode, Mode

_MODE_VALUES: Final = frozenset(mode.value for mode in Mode)


class ModePolicy:
    """Mode conversion and the test/production capability matrix."""

    @staticmethod
    def require(mode: Mode) -> Mode:
        """Require a typed runtime mode at a composition entry point."""

        if not isinstance(mode, Mode):
            raise TypeError("mode must be a Mode enum")
        return mode

    @staticmethod
    def parse(value: object) -> Mode:
        """Parse a configuration value at an explicit string boundary."""

        if isinstance(value, Mode):
            return value
        if isinstance(value, str):
            try:
                return Mode(value)
            except ValueError:
                pass
        allowed = ", ".join(sorted(_MODE_VALUES))
        raise ValueError(f"mode must be one of: {allowed}")

    @staticmethod
    def _validated(mode: Mode | str) -> Mode:
        if isinstance(mode, Mode):
            return mode
        if isinstance(mode, str):
            try:
                return Mode(mode)
            except ValueError:
                pass
        raise ValueError("mode must be 'test' or 'production'")

    @classmethod
    def is_test(cls, mode: Mode | str) -> bool:
        try:
            return cls._validated(mode) is Mode.TEST
        except ValueError:
            return False

    @classmethod
    def is_production(cls, mode: Mode | str) -> bool:
        try:
            return cls._validated(mode) is Mode.PRODUCTION
        except ValueError:
            return False

    @classmethod
    def allows_legacy_import(cls, mode: Mode | str) -> bool:
        return cls.is_test(mode)

    @classmethod
    def allows_test_evidence(
        cls, mode: Mode | str, evidence_mode: EvidenceMode | str
    ) -> bool:
        cls._validated(mode)
        if isinstance(evidence_mode, EvidenceMode):
            evidence_value = evidence_mode.value
        elif isinstance(evidence_mode, str):
            evidence_value = evidence_mode
        else:
            raise ValueError("evidence_mode must be a valid EvidenceMode")
        if evidence_value == EvidenceMode.TEST.value:
            return cls.is_test(mode)
        if evidence_value == EvidenceMode.PRODUCTION.value:
            return True
        raise ValueError("evidence_mode must be 'test' or 'production'")

    @classmethod
    def allows_offline_store_replace(cls, mode: Mode | str) -> bool:
        return cls.is_test(mode)

    @classmethod
    def allows_effect_receipt_reconcile(cls, mode: Mode | str) -> bool:
        return cls.is_test(mode)

    @classmethod
    def allows_unstarted_executor(cls, mode: Mode | str) -> bool:
        return cls.is_test(mode)

    @classmethod
    def allows_appcontainer(cls, mode: Mode | str) -> bool:
        return cls.is_test(mode)

    @classmethod
    def allows_test_delivery_target(cls, mode: Mode | str) -> bool:
        return cls.is_test(mode)

    @classmethod
    def requires_os_enforced_provider(cls, mode: Mode | str) -> bool:
        return cls.is_production(mode)

    @classmethod
    def requires_project_binding(cls, mode: Mode | str) -> bool:
        return cls.is_production(mode)

    @classmethod
    def requires_provider_attestation(
        cls, mode: Mode | str, supported_sandbox_level: str
    ) -> bool:
        return cls.is_production(mode) or supported_sandbox_level == "os_enforced"


__all__ = ["ModePolicy"]
