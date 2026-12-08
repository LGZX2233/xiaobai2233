"""Portable declarative layout for the Kernel management and execution packages.

Status: support library. Covered by the original-validation workspace_layout
tests; not part of the machine RPC surface by design (it describes the
repository, not the runtime).
"""

from .layout import LAYOUT_MANIFEST, PACKAGE_MANIFEST, WorkspaceLayout
from .templates import LayoutError, LayoutTemplate, builtin_template, default_template

__all__ = [
    "LAYOUT_MANIFEST",
    "PACKAGE_MANIFEST",
    "LayoutError",
    "LayoutTemplate",
    "WorkspaceLayout",
    "builtin_template",
    "default_template",
]
