"""Shared locations for the migrated historical verification package."""
from pathlib import Path

TESTS = Path(__file__).resolve().parent
WORKSPACE_ROOT = next(
    parent for parent in TESTS.parents if (parent / ".git").exists()
)
KERNEL_ROOT = WORKSPACE_ROOT / "project-package" / "kernel"
SRC = KERNEL_ROOT / "src"
CONTRACTS = KERNEL_ROOT / "contracts" / "v1"
FIXTURES = TESTS / "fixtures"
TOOLS = TESTS.parent / "tools"
