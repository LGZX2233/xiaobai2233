# xiaobai

[![CI](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml/badge.svg)](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg) ![Python 3.12+](https://img.shields.io/badge/python-%3E%3D3.12-3776AB.svg) [![DSH Plugin](https://cdn.dsh.so/badge/dsh-xiaobai-ledger-lgzx2233.svg)](https://www.dsh.so/artifact/dsh-xiaobai-ledger-lgzx2233/)

[中文](README.md) · English · [Reproducibility & CI](docs/reproducibility.md) · [Integration](docs/integration.md) · [Release Notes](docs/release.md)

Human-led open-source AI engineering ledger, coordination kernel, and skill system built to preserve constraints, module ownership, immutable approval digests, and file-drift awareness across long multi-session projects.

## 3-Minute Quick Start

```bash
git clone https://github.com/LGZX2233/xiaobai2233.git
cd xiaobai2233
python -m venv .venv
python -m pip install -e "project-package/kernel[mcp,test,dev]"

# Run the 10-second standalone repro (stale approval rejection, superseded status, MCP drift detection)
python -B examples/repro_core_loop.py

# Run the full self-contained test suite
python -B -m pytest -c project-package/kernel/pyproject.toml
```

- **Zero-config workspace MCP**: `xiaobai-mcp --workspace .`
- **DeepSeek Harness (DSH) Plugin**: `dsh plugin --profile web add github:LGZX2233/dsh-xiaobai-ledger` ([repo](https://github.com/LGZX2233/dsh-xiaobai-ledger) · [dsh.so](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/))
- **Status & License**: `v0.52.0`, `release_approved=false`, [MIT License](LICENSE).
