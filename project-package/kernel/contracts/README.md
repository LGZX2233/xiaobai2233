# Runtime contracts（版本化协议契约）

本目录保存内核源树全部 **31 个** JSON 协议契约文件与生成类型（`generated/ts/types.ts`）。wheel 构建将 `contracts/**/*.json` 原字节打入 `project_kernel/_resources/contracts/`，运行时（`contracts/resources.py`）优先读取包内资源，开发态读取本源树。完整节点归属与演进见 [K-CONTRACTS](../../docs/modules/nodes/contracts.md)。

## 目录、协议版本与权威摘要锁

| 目录 | JSON 文件数 | 协议版本 | 当前状态与权威摘要 |
| --- | ---: | --- | --- |
| [`v1/`](v1/README.md) | 13（12 入摘要） | `1.0.0` | **冻结**（44 命令 / 14 查询）；bundle digest `d5fe5816356b0731e78790e997857ea18668cbec16f68673da1f433da07c97cc`；严禁改写原字节 |
| [`v1_1/`](v1_1/README.md) | 6 | `1.1.0` | **增量共部署**（信封 69 命令 / 27 查询，含 `branch-task-form.schema.json`）；协商闭包 digest（19 JSON）`37a4e02866da4fee72195f05b516a5ee5c9d14e585d4a91c290ffccf095a21dd` |
| [`v2/`](v2/README.md) | 7（6 入闭包） | `2.0.0` | **显式 opt-in、仅查询**（`enable_context_render_v2=True` 启用，默认关闭；0 命令 / 15 查询）；线上协商闭包 digest（19 JSON）`bbe2a696e5728dbd615f81889edcf924ae4625eb320a865fbb938dbe5cb9320a`（区别于 `v2/bundle-manifest.json` 独立 P3 资产摘要 `d6ba1ce9d704239db1e9ade1f6495adb33f0a81b8a09c4663630f5e8158d1423`） |
| `negotiation_v1/` | 1 | — | 共享版本协商结果 schema（`initialize-result.schema.json`），供 v1.1 与 v2 `kernel.initialize` 共用，含 `authorized_*`/`unavailable_*` 及 `*_details` |
| `execution_flow_v1/` | 2 | — | [K-ORCHESTRATION](../../docs/modules/nodes/orchestration.md) 使用的独立强校验 schema（`execution-flow.schema.json`、`execution-flow-dispatch.schema.json`） |
| `headless/` | 2 | — | `capability-matrix.v2.json` 为 **matrix `2.6.0` / protocol `1.1.0`**（**9** skill、**52** 去重命令、**22** 去重查询）；`capability-matrix.v1.json` 已标记 `deprecated`，客户端仅加载 v2 |

## 能力 ↔ 命令映射（单一真源）

会话能力授予的唯一口径为 `bootstrap.granted_capabilities(protocol_version)`：`1.0.0` 返回冻结 v1 枚举 **12 项**，`1.1.0`/`2.0.0` 返回 **16 项**（追加 4 项 additive 能力）。命令到能力的权威映射为 `bootstrap.COMMAND_CAPABILITIES`（共 **68 项**键：44 条来自 `v1/command-catalog.json` + 24 条 v1.1 增量赋值）。

| v1.1 增量能力（仅 1.1.0/2.0.0 会话可授予） | 映射命令 |
| --- | --- |
| `knowledge.write` | `knowledge.record`、`knowledge.revise` |
| `module.register` | `module.register`、`module.revise` |
| `module.propose` | `module.propose` |
| `execution_flow.contract.write` | `execution_flow.baseline.save`、`execution_flow.module.save`、`execution_flow.acceptance.save`、`execution_flow.comparability.save` |

其余复用既有冻结能力的 v1.1 增量命令映射：

| 复用的冻结能力 | 映射的 v1.1 增量命令 |
| --- | --- |
| `attempt.execute` | `attempt.reconcile`、`attempt.register_candidate`、`attempt.settle_unobserved`（人类面）、`execution_flow.compare`、`execution_flow.host.consume` |
| `design.write` | `resources.save`、`execution_flow.task_form.freeze` |
| `dispatch.confirm` | `task.complete_scoped`、`execution_flow.dispatch.create`、`execution_flow.dispatch.send`、`execution_flow.dispatch.reconcile` |
| `verification.review` | `execution_flow.capture_root`、`execution_flow.check` |
| `delivery.apply` / `approval.decide` | `delivery.attest_absent`（人类面）/ `module.adopt`（人类面） |

- **专用聚合与分流例外**：`records.commit_batch` 无外层单项能力（逐项按子命令鉴权），与同步查询三元组（`context.sync`/`records.changed_since`/`records.get`）走专用聚合方法而不列入技能矩阵；`decision.record` 运行时按 `action` 分支要求 `project.admin`/`knowledge.share`/`dataset.export`；人类专属命令（9 项）与独立身份命令（2 项）永不进入机器技能矩阵。

## 三态视图

### 态 A：已落地且可运行的当前事实

- 全部 31 个 JSON 契约已纳入本地无网 registry 校验、三种协商摘要复算与 wheel `_resources/contracts/` 原字节打包。

### 态 B：局部实现 / 仅夹具 / 待接线

- `v2/structure-recipe.schema.json` 尚无正式命令与对象生命周期；普通 MCP 对 `verification.run` 优先采用 v1 窄形状，不暴露 v1.1 `human_attested_check_ids`。

### 态 C：远期架构与科研演进锚点

- 版本化增量扩展机制、`context.render` 受保护段落 schema 与精确摘要闭环为多宿主协议演进和可复算科研数据契约提供基础设施。

> 历次契约与矩阵演进记录归档见[历史变更日志](../../docs/architecture/history-changelog.md)。

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| `v1_1/` 与 `v2/` 冻结决策 | 态 A 共部署 / 尚未冻结 | 仅 `v1/` 为正式签字冻结契约；`v1_1/` 与 `v2/` 升级为冻结 bundle 需走正式变更评审 | 2026-11-19 三摘要原字节复算一致 | 完成目标宿主端到端验证后发起冻结变更评审（`K-CONTRACTS`） |
| `v2/structure-recipe.schema.json` 生命周期 | 态 B（仅 schema 与 golden） | 无 `structure.save`/`confirm`/`preview` 命令查询与持久化对象类型 | P3 契约测试与 11 条 RFC 8785 向量 | 决定是否立项实现正式对象生命周期（`K-CONTRACTS` / `K-DESIGN`） |
