"""Opt-in, versioned execution-flow contracts and ledger operations.

Status: experimental, partially floated. Three zero-side-effect / trusted-checker
commands are registered on the v1.1 protocol surface as increments (never on
the frozen v1 catalog): ``execution_flow.compare`` (capability
``attempt.execute``), ``execution_flow.capture_root`` and ``execution_flow.check``
(capability ``verification.review``, trust gated by the composition-time
``trusted_checker_principals`` whitelist). The compare happy path is covered
end-to-end over the RPC surface (20261026-checker-command-float). The additive
task-form freeze, typed dispatch create/send/reconcile and explicit trusted host
consume entries are available through protocol 1.1; host construction remains
an explicit integrator responsibility. Approval and external adoption retain
their independent trust gates. The frozen v1 catalog remains unchanged.
"""

from .candidates import ExecutionFlowCandidateService
from .checker import ExecutionFlowCheckerService
from .contracts import CONTRACT_KINDS, SCHEMA_VERSION, validate_contract
from .dispatch import ExecutionFlowDispatchService
from .dispatch_contracts import (
    DISPATCH_OBJECT_TYPES,
    DISPATCH_SCHEMA_VERSION,
    validate_dispatch_payload,
)
from .local_host import TrustedLocalAttemptHost
from .service import ExecutionFlowContractService
from .task_form import BranchTaskFormService, validate_branch_task_form

__all__ = [
    "CONTRACT_KINDS",
    "DISPATCH_OBJECT_TYPES",
    "DISPATCH_SCHEMA_VERSION",
    "SCHEMA_VERSION",
    "ExecutionFlowCandidateService",
    "ExecutionFlowCheckerService",
    "ExecutionFlowContractService",
    "ExecutionFlowDispatchService",
    "BranchTaskFormService",
    "TrustedLocalAttemptHost",
    "validate_contract",
    "validate_branch_task_form",
    "validate_dispatch_payload",
]
