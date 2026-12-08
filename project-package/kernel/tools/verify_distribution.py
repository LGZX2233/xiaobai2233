#!/usr/bin/env python3
"""Verify that built distributions contain the runtime and not repository evidence.

The product boundary is explicit:

* wheel: Python package plus byte-identical contracts under
  ``project_kernel/_resources/contracts``; no tests, management area, vendor
  material or local scratch.
* sdist: source, build files and the contract source at ``contracts/``; no tests,
  management area, vendor material or local scratch.

The script can build both artifacts or inspect paths supplied by CI. It then
imports the wheel from an isolated extraction directory and creates an in-memory
``ProtocolServer`` to prove that the packaged contract resources are usable.
With ``--mcp-stdio``, it also installs the freshly built wheel in a new virtual
environment and runs the repository's official SDK probe against the MCP server.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import uuid
import zipfile
from pathlib import Path

CONTRACT_SUFFIX = "/v1/command-catalog.json"
MCP_PROBE = Path("tests/mcp_probe.py")
FORBIDDEN = (
    "kernel-management/",
    "uncertain/",
    ".validation-tmp/",
    "__pycache__/",
    ".pytest_cache/",
    "/tests/",
    "node_modules/",
)


def names_in(path: Path) -> list[str]:
    if path.suffix == ".whl" or path.suffix == ".zip":
        with zipfile.ZipFile(path) as archive:
            return archive.namelist()
    with tarfile.open(path) as archive:
        return archive.getnames()


def assert_clean(label: str, names: list[str]) -> list[str]:
    bad = [name for name in names if any(token in name for token in FORBIDDEN)]
    if bad:
        raise SystemExit(f"{label}: forbidden distribution paths: {bad[:8]}")
    return names


def wheel_contracts(names: list[str]) -> int:
    return sum(name.endswith(".json") and "_resources/contracts/" in name for name in names)


def sdist_contracts(names: list[str]) -> int:
    return sum(name.endswith(".json") and "/contracts/" in name for name in names)


def build(package_dir: Path, out: Path, *, env: dict[str, str] | None = None) -> tuple[Path, Path]:
    out = out.resolve()
    out.mkdir(parents=True, exist_ok=True)
    # Setuptools writes build/ and egg-info next to its input, even with --outdir.
    scratch = out.parent / f"kernel-build-{uuid.uuid4().hex}"
    scratch.mkdir(parents=True, exist_ok=False)
    source = scratch / "source"
    shutil.copytree(
        package_dir,
        source,
        ignore=shutil.ignore_patterns(
            "build",
            "dist",
            "*.egg-info",
            "__pycache__",
            "*.py[cod]",
            ".pytest_cache",
            ".mypy_cache",
            ".ruff_cache",
            ".pyright",
            ".validation-tmp",
            ".venv",
            ".venv-*",
            "venv",
            ".git",
            "node_modules",
            ".coverage",
            "htmlcov",
        ),
    )
    env = dict(os.environ if env is None else env)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    subprocess.run(
        [
            sys.executable,
            "-B",
            "-m",
            "build",
            "--sdist",
            "--wheel",
            "--outdir",
            str(out),
            str(source),
        ],
        cwd=source,
        env=env,
        check=True,
    )
    wheels = sorted(out.glob("*.whl"))
    sdists = sorted(out.glob("*.tar.gz"))
    if len(wheels) != 1 or len(sdists) != 1:
        raise SystemExit(f"expected one wheel and one sdist, got {wheels} {sdists}")
    return wheels[0], sdists[0]


def probe_wheel(wheel: Path, work: Path, *, env: dict[str, str] | None = None) -> dict[str, object]:
    extract = work / "wheel-extract"
    with zipfile.ZipFile(wheel) as archive:
        archive.extractall(extract)
    script = work / "probe.py"
    script.write_text(
        "\n".join(
            [
                "import json",
                "import project_kernel",
                "from project_kernel.bootstrap import build_server",
                "from project_kernel.contracts import Mode",
                "from project_kernel.contracts.digest import compute_bundle_digest",
                "from project_kernel.contracts.resources import contracts_root",
                "from project_kernel.data.store.store import Store",
                "from project_kernel.interfaces.rpc.invocation import InvocationContextRegistry",
                "store = Store.open_project(':memory:', 'distribution-probe', 'distribution-probe')",
                "registry = InvocationContextRegistry()",
                "registry.mint('probe', ['project.read'], project_id='distribution-probe')",
                "server = build_server(store, principal='probe', contexts=registry, mode=Mode.TEST)",
                "result = server.initialize_result()",
                "print(json.dumps({",
                "  'module': project_kernel.__file__,",
                "  'contracts': str(contracts_root()),",
                "  'bundle_digest': compute_bundle_digest(),",
                "  'commands': len(result['supported_commands']),",
                "  'queries': len(result['supported_queries']),",
                "}, sort_keys=True))",
                "store.close()",
            ]
        )
        + "\n",
        encoding="utf-8",
    )
    env = dict(os.environ if env is None else env)
    env["PYTHONPATH"] = str(extract)
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    completed = subprocess.run(
        [sys.executable, "-B", str(script)],
        cwd=work,
        env=env,
        check=True,
        capture_output=True,
        text=True,
    )
    return json.loads(completed.stdout)


def inspect_distributions(
    wheel: Path, sdist: Path, work: Path, *, env: dict[str, str] | None = None
) -> dict[str, object]:
    """Return the deterministic distribution facts used by local gates.

    The distribution verifier historically calculated these values inline in
    :func:`main`.  Keeping the inspection here gives the facts generator one
    implementation for archive enumeration and the isolated ``initialize``
    probe.  ``work`` must be a private temporary directory because the probe
    extracts and executes the wheel from it.
    """
    wheel_names = assert_clean("wheel", names_in(wheel))
    sdist_names = assert_clean("sdist", names_in(sdist))
    wheel_count = wheel_contracts(wheel_names)
    sdist_count = sdist_contracts(sdist_names)
    if wheel_count < 15:
        raise SystemExit(f"wheel carries only {wheel_count} contract JSON files")
    if sdist_count < 15:
        raise SystemExit(f"sdist carries only {sdist_count} contract JSON files")
    probe = probe_wheel(wheel, work, env=env)
    if probe["commands"] < 20 or probe["queries"] < 10:
        raise SystemExit(f"packaged bootstrap advertised too little: {probe}")
    return {
        "wheel_contract_json": wheel_count,
        "sdist_contract_json": sdist_count,
        "initialize_commands": int(probe["commands"]),
        "initialize_queries": int(probe["queries"]),
        "bundle_digest": probe.get("bundle_digest"),
        "probe": probe,
    }


def mcp_probe_environment(work: Path) -> dict[str, str]:
    # Keep explicit package sources, cache and TLS/proxy settings. Pip configuration
    # can also redirect an install or turn it into a dry run.
    pip_sources = {
        "PIP_CACHE_DIR",
        "PIP_INDEX_URL",
        "PIP_EXTRA_INDEX_URL",
        "PIP_FIND_LINKS",
        "PIP_NO_INDEX",
        "PIP_CERT",
        "PIP_CLIENT_CERT",
        "PIP_PROXY",
        "PIP_TRUSTED_HOST",
    }
    env = {
        name: value
        for name, value in os.environ.items()
        if not name.upper().startswith(("PYTHON", "PIP_", "__PYVENV_LAUNCHER__"))
        or name.upper() in pip_sources
    }
    env["PIP_CONFIG_FILE"] = os.devnull
    env["PYTHONDONTWRITEBYTECODE"] = "1"
    temporary = work / "tmp"
    temporary.mkdir()
    env.update({name: str(temporary) for name in ("TMPDIR", "TEMP", "TMP")})
    return env


def run_mcp_step(label: str, command: list[str], *, cwd: Path, env: dict[str, str]) -> str:
    try:
        completed = subprocess.run(
            command,
            cwd=cwd,
            env=env,
            capture_output=True,
            encoding="utf-8",
            errors="replace",
            timeout=180,
        )
    except subprocess.TimeoutExpired as exc:
        raise SystemExit(f"MCP stdio {label} timed out") from exc
    if completed.returncode:
        raise SystemExit(
            f"MCP stdio {label} failed (exit {completed.returncode})\n"
            f"{completed.stdout}{completed.stderr}"
        )
    return completed.stdout


def probe_installed_mcp(
    wheel: Path, work: Path, root: Path, *, env: dict[str, str]
) -> dict[str, object]:
    probe_path = root / MCP_PROBE
    if not probe_path.is_file():
        raise SystemExit(f"MCP stdio probe is missing: {probe_path}")
    wheel = wheel.resolve()
    with wheel.open("rb") as archive:
        wheel_sha256 = hashlib.file_digest(archive, "sha256").hexdigest()
    cwd = work / "cwd"
    cwd.mkdir(parents=True)
    venv = work / "venv"
    run_mcp_step(
        "venv creation",
        [sys.executable, "-I", "-B", "-m", "venv", str(venv)],
        cwd=cwd,
        env=env,
    )
    executable = venv / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    python = [str(executable), "-I", "-B"]
    run_mcp_step(
        "wheel installation",
        [
            *python,
            "-m",
            "pip",
            "install",
            "--no-compile",
            f"project-kernel[mcp] @ {wheel.as_uri()}#sha256={wheel_sha256}",
        ],
        cwd=cwd,
        env=env,
    )

    scenario = work / "scenario"
    stdout = run_mcp_step("probe", [*python, str(probe_path), str(scenario)], cwd=cwd, env=env)
    result_path = scenario / "result.json"
    if not result_path.is_file():
        raise SystemExit(f"MCP stdio probe did not write {result_path}")
    summary = json.loads(stdout)
    result = json.loads(result_path.read_text(encoding="utf-8"))
    if summary.get("mcp_probe") != "passed" or result.get("status") != "passed":
        raise SystemExit("MCP stdio probe did not report success")
    for stage in ("first", "restart", "compact", "read_only", "compact_read_only"):
        stage_result = result.get(stage, {})
        if type(stage_result.get("tools")) is not int or stage_result["tools"] <= 0:
            raise SystemExit(f"MCP stdio probe has no successful {stage} result")
    receipt = result["first"].get("receipt", {})
    if (
        receipt.get("status") != "committed"
        or receipt.get("command") != "task.create"
        or receipt.get("idempotency_key") != "mcp-create"
        or result["restart"].get("receipt") != receipt
        or result["compact"].get("receipt") != receipt
    ):
        raise SystemExit("MCP stdio task.create committed receipt differs across write stages")
    if any(
        result[stage].get("read_only") is not True or result[stage].get("task_count") != 1
        for stage in ("read_only", "compact_read_only")
    ):
        raise SystemExit("MCP stdio probe did not read one task in both read-only stages")

    installation = json.loads(
        run_mcp_step(
            "provenance and receipt validation",
            [
                *python,
                "-c",
                """
