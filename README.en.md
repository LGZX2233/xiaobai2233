# xiaobai

[![CI](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml/badge.svg)](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg) ![Python 3.12+](https://img.shields.io/badge/python-%3E%3D3.12-3776AB.svg) [![DSH Plugin](https://cdn.dsh.so/badge/dsh-xiaobai-ledger-lgzx2233.svg)](https://www.dsh.so/artifact/dsh-xiaobai-ledger-lgzx2233/)

[中文](README.md) · English · [Architecture](docs/architecture.md) · [Reproducibility & CI](docs/reproducibility.md) · [Integration](docs/integration.md) · [Release Notes](docs/release.md)

xiaobai is a human-led open-source AI engineering coordination framework, local SQLite ledger, and skill system. Single-shot scripts belong directly in chat; adopt xiaobai when requirements span **multiple modules, revisions, and sessions**, or when delivery requires human sign-off pinned to immutable evidence digests.

## 5 Engineering Problems Addressed

| Long-Horizon Problem | How xiaobai Handles It |
| :--- | :--- |
| **Dropped constraints & handoffs** | Persists active `constraints`, `superseded` rules, and open work across sessions; `xiaobai-mcp` probes touched files via read-only `git status` and surfaces exact SHA-256 drift. |
| **Unclear module ownership & dependencies** | Registers contracts, module responsibilities, and explicit `depends_on` / `related_to` edges so impacted neighbors are identified before edits. |
| **Unverifiable actions & deliveries** | Tracks proposals, checks, RFC 8785 digest-pinned human approvals, and external receipts; uncertain outcomes stay `unknown` for read-only idempotent reconciliation. |
| **Fragile troubleshooting reuse** | Packages repeatable methods under [`skills/`](skills/README.md) with explicit applicability preconditions and failure counter-examples. |
| **Missing provenance for project facts** | Keeps requirements, attempts, corrections, and verification evidence linked; exports a human-editable `.xiaobai/HANDOFF.md` mirror with conflict detection. |

## Core Design & Example

- **Shared Two-Layer Ledger**: Project-wide goals, contracts, and module boundaries sit alongside per-module work, attempts, and checks — new sessions load targeted state instead of stuffing whole-repo history into prompts.
- **Scope-Proportional Execution**: Local edits stay local; cross-module changes freeze candidate packages, verify integration, and bind human adoption to exact snapshot digests.
- **Contract-Upgrade Example**: When a shared interface advances from v1 to v2, the [versions diff view](screenshots/04-versions-light.png) highlights line-level changes and affected modules, automatically marks stale approvals `superseded`, and lets owners re-verify or carry forward evidence with full trace links.

## Interactive Showcase & Workbench Preview

- **Zero-install Interactive Showcase**: Explore the self-imported 24-module dependency graph, dual-loop feedback, and diff views locally via `python -B -m http.server 43187 --bind 127.0.0.1` at `http://127.0.0.1:43187/project-package/showcase/` ([guide](project-package/showcase/README.md) · [entry](project-package/showcase/index.html)).
- **Screenshots**: [Project Overview](screenshots/01-overview-light.png) · [Module View](screenshots/02-module-light.png) · [Versions Diff](screenshots/04-versions-light.png) · [Skills & Counter-examples](screenshots/05-skills-light.png) · [Inline DSH Conversation](screenshots/08-inline-conversation-dark.png).

## 3-Minute Quick Start

```bash
git clone https://github.com/LGZX2233/xiaobai2233.git
cd xiaobai2233
python -m venv .venv
python -m pip install -e "project-package/kernel[mcp,test,dev]"

# 10-second standalone core-loop demo (SNAPSHOT_CHANGED, superseded, SHA-256 drift)
python -B examples/repro_core_loop.py

# Full self-contained pytest suite & zero-dead-link check
python -B -m pytest -c project-package/kernel/pyproject.toml
python -B scripts/check_public_links.py
```

- **Zero-config Glass-Box MCP**: `xiaobai-mcp --workspace .` (writes `.xiaobai/handoff.sqlite` + `.xiaobai/HANDOFF.md` mirror, runs read-only `git status` probing, separates `constraints`/`superseded`, and emits `skip_mirror_read` to prevent redundant mirror reads).
- **Standalone Skills**: [`$records`](skills/kernel-maintain-records/SKILL.md) · [`$sync`](skills/kernel-sync-module-design/SKILL.md) · [`$grow`](skills/kernel-grow-skills/SKILL.md).
- **DeepSeek Harness (DSH) Plugin**: `dsh plugin --profile web add github:LGZX2233/dsh-xiaobai-ledger` ([repo](https://github.com/LGZX2233/dsh-xiaobai-ledger) · [dsh.so](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)).

## Verified Scope & License

- Core ledger logic, frozen contracts, `xiaobai-mcp`, `repro_core_loop.py`, Node bridge tests, and workbench components are verified in `tests/` and GitHub Actions CI (`Ubuntu` + `Windows`); historical `2026-11-20` baseline microbenchmark data lives in [`public-benchmark.json`](public-benchmark.json).
- Honest boundaries: `v0.52.0` remains `release_approved=false`, bundled skills remain `trial / not_validated`, and multi-tenant production sign-off remains open.
- Licensed under the standard [MIT License](LICENSE).
