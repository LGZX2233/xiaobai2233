"""Verify the public standalone repro loop script executes cleanly."""
from __future__ import annotations

import runpy
from pathlib import Path

from repository_paths import WORKSPACE_ROOT


def test_public_repro_core_loop():
    mod = runpy.run_path(str(WORKSPACE_ROOT / "examples" / "repro_core_loop.py"))
    result = mod["run_demo"]()
    assert result["ok"] is True
    assert result["ledger"]["stale_rejection_code"] == "SNAPSHOT_CHANGED"
    assert result["ledger"]["approval_status_after_revoke"] == "superseded"
    assert result["mcp"]["mcp_tools"] == ["handoff_read", "handoff_write"]
    assert result["mcp"]["handoff_sqlite_written"] is True
    assert "notes.md:modified" in result["mcp"]["detected_drift"]
