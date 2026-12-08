"""Generate per-platform MCP bootstrap kits (PK-ASSET-EXP-20261026, M3).

For each target AI-coding platform this tool emits ready-to-install MCP
configuration snippets plus the kernel host config they point at. Pointers
carry guidance and launch commands only — design assets are never copied
into the output; hosts read them through the kernel's ``kernel://assets/``
resources and skill prompts. The standard preset is read-only by default;
the ordinary-light preset grants only project reads and handoff writes.

Usage (from the repository root, always with -B per workspace rules):

    python -B project-package/kernel/tools/generate_platform_bootstrap.py
    python -B project-package/kernel/tools/generate_platform_bootstrap.py \\
        --platforms claude-code,codebuddy --allow-commands --out-dir D:/deploy/mcp
    python -B project-package/kernel/tools/generate_platform_bootstrap.py --preset ordinary-light --out-dir mcp-light
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

sys.dont_write_bytecode = True

_REPO_ROOT = Path(__file__).resolve().parents[3]
_DEFAULT_OUT = (
    _REPO_ROOT
    / "kernel-management/executions/20261026-mcp-asset-exposure/docs/platform-bootstrap"
)

ALL_PLATFORMS = ("claude-code", "codex", "codebuddy", "generic")
_PRESETS = ("standard", "ordinary-light")

_READ_CAPABILITIES = ["project.read"]
_WRITE_CAPABILITIES = ["project.read", "design.write"]
_HANDOFF_CAPABILITIES = ["project.read", "knowledge.write"]

# Match mcp_handoff.normalize_handoff_scope without requiring a kernel install.
_HANDOFF_SCOPE_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")

_SERVER_NAME = "project-kernel"
_SERVER_MODULE = "project_kernel.interfaces.headless.mcp"

_POINTER_BODY = """\
## project-kernel 内核接入（由 generate_platform_bootstrap.py 生成）

本项目的内核设计资产（模块架构、需求、技能、错误与知识记录）经 project-kernel
MCP server 暴露，不要依赖散落的文件副本：

- **prompts**：通过 `prompts/list` 查看当前角色可用的项目技能，以清单中的名称调用
  `prompts/get`，读取对应版本的记录维护、技能成长等方法。
- **resources**：`kernel://assets/...` — 只读资产树（架构/需求/错误/知识/规则/导航），
  每个资源带 `_meta.kernel.sha256`，可用于对账。
- **tools**：默认先用 `discover({"action":"project.overview"})` 查 schema，再用
  `query({"query":"project.overview","payload":{}})` 读项目概况。`command` 只在
  `allow_commands=true` 且有可用的授权命令时公告。聚合启用时，`project.read`
  开放 `sync` / `pull`，`allow_commands=true` 且授予 `design.write` 才开放 `commit`。
  通用 stdio 不保证宿主能观测每个模型步；写入只走授权工具，禁止直接编辑仓库资产文件。

Server 配置见本目录 README.md；`asset_root` 指向仓库根，`PK_ASSET_RESOURCES=0`
可整体回滚资产暴露层，`PK_AGGREGATE_TOOLS=0` 可关闭聚合工具。
"""


_ORDINARY_LIGHT_GUIDANCE = """\
启动会话时先用 `handoff_read({})` 读取当前作用域的交接。返回空记录时可直接开展工作。
阶段结束时用 `handoff_write` 保存一次交接，填写 `title` 和 `claim`，按需附上
`files`、`exclusions` 和 `open`。已有交接带文件标记时，只需重新读取标记为 `drifted` 的文件。

