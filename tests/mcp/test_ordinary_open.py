import asyncio
from contextlib import closing

from mcp import ClientSession
from mcp.client._memory import InMemoryTransport

from project_kernel.contracts.enums import Mode
from project_kernel.data.store.store import Store
from project_kernel.interfaces.headless.host import MachineSession
from project_kernel.interfaces.headless.mcp import create_server
from project_kernel.interfaces.headless.mcp_handoff import _parse_manifest


def test_open_is_a_revision_snapshot_advertised_to_the_caller():
    async def verify():
        caps = frozenset({"project.read", "knowledge.write"})
        with closing(Store.open_project(":memory:", "project", "subject")) as store:
            with MachineSession(store, principal="maintainer", capabilities=caps, mode=Mode.TEST) as machine:
                server = create_server(machine.client, granted_capabilities=caps, allow_commands=True,
                                       role="ordinary", handoff_scope="work:orders")
                async with InMemoryTransport(server) as (r, w), ClientSession(r, w) as session:
                    await session.initialize()
                    advertised = {tool.name: tool for tool in (await session.list_tools()).tools}
                    assert "omitted open or [] clears" in advertised["handoff_write"].description
                    revisions = []
                    updates = [{}, {"open": ["check timezone"]}, {}, {"open": ["confirm totals"]}, {"open": []}]
                    for number, update in enumerate(updates):
                        result = await session.call_tool("handoff_write", {
                            "title": "Orders", "claim": f"Stage {number}", **update,
                        })
                        assert not result.is_error, result
                        revisions.append(result.structured_content["receipt"]["object_refs"][0])
                        latest = await session.call_tool("handoff_read", {})
                        hit, = latest.structured_content["data"]["hits"]
                        assert hit.get("open", []) == update.get("open", [])
                    for ref, update in zip(revisions, updates, strict=True):
                        saved, = machine.client.get_record(ref)["data"]["bodies"]
                        assert saved["ref"] == ref
                        manifest = _parse_manifest(saved["body"]["valid_conditions"]) or {}
                        assert manifest.get("open", []) == update.get("open", [])

    asyncio.run(verify())
