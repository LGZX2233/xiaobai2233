# Core Verification Suite (`tests/`)

本目录是从研发主仓导出的独立自包含公开测试集，覆盖契约签名（`p00_contracts`）、SQLite 账本并发与 UoW（`p01_store`）、需求升版与重规划（`p02_design`）、候选执行（`p03_attempt`）、快照人审与交付对账（`p04_delivery`）、证据与查询（`p05_evidence`–`p13_integration`）、G2 端到端 stdio 闭环（`g2_acceptance`）、Node 协议桥（`bridge/`），以及零配置 MCP 交接测试（`mcp/` 与 `mcp_probe.py`）。

## 运行命令

```bash
pip install -e "project-package/kernel[mcp,test,dev]"
python -B -m pytest -c project-package/kernel/pyproject.toml
node --test tests/bridge/client_test.mjs tests/bridge/golden_test.mjs tests/bridge/kernel_stdio_test.mjs
```