这两个工具是 `ordinary-light` 的默认工具。显式配置 `module_context` 后可用第三个工具
`kernel_module_context` 读取模块索引和选定模块的正文。`full`/`legacy` 组合在一次允许写入、
关闭聚合工具的实测中列出 74 个工具。轻版默认只载入上述两个交接工具。
"""


def _default_python(repo_root: Path) -> str:
    candidate = repo_root / ".venv/Scripts/python.exe"
    if candidate.is_file():
        return candidate.as_posix()
    return "python"


def _server_entry(config_path: str, python_exe: str) -> dict:
    return {
        "command": python_exe,
        "args": ["-B", "-m", _SERVER_MODULE, "--config", config_path],
    }


def _toml_value(value):
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, list):
        return "[" + ", ".join(_toml_value(item) for item in value) + "]"
    raise TypeError(f"unsupported TOML value: {type(value)!r}")


def build_payloads(
    *,
    repo_root: Path,
    out_dir: Path,
    python_exe: str,
    platforms,
    allow_commands: bool,
    project_id: str,
    store_id: str,
    principal: str,
    mode: str,
    preset: str = "standard",
    handoff_scope: str | None = None,
) -> dict[str, str]:
    """Return {posix relpath: content} for the requested platforms."""
    if preset not in _PRESETS:
        raise ValueError(f"unknown preset: {preset}")
    ordinary_light = preset == "ordinary-light"
    if handoff_scope is not None:
        if not ordinary_light:
            raise ValueError("--handoff-scope requires --preset ordinary-light")
        if not isinstance(handoff_scope, str) or not _HANDOFF_SCOPE_RE.fullmatch(handoff_scope.strip()):
            raise ValueError("--handoff-scope must be a valid non-empty handoff scope")
        handoff_scope = handoff_scope.strip()
    repo_posix = repo_root.resolve().as_posix()
    out_dir = out_dir.resolve()
    config_rel = "generic/host-config.json"
    config_path = (out_dir / config_rel).as_posix()
    entry = _server_entry(config_path, python_exe)
    capabilities = _WRITE_CAPABILITIES if allow_commands else _READ_CAPABILITIES
    pointer = _POINTER_BODY
    if ordinary_light:
        allow_commands = True
        capabilities = _HANDOFF_CAPABILITIES
        entry["args"].append("--scoped-ordinary")
        if handoff_scope is not None:
            entry["args"].extend(("--handoff-scope", handoff_scope))
        pointer = (
            "## project-kernel 轻量交接\n\n"
            + _ORDINARY_LIGHT_GUIDANCE
            + "\n平台配置方式见接入套件 README.md。\n"
        )
    payloads: dict[str, str] = {}

    def emit(rel: str, content: str) -> None:
        payloads[rel] = content

    host_config = {
        "store_path": (out_dir / "generic/project.sqlite").as_posix(),
        "project_id": project_id,
        "store_id": store_id,
        "principal": principal,
        "capabilities": capabilities,
        "mode": mode,
        "allow_commands": allow_commands,
        "asset_root": repo_posix,
    }
    if ordinary_light:
        host_config.update(tool_profile="compact", workspace_root=repo_posix)
    emit(config_rel, json.dumps(host_config, ensure_ascii=False, indent=2) + "\n")

    mcp_servers = {"mcpServers": {_SERVER_NAME: entry}}
    servers_json = json.dumps(mcp_servers, ensure_ascii=False, indent=2) + "\n"
    codex_toml = (
        f"[mcp_servers.{_SERVER_NAME}]\n"
        f"command = {_toml_value(entry['command'])}\n"
        f"args = {_toml_value(entry['args'])}\n"
    )

    if "claude-code" in platforms:
        emit("claude-code/mcp.json", servers_json)
        emit("claude-code/CLAUDE-snippet.md", pointer)
    if "codex" in platforms:
        emit("codex/config.toml.snippet", codex_toml)
        emit("codex/AGENTS-snippet.md", pointer)
    if "codebuddy" in platforms:
        emit("codebuddy/mcp.json", servers_json)
        emit("codebuddy/README.md", pointer)
    if "generic" in platforms:
        emit("generic/README.md", pointer)

    if ordinary_light:
        readme = _render_ordinary_light_readme(
            platforms=platforms, servers_json=servers_json, handoff_scope=handoff_scope
        )
    else:
        readme = _render_readme(
            platforms=platforms,
            python_exe=python_exe,
            config_rel=config_rel,
            capabilities=capabilities,
            allow_commands=allow_commands,
            repo_posix=repo_posix,
        )
    emit("README.md", readme)
    return payloads


def _render_readme(*, platforms, python_exe, config_rel, capabilities, allow_commands, repo_posix) -> str:
    caps = ", ".join(capabilities)
    write_note = (
        "已启用写命令（allow_commands=true），写入仍受 capabilities 与冻结 schema 门控。"
        if allow_commands
        else "默认只读（allow_commands=false）：只暴露查询与聚合读工具；"
        "需要写入时在 host-config.json 设 allow_commands=true 并授予 design.write。"
    )
    lines = [
        "# project-kernel MCP 接入套件（生成的引导件，不含资产正文）",
        "",
        f"- 仓库根（asset_root）：`{repo_posix}`",
        f"- Python 解释器：`{python_exe}`",
        f"- 宿主配置：`{config_rel}`（capabilities: {caps}）",
        f"- 写权限：{write_note}",
        "",
        "## 安装",
        "",
    ]
    if "claude-code" in platforms:
        lines += [
            "### Claude Code",
            "",
            "- 将 `claude-code/mcp.json` 的 `mcpServers` 条目合并进项目 `.mcp.json`，",
            "  或执行 `claude mcp add-json project-kernel \"$(cat claude-code/mcp.json | jq .mcpServers.\\\"project-kernel\\\")\"；",
            "- 将 `claude-code/CLAUDE-snippet.md` 内容追加到 `CLAUDE.md`（仅指针，不复制资产）。",
            "",
        ]
    if "codex" in platforms:
        lines += [
            "### Codex CLI",
            "",
            "- 将 `codex/config.toml.snippet` 合并进 `~/.codex/config.toml`；",
            "- 将 `codex/AGENTS-snippet.md` 内容追加到仓库 `AGENTS.md` 的技能节之后。",
            "",
        ]
    if "codebuddy" in platforms:
        lines += [
            "### CodeBuddy / WorkBuddy",
            "",
            "- 在连接器管理页选择自定义 MCP server，粘贴 `codebuddy/mcp.json` 内容并信任；",
            "- `codebuddy/README.md` 可作为会话内引导说明。",
            "",
        ]
    lines += [
        "## 启动与验证",
        "",
        f"Server 由平台经 stdio 拉起：`{python_exe} -B -m {_SERVER_MODULE} --config <{config_rel} 的绝对路径>`。",
        "",
        "冒烟顺序：",
        "",
        "1. 用 `prompts/list` 查看当前角色的技能名称，再用 `prompts/get` 读取正文；",
        "2. `resources/list` 应返回 `kernel://assets/AGENTS.md` 等条目（带 sha256 meta）；",
        "3. `resources/read` 读取一个资源并核对 `_meta.kernel.sha256` 与 asset-manifest.json 一致；",
        '4. 默认用 `discover({"action":"project.overview"})` 发现 schema，再用',
        '   `query({"query":"project.overview","payload":{}})` 读取项目概况；',
        "5. `command` 仅在 `allow_commands=true` 且有可用的授权命令时公告。聚合启用时，",
        "   `project.read` 开放 `sync` / `pull`；`allow_commands=true` 且授予 `design.write` 才开放 `commit`。",
        "   可选写入验证：用已授权的写工具提交一次设计变更，核对 receipt 与 revision 链。",
        "   通用 stdio 不保证宿主能观测每个模型步。",
        "",
        "## 旧部署示例",
        "",
        '仅在兼容旧宿主时，在 `host-config.json` 中设置 `{"tool_names":"legacy"}`。',
        "此时使用旧长名；例如聚合已启用且有写入授权时，可调用 `kernel_host_commit_batch`。",
        "",
        "## 回滚",
        "",
        "- `PK_ASSET_RESOURCES=0` 关闭 resources/prompts 层；",
        "- `PK_AGGREGATE_TOOLS=0` 回退聚合工具目录；",
        "- 从平台移除本 server 条目即完全下线。",
        "",
        "平台未在列表中的（如 Cursor）：任何支持 stdio MCP 的宿主均可直接使用",
        "`generic/host-config.json` 与 `mcpServers` JSON 形态接入。",
        "",
    ]
    return "\n".join(lines)


def _render_ordinary_light_readme(*, platforms, servers_json, handoff_scope) -> str:
    lines = [
        "# project-kernel MCP 轻量交接套件",
        "",
        "使用启动片段里 `command` 指定的 Python 安装 `project-kernel[mcp]`。",
        "平台通过 stdio 启动 MCP。保留片段中 `args` 的每个独立参数，包括指向",
        "`generic/host-config.json` 的绝对路径和 `--scoped-ordinary`。",
        "宿主配置授予 `project.read` 和 `knowledge.write`，交接写入套件内的 SQLite Store。",
        "",
        "## 接入平台",
        "",
    ]
    if "claude-code" in platforms:
        lines.append("- Claude Code 将 `claude-code/mcp.json` 中的服务器条目合并到项目 `.mcp.json`。")
    if "codex" in platforms:
        lines.append("- Codex CLI 将 `codex/config.toml.snippet` 合并到 `~/.codex/config.toml`。")
    if "codebuddy" in platforms:
        lines.append("- CodeBuddy / WorkBuddy 在自定义 MCP 连接器中粘贴 `codebuddy/mcp.json`。")
    lines += [
        "- 其他 stdio MCP 平台可合并下列 `mcpServers` 条目，或在界面中分别填写 `command` 和 `args`。",
        "",
        "```json",
        servers_json.rstrip(),
        "```",
        "",
        "## 验证与使用",
        "",
        "重新打开平台连接，在工具列表中确认 `handoff_read` 与 `handoff_write` 已就绪。",
        "",
        _ORDINARY_LIGHT_GUIDANCE.rstrip(),
        "",
        "## 交接作用域",
        "",
        (
            f"此套件的作用域为 `{handoff_scope}`。"
            if handoff_scope is not None
            else "此套件使用默认的 `handoff-current` 交接。"
        ),
        "按工作或模块维护独立交接时，生成套件时指定 `--handoff-scope work:<id>` 或",
        "`--handoff-scope module:<id>`（替换 `<id>`）。续接时沿用同一个 Store 和作用域。",
        "",
    ]
    return "\n".join(lines)


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Per-platform MCP bootstrap kit generator")
    parser.add_argument("--repo-root", default=str(_REPO_ROOT), type=Path)
    parser.add_argument("--out-dir", default=str(_DEFAULT_OUT), type=Path)
    parser.add_argument("--platforms", default=",".join(ALL_PLATFORMS))
    parser.add_argument("--python", default=None, help="server 解释器路径（默认取仓库 .venv）")
    parser.add_argument("--allow-commands", action="store_true", help="host-config 启用写命令")
    parser.add_argument("--preset", choices=_PRESETS, default="standard")
    parser.add_argument("--handoff-scope", help="ordinary-light 交接作用域，例如 work:<id>")
    parser.add_argument("--project-id", default="local-project")
    parser.add_argument("--store-id", default="local-store")
    parser.add_argument("--principal", default="platform-agent")
    parser.add_argument("--mode", default="test")
    args = parser.parse_args(argv)
    platforms = tuple(
        platform.strip() for platform in args.platforms.split(",") if platform.strip()
    )
    unknown = [platform for platform in platforms if platform not in ALL_PLATFORMS]
    if unknown:
        parser.error(f"unknown platforms: {', '.join(unknown)} (known: {', '.join(ALL_PLATFORMS)})")
    repo_root = args.repo_root.resolve()
    out_dir = args.out_dir.resolve()
    python_exe = args.python or _default_python(repo_root)
    try:
        payloads = build_payloads(
            repo_root=repo_root,
            out_dir=out_dir,
            python_exe=python_exe,
            platforms=platforms,
            allow_commands=args.allow_commands,
            project_id=args.project_id,
            store_id=args.store_id,
            principal=args.principal,
            mode=args.mode,
            preset=args.preset,
            handoff_scope=args.handoff_scope,
        )
    except ValueError as error:
        parser.error(str(error))
    for rel in sorted(payloads):
        target = out_dir / Path(*rel.split("/"))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(payloads[rel], encoding="utf-8", newline="\n")
    display_dir = args.out_dir if args.preset == "standard" else out_dir
    print(f"WROTE {len(payloads)} files under {display_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
