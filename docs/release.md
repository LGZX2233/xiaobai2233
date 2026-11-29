# xiaobai v0.51.0 标准 MIT 发行说明

`v0.51.0` 为标准 MIT 开源完整包（包含纯 Python wheel `project_kernel-0.51.0-py3-none-any.whl`、Node 协议桥、DSH / Hannes 工作台插件及项目 Skill）。要求 **Python >= 3.12**。既有 `v0.50.0` 历史归档继续保留在其 Release 标签下。

## 1. 安装内核与 MCP 支持

解压 `xiaobai-v0.51.0-win-x64.zip` 后，打开已激活的 Python 3.12+ 虚拟环境，进入解压根目录运行：

```powershell
./install.ps1
```

或手动执行安装与依赖完整性检查：

```powershell
python -m pip install "project_kernel-0.51.0-py3-none-any.whl[mcp]"
python -m pip check
```

如需指定其他虚拟环境解释器，可运行 `./install.ps1 -Python 'C:/path/to/venv/Scripts/python.exe'`。

## 2. 一键接入 DSH Desktop（可选）

先启动一次 DeepSeek Harness Desktop 初始化 `desktop` profile，然后完全退出。在解压根目录（或完整源码根目录）执行：

```powershell
& .\project-package\extensions\dsh-kernel-frontend\install-dsh-plugin.ps1
```

脚本自动识别 `xiaobai-bundle.json`（或源码 `pyproject.toml`），准备独立 Python 3.12+ 运行环境并注册 `@project-kernel/dsh-kernel-frontend`。若 DSH 正在运行，可加 `-PrepareOnly` 后在「设置 → 插件管理器 → 添加插件」粘贴输出的 `link:` 路径。

## 3. 版本与许可口径

- 产品版本：`0.51.0`（冻结 v1 协议版本：`1.0.0`，发布状态：`release_approved=false`）。
- 许可协议：标准 [MIT](../LICENSE)，学术引用见 [CITATION.cff](../CITATION.cff)。
- 宿主与 MCP 接入详情见 [接入指南](integration.md)。
