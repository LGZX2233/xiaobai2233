# xiaobai 独立运行内核（`project-kernel`）

`project-kernel`（版本 `0.52.0`，Python 导入名 `project_kernel`，要求 Python ≥3.12）是一套不绑定特定 Agent 宿主的独立本地项目账本内核，用来管理需求/模块精确版本、防并发覆盖的事务写入、轻重执行流与外部交付对账。产品总览见 [项目入口](../../README.md)，完整架构与节点树见 [文档目录](../docs/README.md)，仓库治理见 [管理区使用说明](../../kernel-management/docs/使用说明.md)。

## 目录与打包结构

| 路径 | 职责 |
| --- | --- |
| `src/project_kernel/` | Python 核心内核、显式组合根、协议服务、Headless/MCP/CLI 入口与 `workspace_layout` 脚手架 |
| `bridge/protocol/` | 无状态 Node JSON-RPC 客户端与 RFC 8785 摘要模块（[说明](bridge/README.md)） |
| `contracts/` | 源树 **31 个**版本化 JSON 契约文件（冻结 `v1/`、增量 `v1_1/`、opt-in 只读 `v2/`、`negotiation_v1/`、`execution_flow_v1/`、`headless/`；[说明](contracts/README.md)） |
| `tools/` | 平台引导生成（`generate_platform_bootstrap.py`）、文档/模块/工作区一致性检查与基线生成工具 |
| `pyproject.toml` / `setup.py` | 包元数据与构建脚本；无 `[project.scripts]` 别名；可选依赖 `project-kernel[mcp]`（`mcp>=2.3,<2.4`）与 `project-kernel[windows-sandbox]`；wheel 自动将 `contracts/**/*.json` 原字节打入 `project_kernel/_resources/contracts/` |

## 三态能力视图

### 态 A：已落地且可运行的当前事实

#### 1. 独立运行入口

全部 CLI 入口统一通过已安装或源码可导入的 `python -B -m ...` 运行，不依赖 DSH 或 Hannes Workbench：

