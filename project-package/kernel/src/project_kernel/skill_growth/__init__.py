"""Explicit skill catalog, model proposals, and host-authorized trial adoption.

Status: experimental; not registered on the machine RPC surface (no v1 catalog
entry). Adoption stays host-authorized; nothing here self-promotes a skill.
"""

from .catalog import Catalog, ExactSkill
from .safe_io import SkillGrowthError
from .workflow import DIMENSIONS, Evidence, LocalResponseProvider, Workflow, content_digest

__all__ = [
    "Catalog", "DIMENSIONS", "Evidence", "ExactSkill", "LocalResponseProvider",
    "SkillGrowthError", "Workflow", "content_digest",
]
