# v1.1 增量公共 Schema（协议 `1.1.0`）

状态：**增量共部署**（`build_server(..., new_contracts=True)` 默认启用）。本目录仅存放相对冻结 `../v1/` 的新增与变化定义，永不改写 `../v1/` 字节；未变化类型统一通过绝对 `$id`（`https://project-kernel.invalid/design/v1/...`）由本地 registry 解析，永不联网。

## 当前权威口径与摘要锁

| 指标 | 当前权威值 | 说明 |
| --- | --- | --- |
| 协议版本 | `1.1.0` | 当服务端启用 `new_contracts=True` 且客户端 offer 含 `1.1.0`（且未启用/offer `2.0.0`）时协商选中 |
| Envelope 全集 | **69 命令 / 27 查询** | 69 = 44 v1 + 22 机器增量（含 `records.commit_batch`、`task.complete_scoped`、`execution_flow.comparability.save` 等）+ 3 人类增量（`delivery.attest_absent`、`module.adopt`、`attempt.settle_unobserved`）；27 = 14 v1 + 12 常规增量 + 1 条件（`profile.view`） |
| 项目机器默认 `initialize`（`1.1.0`） | **53 命令 / 25 查询** | 全条件开启上限 **58 / 27**（corpus +3/+1、bind +1/0、legacy +1/0、`profile_root` 0/+1）；人类入口默认 **8/0**（开 corpus **9/0**） |
| `1.1.0` 协商闭包摘要（19 JSON） | `37a4e02866da4fee72195f05b516a5ee5c9d14e585d4a91c290ffccf095a21dd` | 输入 = 12 个冻结 v1 JSON + 本目录 6 个 JSON + `../negotiation_v1/initialize-result.schema.json`；冻结 v1 摘要保持 `d5fe5816356b0731e78790e997857ea18668cbec16f68673da1f433da07c97cc` |
| 对应 Headless 技能矩阵 | **matrix `2.6.0` / protocol `1.1.0`** | `../headless/capability-matrix.v2.json`（9 skill、52 去重命令、22 去重查询）；`records.commit_batch` 与同步查询三元组走专用聚合入口 |

## 目录文件（6 个 JSON）

| 文件 | 契约内容与关键约束 |
| --- | --- |
| `command-envelope.schema.json` | `params.protocol_version const "1.1.0"`；`command` 枚举覆盖全部 **69** 个命令名，`selector` 必填。 |
| `query-envelope.schema.json` | `params.protocol_version const "1.1.0"`；`query` 枚举覆盖全部 **27** 个查询名（14 v1 + `context.sync`、`records.changed_since`、`records.get`、`module.describe`、`module.validate`、`execution.records`、`execution_flow.task_workflow`、`evidence.read`、`capabilities.describe`、`skills.relevant`、`profile.view`、`supervisor.events`、`supervisor.report`）。 |
| `command-payloads.schema.json` | `oneOf` 显式分支 + `$ref` 回退至 v1 `command-payloads`。关键分支：① `verification.run` 扩展分支要求 `human_attested_check_ids`（由可信身份校验），普通请求回落 v1 分支；② `task.complete_scoped` 仅允许 `completion_kind=design_only`，置终态 `closed/scoped_complete`；③ `execution_flow.comparability.save` 复用 `execution_flow.contract.write` 与 `contract` + `expected_head_version`；④ `records.commit_batch` 接受 1–100 条白名单子命令；⑤ `delivery.attest_absent` 仅允许 `operation_id` 与非空 `reason`，不得声明 `applied`。 |
| `query-payloads.schema.json` | `oneOf` 显式分支（含 `context.sync` 的 `purpose`/`watermark`/`known_digests`/`object_types`/`inline`/`mandatory_refs`/`max_rows`(1–1000)/`max_body_bytes`(0–1048576)，以及 `supervisor.report`/`supervisor.events` 空 payload 等）+ `$ref` 回退至 v1 `query-payloads`。 |
| `branch-task-form.schema.json` | 执行流不可变分支任务表单结构定义，供 `execution_flow.task_form.freeze` 及派发消费。 |
| `initialize-result.schema.json` | 1.1.0 协商结果形状定义（线上协商由 `../negotiation_v1/initialize-result.schema.json` 统一携带 `authorized_*`/`unavailable_*` 及 `*_details`）。 |

## 兼容与回滚

- **逐请求显式选版**：客户端不得从 `initialize` 结果反推请求版本，必须按动作在每个请求中显式指定 `params.protocol_version`（`1.0.0` 或 `1.1.0`）。
- **零侵入回滚**：在组合根传 `new_contracts=False`（或不注入 `supported_commands_v1_1`/`supported_queries_v1_1`）即可完全退回冻结 v1 行为；`1.0.0` 请求路径、响应与冻结 v1 摘要逐字节不变。

## 三态视图

### 态 A：已落地且可运行的当前事实

- 全部 6 个 JSON Schema 已纳入 `contracts/validation.py`、`contracts/digest.py` 与 wheel 打包资源；1.1.0 机器/人类协商与校验闭环正常运行。

### 态 B：局部实现 / 仅夹具 / 待接线

- 普通 MCP 目录对同名命令 `verification.run` 优先选取 v1 schema，仅暴露普通形状；携带 `human_attested_check_ids` 必须走显式 `1.1.0` 直接受信入口并配置 `delivery_trusted_human_check_principals`。
- `profile.view` 仅在配置 `profile_root` 时注册且无普通 MCP 技能映射。

### 态 C：远期架构与科研演进锚点

- `context.sync`/`records.changed_since`/`records.get` 增量同步、`task.complete_scoped` 轻收尾、`skills.relevant` 与 `execution_flow.*` 契约为上下文压缩、多 Agent 分支编排与技能成长实验提供稳定接口。

> 历史检查点（旧 67/68 口径、旧 matrix 2.4/2.5 与历史摘要 `a514b44f…`/`d89fc68d…`/`d81de10c…`）已归档至[历史变更日志](../../../docs/architecture/history-changelog.md)及各执行包：[20261019-call-amplification-fix](../../../../kernel-management/executions/20261019-call-amplification-fix/README.md)、[20261101-kernel-defect-remediation](../../../../kernel-management/executions/20261101-kernel-defect-remediation/README.md)、[20261102-ci-green-and-digest-canonicalization](../../../../kernel-management/executions/20261102-ci-green-and-digest-canonicalization/README.md)、[20261105-runtime-application-integration](../../../../kernel-management/executions/20261105-runtime-application-integration/README.md)、[20261105-comparability](../../../../kernel-management/executions/20261105-natural-dialogue-full-flow/docs/comparability-decisions.md)、[20261115-aggregation](../../../../kernel-management/executions/20261115-kernel-design-and-workbench-audit/docs/aggregation-continuation.md#续作中发现的协议拦截)。

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| `verification.run` v1.1 扩展分支（MCP 侧） | 态 B（MCP 暴露窄形状） | MCP 优先按 v1 派生参数，不曝光 `human_attested_check_ids` | `interfaces/headless/mcp.py:513–538`、`command-payloads.schema.json:576–625` | 明确人工见证检查是否保持仅限直接 v1.1 入口或扩展 MCP 协议路由（`K-CONTRACTS` / `K-RPC`） |
| `1.1.0` 升级为正式冻结 bundle | 态 A 共部署 / 未冻结 | 变更仍需同步刷新 `contracts/digest.py` 对应测试 pin；正式冻结须走变更评审 | 2026-11-19 19-JSON 摘要工作树与 HEAD 一致 | 完成宿主端到端验收后发起正式冻结变更（`K-CONTRACTS`） |