| 入口 | 调用方式 / 说明 |
| --- | --- |
| 受信 Python 工厂 | `bootstrap.build_server`、`build_human_server`、`identity_server.build_identity_server`、`interfaces.headless.host.open_session` / `MachineSession` |
| 私有 JSONL stdio 宿主 | `python -B -m project_kernel.interfaces.headless.host --config HOST.json` |
| 官方 SDK MCP stdio 桥 | `python -B -m project_kernel.interfaces.headless.mcp --config HOST.json [--native-project-experience]` |
| 真人审批 CLI | `python -B -m project_kernel.interfaces.headless.human_cli --config HUMAN.json`（7 子命令：`list` / `show` / `decide` / `revoke` / `export` / `record-offline` / `expire-due`） |
| 模块组合 CLI | `python -B -m project_kernel.interfaces.headless.combination_cli --config COMB.json`（`list`/`status`/`seal`/`propose`/`adopt`） |
| 受信架构输入发布 CLI | `python -B -m project_kernel.interfaces.headless.execution_host --config HOST.json --architecture-input REVIEWED.json ...` |
| 离线 test Store 维护 CLI | `python -B -m project_kernel.evidence.recover --config RECOVERY.json` |
| 文档与工作区工具 CLI | `python -B -m project_kernel.interfaces.headless.doc_index`、`project_kernel.workspace_layout`、`profile`、`skill_growth` 与 `python -B project-package/kernel/tools/generate_platform_bootstrap.py` |
| 内核升级调优 CLI | 从仓库根目录运行 `python -B -m project_kernel.interfaces.headless.upgrade_tuning --goal "给事件查询增加翻页，续页沿用首次读取的水位"`。标准输出为可解析的 JSON。用 `--module K-QUERIES` 核对指定节点，可重复传入。[如何读结果](../docs/modules/context-selection.md#upgrade-tuning) |

详细配置与操作规格见[独立本机宿主、MCP 桥与运维 CLI 接入](../docs/integration/local-headless-host.md)、[无界面 Agent 适配与输出治理](../docs/architecture/headless-adapter.md)与[Windows AppContainer 接入](../docs/integration/windows-appcontainer.md)。

#### 2. 协议、能力与工具基线

- **协议协商面**：项目机器默认 `initialize` 公告为 v1 **31/13**（全条件上限 36/14）、v1.1 **53/25**（全条件上限 58/27）、显式 v2 **0/14**（开 corpus 0/15）；`capabilities.describe/1` 固定全集 **95 项**（67/28）。
- **能力授予口径**：`bootstrap.granted_capabilities(protocol_version)` 对 `1.0.0` 返回 **12 项**，对 `1.1.0`/`2.0.0` 返回 **16 项**。
- **Headless 技能矩阵**：[capability-matrix.v2.json](contracts/headless/capability-matrix.v2.json) 为 **matrix `2.6.0` / protocol `1.1.0`**，共 **9 个** skill、**52 个**去重命令、**22 个**去重查询；`records.commit_batch` 与同步查询三元组走专用聚合方法；`client.query_v1_1`、`client.context_render` 与 `client.search_knowledge` / `search_knowledge_envelope` 分别承接对应协议面。
- **MCP `tools/list` 基线**（完整 16 授权、`role="full"`）：默认隐式 compact 只读 **2 / 4**、可写 **3 / 6**（聚合关/开）；`tool_names="legacy"` 只读 **22 / 24**、可写 **74 / 77**。

#### 3. 测试与验证归属

- 历史冻结与基础回归位于包外[原始验证测试集](../../kernel-management/executions/legacy-migration/designs/existing-implementation/flows/original-validation/tests/README.md)；后续增量功能、宿主联调与缺陷修复测试分别归属 `kernel-management/executions/` 下对应执行包（如 [20261105-runtime-application-integration](../../kernel-management/executions/20261105-runtime-application-integration/README.md)、[20261118-backend-handoff](../../kernel-management/executions/20261118-backend-handoff/README.md)）。
- 本地运行 pytest 与清理校验遵循[本地验证输出规则](../docs/development/repository-layout.md#local-validation-output)（显式 `-B`、`-c project-package/kernel/pyproject.toml` 与 `.validation-tmp/` 下独立 `--basetemp`）。

### 态 B：局部实现 / 仅夹具 / 待接线

- **分层可达而非 blanket 全量可达**：`corpus`、`profile.view`、v2 `context.render`、人类专属命令（9 项）、独立身份命令（2 项）及依赖外部 provider/adapter/checker 的命令按入口与装配条件分层开放，不全部进入普通 MCP 工具目录。
- **独立运行局部缺口**：`build_identity_server` 尚无独立 `-m` 产品 CLI；`WindowsAppContainerExecutor` 与内建 `dsh_process`/`dsh_native` 仅限显式 `mode=test` 配置（注：`generate_platform_bootstrap.py` 已支持相对 `--out-dir` 归一化为绝对路径）。

### 态 C：远期架构与科研演进锚点

- 独立内核包、精确引用、可替换模板（`workspace_layout`）与多宿主 transport 为[科研演进路线](../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/docs/research-roadmap-20261119.md)的七大方向（尤其多 Agent 协作拓扑、上下文压缩与新型编程架构）提供可复用底座。

> 历次对外封包、MCP 与验证流水归档见[历史变更日志](../docs/architecture/history-changelog.md)。

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| 技能矩阵与多入口可达分层 | 态 A / 态 B（已明确分层） | `capability-matrix.v2.json` 2.6.0 覆盖 52/22；批量/同步走专用聚合，条件查询与人类/身份入口分立 | `contracts/headless/capability-matrix.v2.json`、`mcp.py` 实测 | 变更能力面时同步更新矩阵、MCP 与节点边界表（`K-CONTRACTS` / `K-BOOTSTRAP`） |
| 引导生成器与身份 CLI | 态 B（局部缺口） | 身份服务尚缺独立 `-m` 运维 CLI；`generate_platform_bootstrap.py` 相对 `--out-dir` 已修复 | 2026-11-26 源码核对 | 明确身份运维入口形态（`K-BOOTSTRAP` / `K-IDENTITY`） |
| 安装包生产部署与 OS 隔离 | `release_approved=false` | 已验 wheel 打包与单机/test 宿主；生产 provider、完整 OS 隔离与多租户未验收 | `verify_distribution.py` 与各执行包单机证据 | 在目标部署环境完成安装态生产验收（`K-ROOT` / `K-BOOTSTRAP`） |