import json
import sys
from importlib.metadata import distribution, version
from pathlib import Path

import mcp
import project_kernel
from project_kernel.contracts.validation import validate_command_receipt
from project_kernel.interfaces.headless import mcp as server

receipt = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))["first"]["receipt"]
validate_command_receipt(receipt)
kernel = distribution("project-kernel")
print(json.dumps({
    "executable": sys.executable,
    "prefix": sys.prefix,
    "base_prefix": sys.base_prefix,
    "optimization": sys.flags.optimize,
    "project_kernel": project_kernel.__file__,
    "project_kernel_version": kernel.version,
    "mcp_server": server.__file__,
    "mcp_sdk": mcp.__file__,
    "mcp_sdk_version": version("mcp"),
    "direct_url": json.loads(kernel.read_text("direct_url.json")),
}))
""",
                str(result_path),
            ],
            cwd=cwd,
            env=env,
        )
    )
    if (
        Path(installation["executable"]) != executable
        or Path(installation["prefix"]).resolve() != venv.resolve()
        or installation["prefix"] == installation["base_prefix"]
        or installation["optimization"] != 0
        or any(
            not Path(installation[module]).resolve().is_relative_to(venv.resolve())
            for module in ("project_kernel", "mcp_server", "mcp_sdk")
        )
    ):
        raise SystemExit("MCP stdio imports did not come from the fresh virtual environment")
    direct_url = installation["direct_url"]
    if (
        direct_url.get("url") != wheel.as_uri()
        or direct_url.get("archive_info", {}).get("hashes", {}).get("sha256") != wheel_sha256
    ):
        raise SystemExit(
            "MCP stdio project-kernel installation does not match the freshly built wheel"
        )

    return {
        "status": "passed",
        "wheel": str(wheel),
        "wheel_sha256": wheel_sha256,
        "probe": MCP_PROBE.as_posix(),
        "summary": summary,
        "installation": installation,
        "result_path": str(result_path),
        "result": result,
    }


def main(argv: list[str] | None = None) -> int:
    root = Path(__file__).resolve().parents[3]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--package-dir", type=Path, default=root / "project-package" / "kernel")
    parser.add_argument("--wheel", type=Path)
    parser.add_argument("--sdist", type=Path)
    parser.add_argument(
        "--build",
        action="store_true",
        default=False,
        help="build fresh artifacts instead of using --wheel/--sdist",
    )
    parser.add_argument(
        "--mcp-stdio", action="store_true", help="install and probe the fresh wheel over MCP stdio"
    )
    parser.add_argument(
        "--mcp-report", type=Path, help="write the successful MCP stdio evidence to this JSON file"
    )
    args = parser.parse_args(argv)
    build_fresh = args.build or args.wheel is None or args.sdist is None
    if args.mcp_stdio and not build_fresh:
        parser.error("--mcp-stdio requires freshly built artifacts")
    if args.mcp_report is not None and not args.mcp_stdio:
        parser.error("--mcp-report requires --mcp-stdio")
    scratch = root / ".validation-tmp"
    scratch.mkdir(parents=True, exist_ok=True)
    work = scratch / f"rp02-verify-{uuid.uuid4().hex}"
    work.mkdir(parents=True, exist_ok=False)
    env = mcp_probe_environment(work) if args.mcp_stdio else None
    if build_fresh:
        wheel, sdist = build(args.package_dir, work / "dist", env=env)
    else:
        wheel, sdist = args.wheel, args.sdist
    facts = inspect_distributions(wheel, sdist, work, env=env)
    output = {
        "wheel": wheel.name,
        "wheel_contracts": facts["wheel_contract_json"],
        "sdist": sdist.name,
        "sdist_contracts": facts["sdist_contract_json"],
        "probe": facts["probe"],
    }
    if env is not None:
        report = probe_installed_mcp(wheel, work / "mcp-stdio", root, env=env)
        output["mcp_stdio"] = report
        if args.mcp_report is not None:
            args.mcp_report.parent.mkdir(parents=True, exist_ok=True)
            args.mcp_report.write_text(
                json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
    print(json.dumps(output, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
