# 本地 MCP 与桌面工作台接入

按 [发行说明](release.md) 完成安装后，在宿主控制的绝对路径保存 JSON 配置。以下 PowerShell 示例在当前目录创建独立测试配置与 SQLite 账本路径：

```powershell
$config = @{
  store_path = (Join-Path $PWD 'demo.sqlite')
  project_id = 'local-project'
  store_id = 'local-store'
  principal = 'local-agent'
  capabilities = @('project.read', 'design.write')
  mode = 'test'
}
[System.IO.File]::WriteAllText((Join-Path $PWD 'host.json'), ($config | ConvertTo-Json))
```

## MCP stdio 接入

在支持 stdio 的 MCP 客户端配置中，将 `command` 设为已安装 `project-kernel[mcp]` 的虚拟环境 `python.exe` 绝对路径，`args` 设为：

- 默认紧凑模式：`["-B", "-m", "project_kernel.interfaces.headless.mcp", "--config", "C:/abs/path/to/host.json"]`
- 轻量作用域交接模式（`ordinary-light`）：追加 `"--scoped-ordinary", "--handoff-scope", "work:demo"`（需赋予 `knowledge.write` 权限以写入交接）。

工具写入前需读取目标版本；遇到过期冲突时重新读取并核对最新依据；写入结果未知时按原幂等键对账。冻结 v1 信封与示例位于 `contracts/v1` 目录。

## DSH 与 Hannes 工作台

- **DSH Desktop**：推荐使用随包脚本 `.\project-package\extensions\dsh-kernel-frontend\install-dsh-plugin.ps1` 自动配置。手动配置 Cordis 插件时，保留解压根目录结构，将 `native-tools.mjs` 与 `workbench/index.mjs` 指向解压后的绝对文件 URI，并配置相同的 `repoRoot`、`pythonExecutable` 与可写的 `projectDataRoot`（也可在 `cordis.patch.yml` 中启用 `autoConfigure: true` 自动解析同包根目录的 `xiaobai-bundle.json`）。
- **Hannes 独立宿主**：插件导出入口为 `project-package/extensions/hannes-workbench/package.json`（客户端描述符 `client/agnes.client.json`），要求 Node.js >= 24.10。
