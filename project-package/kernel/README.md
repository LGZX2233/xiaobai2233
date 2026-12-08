# `project-kernel` (v0.52.0)

`project-kernel`（Python 导入名 `project_kernel`，要求 Python `>=3.12`）是独立于具体宿主之外的本地 SQLite 工程账本与协议核心。

- 项目总览：[README.md](../../README.md)
- 架构概览：[docs/architecture.md](../../docs/architecture.md)
- MCP 与 DSH 接入：[docs/integration.md](../../docs/integration.md)
- 公开测试与复现：[docs/reproducibility.md](../../docs/reproducibility.md) · [tests/README.md](../../tests/README.md)

## 目录结构

| 路径 | 说明 |
| --- | --- |
| `src/project_kernel/` | Python 核心内核、显式组合根、协议服务、Headless / MCP / CLI 入口 |
| [`bridge/protocol/`](bridge/README.md) | 无状态 Node JSON-RPC 客户端与 RFC 8785 摘要模块 |
| [`contracts/`](contracts/README.md) | **31 个**版本化 JSON 契约文件（`v1/`、`v1_1/`、`v2/`、`negotiation_v1/`、`execution_flow_v1/`、[headless](contracts/headless/capability-matrix.v2.json)） |
| `tools/` | `verify_distribution.py`（包边界探针）与 `generate_platform_bootstrap.py` |
| `MANIFEST.in` / `pyproject.toml` / `setup.py` | 将 `contracts/**/*.json` 打入 sdist 与 wheel（`project_kernel/_resources/contracts/`），注册 `xiaobai-mcp` CLI |
