"""Real official SDK client against a separately launched Kernel MCP process."""
import asyncio
import json
import os
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

TASK = {"title": "MCP test", "goal": "verify real framework", "requirement_refs": [], "mode": "test"}


async def check(config_path, *, read_only=False, previous=None, compact=False):
    params = StdioServerParameters(command=sys.executable, args=["-B", "-m",
        "project_kernel.interfaces.headless.mcp", "--config", str(config_path)],
        env={**({"PYTHONPATH": os.environ["PYTHONPATH"]} if os.environ.get("PYTHONPATH") else {}),
             "PYTHONDONTWRITEBYTECODE": "1"})
    async with stdio_client(params) as streams:
        async with ClientSession(*streams, read_timeout_seconds=10) as client:
            initialized = await client.initialize()
            tools = (await client.list_tools()).tools
            names = {item.name for item in tools}
            if compact:
                assert {"discover", "query"} <= names
                assert "kernel_query_project_overview" not in names
                assert "q_project_overview" not in names
                assert ("command" in names) == (not read_only)
                if not read_only:
                    command = next(item for item in tools if item.name == "command")
                    allowed = command.input_schema["properties"]["command"]["enum"]
                    assert "task.create" in allowed
                    assert "approval.decide" not in allowed
                    assert "verification.record_review" not in allowed
            else:
                assert "kernel_query_project_overview" in names
                assert not any("approval_decide" in name or "verification_record_review" in name for name in names)
            for item in tools:
                assert "invocation_context_id" not in item.input_schema["properties"]
                assert "principal" not in item.input_schema["properties"]

            async def call(kind, operation, **arguments):
                if compact:
                    return await client.call_tool(kind, {kind: operation, **arguments})
                return await client.call_tool(f"kernel_{kind}_{operation.replace('.', '_')}", arguments)

            if read_only:
                assert not any(name.startswith("kernel_command_") for name in names)
                result = await call("query", "project.overview", payload={})
                assert not result.is_error
                task_count = result.structured_content["data"]["object_counts"]["task"]
                assert task_count == 1
                return {"read_only": True, "tools": len(tools), "task_count": task_count}
            result = await call("command", "task.create", payload=TASK, idempotency_key="mcp-create")
            assert not result.is_error, result
            receipt = result.structured_content["receipt"]
            assert receipt["status"] == "committed"
            if previous:
                assert receipt == previous
            queried = await call("query", "command.receipt",
                payload={"receipt_domain": "project", "idempotency_key": "mcp-create"})
            assert queried.structured_content["data"]["receipt"] == receipt
            overview = await call("query", "project.overview", payload={})
            assert overview.structured_content["data"]["object_counts"]["task"] == 1
            rejected = await call("command", "task.create", payload={**TASK, "title": "different"},
                                  idempotency_key="mcp-create")
            assert rejected.is_error
            return {"receipt": receipt, "tools": len(tools), "server": initialized.server_info.name}


async def main():
    root = Path(sys.argv[1]).resolve()
    root.mkdir(parents=True, exist_ok=True)
    config = {"store_path": str(root / "mcp.sqlite"), "project_id": "mcp-project",
              "store_id": "mcp-store", "principal": "mcp-agent", "mode": "test",
              "capabilities": ["project.read", "design.write"], "allow_commands": True}
    read_only_config = {**config, "capabilities": ["project.read"], "allow_commands": False}
    path = root / "host.json"
    path.write_text(json.dumps({**config, "tool_names": "legacy"}), encoding="utf-8")
    first = await check(path)
    second = await check(path, previous=first["receipt"])
    path.write_text(json.dumps({**read_only_config, "tool_names": "legacy"}), encoding="utf-8")
    read = await check(path, read_only=True)
    path.write_text(json.dumps(config), encoding="utf-8")
    compact = await check(path, previous=first["receipt"], compact=True)
    path.write_text(json.dumps(read_only_config), encoding="utf-8")
    compact_read_only = await check(path, read_only=True, compact=True)
    result = {
        "status": "passed", "first": first, "restart": second, "read_only": read,
        "compact": compact, "compact_read_only": compact_read_only,
    }
    (root / "result.json").write_text(json.dumps(result, indent=2), encoding="utf-8")
    print(json.dumps({"mcp_probe": "passed", "machine_tools": first["tools"], "read_tools": read["tools"]}))


if __name__ == "__main__":
    asyncio.run(main())
