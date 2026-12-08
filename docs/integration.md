# MCP & DSH / Workbench Integration

## 1. Zero-Config `xiaobai-mcp` (Recommended Entry Point)

After installing `project-kernel[mcp]` (`pip install -e "project-package/kernel[mcp]"` or from the GitHub Release wheel), launch:

```bash
xiaobai-mcp --workspace /path/to/your/repo --scope work:auth
```

Default mode exposes `handoff_read` and `handoff_write` (`ordinary-light`) backed by `.xiaobai/handoff.sqlite`. Pass `--preset read-only` for read-only inspection or `--print-config` to inspect the generated JSON host configuration.

## 2. Custom `host.json` MCP Stdio Config

Run `python -B -m project_kernel.interfaces.headless.mcp --config /abs/path/to/host.json` (pass `--scoped-ordinary --handoff-scope work:demo` with `knowledge.write` for lightweight handoffs).

## 3. DeepSeek Harness (DSH) Desktop / Web Plugin

- Standalone plugin repository: <https://github.com/LGZX2233/dsh-xiaobai-ledger> ([dsh.so listing](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)).
- Install in DSH: `dsh plugin --profile web add github:LGZX2233/dsh-xiaobai-ledger`.
- Configure backend via existing Python `3.12+` venv (`pip install` the `v0.52.0` Release wheel + `XIAOBAI_DSH_PYTHON`) or run `npx github:LGZX2233/dsh-xiaobai-ledger --wheel ./project_kernel-0.52.0-py3-none-any.whl`.
- Without a configured Python runtime, the plugin safely degrades (`enabled: false`) without blocking DSH startup.
