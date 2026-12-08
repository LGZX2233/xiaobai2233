"""Tests for the zero-config xiaobai-mcp quickstart entrypoint."""

from __future__ import annotations

import asyncio
import json
import re
from contextlib import closing
from pathlib import Path

import pytest
from mcp import ClientSession
from mcp.client._memory import InMemoryTransport

from project_kernel import __version__
from project_kernel.interfaces.headless.host import open_session
from project_kernel.interfaces.headless.mcp import create_server
from project_kernel.interfaces.headless.mcp_quickstart import (
    DEFAULT_PRINCIPAL,
    DEFAULT_STORE_ID,
    DEFAULT_STORE_REL,
    build_quickstart_config,
    derive_project_id,
    main,
)


def test_derive_project_id_is_deterministic_and_valid(tmp_path):
    ws_ascii = tmp_path / "My Sample Repo"
    ws_ascii.mkdir()
    ws_unicode = tmp_path / "中文项目"
    ws_unicode.mkdir()

    pid1 = derive_project_id(ws_ascii)
    pid2 = derive_project_id(ws_ascii)
    pid_uni = derive_project_id(ws_unicode)

    pattern = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")
    assert pid1 == pid2
    assert pid1.startswith("ws-my-sample-repo-")
    assert pattern.fullmatch(pid1)
    assert pid_uni.startswith("ws-project-")
    assert pattern.fullmatch(pid_uni)


def test_build_quickstart_config_presets_and_validation(tmp_path):
    cfg = build_quickstart_config(
        workspace=tmp_path,
        store_path=Path("custom/ledger.sqlite"),
        handoff_scope="work:auth",
        expose_assets=True,
    )
    assert cfg["store_path"] == (tmp_path / "custom/ledger.sqlite").resolve().as_posix()
    assert (tmp_path / "custom").is_dir()
    assert cfg["store_id"] == DEFAULT_STORE_ID
    assert cfg["principal"] == DEFAULT_PRINCIPAL
    assert cfg["mode"] == "test"
    assert cfg["capabilities"] == ["project.read", "knowledge.write"]
    assert cfg["allow_commands"] is True
    assert cfg["role"] == "ordinary"
    assert cfg["handoff_scope"] == "work:auth"
    assert cfg["asset_root"] == tmp_path.resolve().as_posix()

    ro_dir = tmp_path / "ro"
    ro_dir.mkdir()
    ro = build_quickstart_config(workspace=ro_dir, preset="read-only", create_store_dir=False)
    assert ro["store_path"] == (ro_dir / DEFAULT_STORE_REL).resolve().as_posix()
    assert not (ro_dir / ".xiaobai").exists()
    assert ro["capabilities"] == ["project.read"]
    assert ro["allow_commands"] is False
    assert ro["tool_profile"] == "compact"

    with pytest.raises(ValueError):
        build_quickstart_config(workspace=tmp_path / "missing")
    with pytest.raises(ValueError):
        build_quickstart_config(workspace=tmp_path, preset="invalid")


def test_main_version_and_print_config(tmp_path, capsys):
    assert main(["--version"]) == 0
    assert f"xiaobai-mcp {__version__}" in capsys.readouterr().out

    assert main(["--workspace", str(tmp_path), "--print-config"]) == 0
    printed = json.loads(capsys.readouterr().out)
    assert printed["role"] == "ordinary"
    assert not (tmp_path / ".xiaobai").exists()


def test_quickstart_mcp_handoff_roundtrip_and_drift(tmp_path):
    notes = tmp_path / "notes.md"
    notes.write_text("# v1\ninitial constraint\n", encoding="utf-8")

    cfg = build_quickstart_config(workspace=tmp_path, handoff_scope="work:quickstart")
    allow_commands = cfg.pop("allow_commands")
    role = cfg.pop("role")
    workspace_root = Path(cfg.pop("workspace_root"))
    scope = cfg.pop("handoff_scope")

    async def verify():
        with closing(open_session(cfg)) as machine:
            server = create_server(
                machine.client,
                granted_capabilities=cfg["capabilities"],
                allow_commands=allow_commands,
                role=role,
                registered_ordinary=True,
                workspace_root=workspace_root,
                handoff_scope=scope,
            )
            async with InMemoryTransport(server) as (r, w), ClientSession(r, w) as session:
                await session.initialize()
                tool_names = {tool.name for tool in (await session.list_tools()).tools}
                assert tool_names == {"handoff_read", "handoff_write"}

                write_res = await session.call_tool(
                    "handoff_write",
                    {
                        "title": "Quickstart Check",
                        "claim": "Saved initial constraint.",
                        "files": ["notes.md"],
                        "open": ["verify drift"],
                    },
                )
                assert not write_res.is_error, write_res

                notes.write_text("# v2\nchanged constraint\n", encoding="utf-8")

                read_res = await session.call_tool("handoff_read", {})
                assert not read_res.is_error, read_res
                hit = read_res.structured_content["data"]["hits"][0]
                assert "notes.md:modified" in hit.get("drifted", [])

    asyncio.run(verify())
