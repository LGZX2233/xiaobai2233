"""Explicit project/conversation semantic records; no automatic collection.

Status: experimental. Implemented (with ``skill_observations`` as its import
pipeline) but intentionally NOT registered on the machine RPC surface; exposure
requires a v1 catalog amendment, not just wiring.
"""

from .compatibility import CompatibilityAssessment, assess_module_package
from .dependency_evolution import (
    DependencyGraphAssessment,
    HardDependency,
    ModulePackageCandidate,
    ProjectCombinationAssessment,
    ProjectCombinationLock,
    VersionedReference,
    assess_project_combination,
    validate_hard_dependency_graph,
)
from .models import OBJECT_TYPE, ExactSource, RecordRelation, SemanticRecord
from .packages import (
    export_bundle,
    record_solution_comparison,
    record_solution_package,
    validate_bundle,
)
from .relations import (
    CONFLICT_RELATIONS,
    RELATION_STATES,
    SUPPORT_RELATIONS,
    relation_state,
    summarize_relations,
)
from .service import SemanticRecordService

__all__ = [
    "ExactSource",
    "OBJECT_TYPE",
    "RecordRelation",
    "SemanticRecord",
    "SemanticRecordService",
    "CONFLICT_RELATIONS",
    "RELATION_STATES",
    "SUPPORT_RELATIONS",
    "relation_state",
    "summarize_relations",
    "CompatibilityAssessment",
    "DependencyGraphAssessment",
    "HardDependency",
    "ModulePackageCandidate",
    "ProjectCombinationAssessment",
    "ProjectCombinationLock",
    "VersionedReference",
    "assess_module_package",
    "assess_project_combination",
    "validate_hard_dependency_graph",
    "export_bundle",
    "record_solution_comparison",
    "record_solution_package",
    "validate_bundle",
]
