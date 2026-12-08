# Reproducibility & Verification Guide

All checks below run offline on a clean clone of `xiaobai2233` (and are enforced automatically by [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)):

1. **Minimal Core-Loop Demo** (`python -B examples/repro_core_loop.py`): exercises SQLite ledger setup, immutable snapshot freezing, stale-digest rejection (`SNAPSHOT_CHANGED`), pending approval revocation (`superseded`), and `xiaobai-mcp` SHA-256 drift detection (`notes.md:modified`).
2. **Python Unit & Contract Suite** (`python -B -m pytest -c project-package/kernel/pyproject.toml`): runs `tests/p00_contracts` through `tests/p13_integration`, `tests/g2_acceptance`, `tests/mcp/`, and `tests/test_public_repro_demo.py`.
3. **Node Protocol Bridge Suite** (`node --test tests/bridge/client_test.mjs tests/bridge/golden_test.mjs tests/bridge/kernel_stdio_test.mjs`).
4. **Clean Wheel & Sdist Verification** (`python -B project-package/kernel/tools/verify_distribution.py --build --mcp-stdio` inside repo root).
5. **Documentation Link & Boundary Check** (`python -B scripts/check_public_links.py`).

> Note on [`public-benchmark.json`](../public-benchmark.json): preserved verbatim as the historical `2026-11-20` baseline microbenchmark snapshot; automated pass guarantees for the current `v0.52.0` tree come from the live GitHub Actions workflow and the commands above.
