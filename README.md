# xiaobai

[![CI](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml/badge.svg)](https://github.com/LGZX2233/xiaobai2233/actions/workflows/ci.yml) ![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg) ![Python 3.12+](https://img.shields.io/badge/python-%3E%3D3.12-3776AB.svg) [![DSH Plugin](https://cdn.dsh.so/badge/dsh-xiaobai-ledger-lgzx2233.svg)](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)

中文 · [English](README.en.md) · [架构概览](docs/architecture.md) · [复现与测试指南](docs/reproducibility.md) · [DSH / MCP 接入说明](docs/integration.md) · [版本与验证范围](docs/release.md)

xiaobai 是由人主导的开源 AI 工程协作框架、本地 SQLite 账本与 Skill 体系。它帮助团队在**多模块、多轮变更、跨会话接力**的项目里保住原始约束，查清模块职责，并核验模型的操作与交付。

**适用边界**：单次脚本或孤立局部修改可以直接在宿主对话里完成。采用 xiaobai 的时机是同一项要求需要**跨模块落实**、**跨会话交接**，或**交付前需由人核对不可变快照依据**。项目账本把要求、责任模块、版本、核验结果和人工决定连在一起，接手者能够沿记录追溯原文。

---

## 一、我们要解决的五个工程问题

| 长程工程里的问题 | xiaobai 如何处理 |
| :--- | :--- |
| **约束和交接遗漏** | 把硬约束（`constraints`）、废止口径（`superseded`）、当前版本和未决事项随工作持久化，新会话按范围接续；`xiaobai-mcp` 在 Git 仓库下被动探测触及文件并在回读时精准报告漂移。 |
| **架构职责和依赖不清** | 显式登记公共契约、模块职责和直接 `depends_on` / `related_to` 上下游，改动前即可定位受影响的一方。 |
| **操作与交付难以核验** | 记录提案、检查证据、RFC 8785 摘要绑定的人审决定与外部回执；外部效果不确定时保留 `unknown` 待按原幂等键只读对账，避免重复盲试。 |
| **排错办法难以复用** | 成熟排查方法写入带版本的 [`skills/`](skills/README.md)，显式标明适用前提、失效反例与停用条件。 |
| **过程事实缺乏来源** | 工程记录和跨会话交接保留要求、尝试、纠正和核验依据；支持导出可读 `.xiaobai/HANDOFF.md` 镜像供人审阅与安全改写。 |

---

## 二、核心设计思路

- **项目层与模块层共用项目库。** 人定总体设计。项目层管理共同约束、模块边界和契约版本，模块层维护自己的方案、工作与核验。新会话先读项目概览进入对应模块，再按需要回溯原文，不把整仓库上下文硬塞进单次提示。
- **工作按影响范围推进。** 局部修改就地收尾；跨模块交付则冻结候选版本并绑定完整输入与审批快照摘要，做集成核验，再由人正式采用。外部操作结果未知时保持 `unknown`，按原请求对账。
- **在复用时检验经验。** Skill 记录适用边界、反例和停用条件，避免“上次有效但本次前提不成立”的负迁移；工程记录完整保留纠正脉络与检查结果。

> **一个具体例子**：当共享公共接口契约从 v1 升版到 v2 后，在版本页可以按行红绿对照改动原文及受影响的下游模块；此前绑定旧快照的人审批准自动标记为 `superseded`，由负责人决策继续沿用旧依据或按新版重新核验，并直接沿轻指针回到关联模块与原会话现场。

---

## 三、工作台实拍与自导入交互展示页

> **自导入交互展示页（免安装体验）**：无需启动工作台或配置数据库，在仓库根目录运行下面一行命令即可在浏览器直接浏览导入 `xiaobai v0.52.0` 自身的双环反馈、24 模块依赖画布、红绿版本对照与指纹审计卡片：
> `python -B -m http.server 43187 --bind 127.0.0.1` → 访问 `http://127.0.0.1:43187/project-package/showcase/`（[展示页说明](project-package/showcase/README.md) · [网页入口](project-package/showcase/index.html)）

![项目总览：目标、验收标准与按领域分组的模块](screenshots/01-overview-light.png)

[![工作台模块视图：负责工作、版本与关联会话](screenshots/02-module-light.png)](screenshots/02-module-light.png)

- **从项目目标看到责任模块。** 首页集中呈现目标、验收标准、范围与排除项；验收条目直连责任模块与历史修订。
- **从架构图走到模块原件。** 按领域分组的模块卡直接标明上下游依赖，点击即可查看需求、最近变动、执行记录与原文依据。
- **红绿对照核验新旧版本。** 架构或需求升版后，[版本差异视图](screenshots/04-versions-light.png)逐条展示改版影响与受影响工作项，明确旧审批为何失效。
- **原生对话嵌在工作详情旁。** 在支持的桌面宿主中，[DSH 页内对话框](screenshots/08-inline-conversation-dark.png)（以及 [Hannes 页内视图](screenshots/09-hannes-inline-conversation.png)）贴合工作详请展示并保持各自草稿焦点；其他工作产生待审批或异常时，顶栏通过[跨工作后台提醒](screenshots/10-workbench-attention.png)克制提示。
- **复用 Skill 与错题沉淀。** 在工作台直接查阅[技能适用条件与反例](screenshots/05-skills-light.png)及[错误回归档案](screenshots/06-errors-light.png)，[桌宠状态条](screenshots/07-whale-workbench-light.png)实时反映当前工作流态势。

<details>
<summary>查看全部实拍图索引（总览 / 模块 / 泳道 / 版本 / 技能 / 错误 / 桌宠 / 内嵌对话）</summary>

[01 总览](screenshots/01-overview-light.png) · [02 模块视图](screenshots/02-module-light.png) · [03 对话与尝试泳道](screenshots/03-conversation-swimlane-light.png) · [04 版本红绿对照](screenshots/04-versions-light.png) · [05 技能与反例库](screenshots/05-skills-light.png) · [06 错误回归档案](screenshots/06-errors-light.png) · [07 桌宠工作台](screenshots/07-whale-workbench-light.png) · [08 DSH 页内对话](screenshots/08-inline-conversation-dark.png) · [09 Hannes 页内对话](screenshots/09-hannes-inline-conversation.png) · [10 跨工作后台提醒](screenshots/10-workbench-attention.png)

</details>

---

<a id="quick-start"></a>

## 四、三阶快速上手与 3 分钟亲自验证

### 第 1 阶：3 分钟零配置 `xiaobai-mcp`（推荐轻量入口）

只需在日常跨会话任务中保住约束、废止旧规则并感知文件漂移时，无需部署工作台，安装 `project-kernel[mcp]`（见下方克隆命令）后即可直接启动：

```bash
xiaobai-mcp --workspace . --scope work:default
```

- 默认暴露轻量的 `ordinary-light` 两工具面（`handoff_read` / `handoff_write`，亦支持 `--preset read-only`、`--no-mirror`）：
  - **玻璃盒 Markdown 镜像**：每次 `handoff_write` 同步写出确定性 `.xiaobai/HANDOFF.md`（按 scope 隔离到 `.xiaobai/handoffs/*.md`），人可以直接打开查看与修订；下次 `handoff_read` 安全吸纳人类手改，遇到并发更新则回报 `mirror_conflict` 不强盖。无冲突读取会附带 `skip_mirror_read` 提示调用方免重读。
  - **只读 Git 被动探测**：依托本地 `git status` 自动补全本轮触及的文件与模块文档哈希，无需模型手动枚举也不断线漂移检测。
  - **一等硬约束与废止清单**：通过可选数组字段 `constraints` / `superseded` 明确区分“必须遵守的现行约束”与“已作废旧口径”。

### 第 2 阶：独立使用工程协作 Skill

| 适用场景 | 对应技能与核心作用 |
| :--- | :--- |
| 交接未完成工作 | [`$records`](skills/kernel-maintain-records/SKILL.md) 记录原要求、已验证检查、验收边界与下游待办。 |
| 公共接口升版 | [`$sync`](skills/kernel-sync-module-design/SKILL.md) 追踪设计漂移、受影响上下游模块与共同核验范围。 |
| 沉淀排查经验 | [`$grow`](skills/kernel-grow-skills/SKILL.md) 按适用前提与失效反例写入可复用技能，防止负迁移。 |

### 第 3 阶：DSH 插件与 10 秒本地闭环复现（Python ≥ 3.12）

**在 DeepSeek Harness (DSH) 中安装工作台插件**（[`LGZX2233/dsh-xiaobai-ledger`](https://github.com/LGZX2233/dsh-xiaobai-ledger) · [`dsh.so`](https://www.dsh.so/zh/artifact/dsh-xiaobai-ledger-lgzx2233/)）：

```bash
dsh plugin --profile web add github:LGZX2233/dsh-xiaobai-ledger
```

若暂未从 PyPI 拉取 `project-kernel[mcp]`，可从本仓库 [v0.52.0 Release](https://github.com/LGZX2233/xiaobai2233/releases/tag/v0.52.0) 获取 `.whl` 后执行 `npx github:LGZX2233/dsh-xiaobai-ledger --wheel ./project_kernel-0.52.0-py3-none-any.whl`。

**从源码运行 10 秒核心闭环复现与完整公开测试集**：

```bash
git clone https://github.com/LGZX2233/xiaobai2233.git
cd xiaobai2233

python -m venv .venv
# Linux/macOS: source .venv/bin/activate | Windows: .\.venv\Scripts\Activate.ps1
python -m pip install -e "project-package/kernel[mcp,test,dev]"

# 1) 10 秒看懂核心保证：需求升版触发旧审批失效 (superseded) + 跨会话 SHA-256 文件漂移检测
python -B examples/repro_core_loop.py

# 2) 跑通自包含公开单测与协议测试
python -B -m pytest -c project-package/kernel/pyproject.toml

# 3) 校验公开仓文档零死链与边界 hygiene
python -B scripts/check_public_links.py
```

---

## 五、仓库目录结构（公开仓实有路径）

| 路径 | 说明 |
| :--- | :--- |
| [`project-package/kernel/`](project-package/kernel/README.md) | `project-kernel` 核心 SQLite 账本（33 张表）、状态机、RPC 与 `xiaobai-mcp` CLI 源码 |
| [`project-package/kernel/contracts/`](project-package/kernel/contracts/v1/bundle-manifest.json) | 冻结 v1（`1.0.0`）与增量 v1.1 / v2 / execution_flow 契约与摘要清单 |
| [`project-package/kernel/bridge/`](project-package/kernel/bridge/protocol/client.mjs) | Node 无状态 NDJSON 协议桥（超时记 `unknown` 并按幂等键对账） |
| [`project-package/extensions/`](project-package/extensions/dsh-kernel-frontend/README.md) | DSH 插件适配层与 Hannes 模块工作台前端/服务端实现 |
| [`project-package/showcase/`](project-package/showcase/README.md) | 零依赖静态可交互展示页（自导入 24 模块、红绿 Diff 与审批指纹演示） |
| [`tests/`](tests/README.md) | 自包含公开测试集（`p00`–`p13`、`g2_acceptance`、`bridge/`、`mcp/`） |
| [`examples/repro_core_loop.py`](examples/repro_core_loop.py) | 10 秒可运行的端到端最小闭环示例脚本 |
| [`skills/`](skills/README.md) | 三条可独立使用的工程协作技能：[`$records`](skills/kernel-maintain-records/SKILL.md) / [`$sync`](skills/kernel-sync-module-design/SKILL.md) / [`$grow`](skills/kernel-grow-skills/SKILL.md) |
| [`.github/workflows/ci.yml`](.github/workflows/ci.yml) | Ubuntu + Windows 自动化 CI（Ruff + Pytest + 复现脚本 + Node 协议桥 + 分发包构建探针） |

---

## 六、已验证范围与开源许可

- **已验证范围**：内核代码、冻结契约、MCP stdio 探针、`xiaobai-mcp`、`repro_core_loop.py`、Node 协议桥与工作台组件均在本仓 `tests/` 与 GitHub Actions CI（Ubuntu + Windows）中持续验证；历史 `2026-11-20` 基线基准快照留存于 [`public-benchmark.json`](public-benchmark.json)。
- **诚实边界**：当前发布状态明确标注为 **`release_approved=false`**，内置协作 Skill 处于 **`trial / not_validated`**；真实生产多租户托管部署、多人正式签发及跨任务长周期净收益仍在持续实测中。
- **开源许可**：采用标准 [MIT License](LICENSE)（`Copyright (c) 2026 LGZX2233 / xiaobai contributors`）。
