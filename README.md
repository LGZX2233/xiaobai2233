# xiaobai

[![CI](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml/badge.svg)](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg) ![Python 3.12+](https://img.shields.io/badge/python-%3E%3D3.12-3776AB.svg) [![DSH Plugin](https://cdn.dsh.so/badge/dsh-xiaobai-ledger-lgzx2233.svg)](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)

中文 · [English](README.en.md) · [复现与测试指南](docs/reproducibility.md) · [DSH / MCP 接入说明](docs/integration.md) · [版本与验证范围](docs/release.md)

xiaobai 是由人主导的开源 AI 工程协作框架、本地 SQLite 账本与 Skill 体系，用来解决**多模块、多轮修订、跨会话接力**项目中的约束丢失、职责不清与审批依据脱节问题。

**适用边界**：单次脚本或孤立小改直接在宿主对话里完成即可；当需求跨模块落实、接口反复修订或交付前需要人审绑定不可变快照依据时，启用 xiaobai 才有明显收益。

---

<a id="quick-start"></a>

## 一、3 分钟亲自验证（两条最小路径）

### 路径 A：本地运行内核核心闭环与完整测试集（Python ≥ 3.12）

```bash
git clone https://github.com/LGZX2233/xiaobai2233.git
cd xiaobai2233

python -m venv .venv
# Linux/macOS: source .venv/bin/activate | Windows: .\.venv\Scripts\Activate.ps1
python -m pip install -e "project-package/kernel[mcp,test,dev]"

# 1) 10 秒看懂核心价值：需求升版触发旧审批失效 (superseded) + 跨会话 SHA-256 文件漂移检测
python -B examples/repro_core_loop.py

# 2) 一键跑完自包含公开单测与协议测试
python -B -m pytest -c project-package/kernel/pyproject.toml

# 3) 检查文档零死链
python -B scripts/check_public_links.py
```

或者直接以零配置 MCP 方式把当前工作区接进你的 AI 客户端（生成独立本地 SQLite 账本 `.xiaobai/handoff.sqlite`）：

```bash
xiaobai-mcp --workspace .
```

### 路径 B：在 DeepSeek Harness (DSH) 中安装插件工作台

轻量独立分发包已同步发布于 [`LGZX2233/dsh-xiaobai-ledger`](https://github.com/LGZX2233/dsh-xiaobai-ledger)（已录入 [`dsh.so`](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)）：

```bash
dsh plugin --profile web add github:LGZX2233/dsh-xiaobai-ledger
```

若暂未从 PyPI 安装 `project-kernel[mcp]`，可从本仓库 [v0.52.0 Release](https://github.com/LGZX2233/xiaobai2233/releases/tag/v0.52.0) 下载 `project_kernel-0.52.0-py3-none-any.whl` 并指向本地解释器：`npx github:LGZX2233/dsh-xiaobai-ledger --wheel ./project_kernel-0.52.0-py3-none-any.whl`。

---

## 二、仓库目录结构（公开仓实有路径）

| 路径 | 说明 |
| :--- | :--- |
| [`project-package/kernel/`](project-package/kernel/README.md) | `project-kernel` 核心 SQLite 账本（33 张表）、状态机、RPC 与 `xiaobai-mcp` CLI 源码 |
| [`project-package/kernel/contracts/`](project-package/kernel/contracts/v1/bundle-manifest.json) | 冻结 v1（`1.0.0`）与增量 v1.1 / v2 / execution_flow 契约与摘要清单 |
| [`project-package/kernel/bridge/`](project-package/kernel/bridge/protocol/client.mjs) | Node 无状态 NDJSON 协议桥（超时记 `unknown` 并按幂等键对账） |
| [`project-package/extensions/`](project-package/extensions/dsh-kernel-frontend/README.md) | DSH 插件适配层与 Hannes 模块工作台前端/服务端实现 |
| [`project-package/showcase/`](project-package/showcase/README.md) | 零依赖静态可交互展示页（自导入 24 模块、红绿 Diff 与审批指纹演示） |
| [`tests/`](tests/README.md) | 从研发主仓导出的自包含公开测试集（`p00`–`p13`、`g2_acceptance`、`bridge/`、`mcp/`） |
| [`examples/repro_core_loop.py`](examples/repro_core_loop.py) | 10 秒可运行的端到端最小闭环示例脚本 |
| [`skills/`](skills/README.md) | 三条可独立使用的工程协作技能：[`$records`](skills/kernel-maintain-records/SKILL.md) / [`$sync`](skills/kernel-sync-module-design/SKILL.md) / [`$grow`](skills/kernel-grow-skills/SKILL.md) |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Ubuntu + Windows 自动化 CI（Ruff + Pytest + 复现脚本 + Node 协议桥 + 分发包构建探针） |

---

## 三、工作台实机预览

[![工作台模块视图：负责工作、版本与关联会话](screenshots/02-module-light.png)](screenshots/02-module-light.png)

在支持的桌面宿主内，原生对话组件直接嵌在工作详情旁并保持各自草稿焦点；其他工作产生待审批快照或异常时，顶栏以克制短条提示。[DSH 页内对话框实拍](screenshots/08-inline-conversation-dark.png) · [跨工作后台提醒实拍](screenshots/10-workbench-attention.png)

<details>
<summary>展开更多实拍截图（总览 / 对话泳道 / 版本差异 / 技能与错误库 / 桌宠）</summary>

[项目总览](screenshots/01-overview-light.png) · [对话与尝试泳道](screenshots/03-conversation-swimlane-light.png) · [需求版本红绿对照](screenshots/04-versions-light.png) · [技能适用条件与反例](screenshots/05-skills-light.png) · [错误回归档案](screenshots/06-errors-light.png) · [桌宠工作台提示](screenshots/07-whale-workbench-light.png) · [Hannes 页内回复](screenshots/09-hannes-inline-conversation.png)

</details>

---

## 四、开源许可与已验证边界

- **已验证状态**：代码、冻结契约、MCP stdio 探针、`xiaobai-mcp`、`repro_core_loop.py` 与桌面工作台均在本仓 `tests/` 与 GitHub Actions CI 中持续验证；历史 `2026-11-20` 基线基准快照见 [`public-benchmark.json`](public-benchmark.json)。
- **尚待验证边界**：整体发布状态仍标记为 **`release_approved=false`**，内置协作 Skill 处于 **`trial / not_validated`**；真实生产多租户托管部署、多人正式签发及长期任务净收益仍在持续实测中。
- **开源许可**：采用标准 [MIT License](LICENSE)（`Copyright (c) 2026 LGZX2233 / xiaobai contributors`）。
