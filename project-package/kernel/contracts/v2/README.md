# v2 加法只读契约（协议 `2.0.0`，显式 opt-in、默认关闭）

状态：**显式 opt-in 本地接线、默认关闭**。本目录只新增 `2.0.0` 查询增量与 `structure_recipe` 载荷 schema，不改写冻结 `../v1/` 或并列 `../v1_1/` 的任何字节；未变化定义一律通过绝对 `$id` 引用 `../v1/` 并由本地 registry 无网解析。

> **命名澄清**：本目录的 `v2` 指 **wire 协议版本 `2.0.0`**（仅查询面），与 `../headless/capability-matrix.v2.json` 无关——后者是 Headless 技能矩阵（当前为 **matrix `2.6.0` / protocol `1.1.0`**），并非协议 `2.0.0` 的协商面。本目录与 `../v1_1/` 是互相独立的版本化增量目录，均不进入冻结 v1 摘要。

## 当前权威口径与双摘要区分

| 指标 | 当前权威值 | 说明 |
| --- | --- | --- |
| 协议版本与启用开关 | `2.0.0`（`enable_context_render_v2=True` 启用，默认 `False`） | 仅支持查询，不支持任何写命令；`kernel.command` 传 `2.0.0` 返回 `UNSUPPORTED_COMMAND` |
| Envelope 全集 | **0 命令 / 15 查询** | 14 个冻结 v1 查询 + `context.render`；显式启用时项目机器 `initialize` 公告 **0/14**（开 corpus **0/15**），使用共享 `../negotiation_v1/initialize-result.schema.json` |
| **线上协商闭包摘要**（19 JSON） | `bbe2a696e5728dbd615f81889edcf924ae4625eb320a865fbb938dbe5cb9320a` | `compute_protocol_bundle_digest("2.0.0")` 计算：12 个冻结 v1 JSON + 本目录 6 个非 manifest JSON + `../negotiation_v1/initialize-result.schema.json`（`kernel.initialize` 实际返回此摘要） |
| **独立 P3 资产清单摘要**（`bundle-manifest.json`） | `d6ba1ce9d704239db1e9ade1f6495adb33f0a81b8a09c4663630f5e8158d1423` | 仅对本目录 `bundle-manifest.json`（6 项文件哈希）做 JCS SHA-256；用于 P3 独立资产校验，不等同于线上协商闭包摘要 |
| 冻结 v1 摘要（不受影响） | `d5fe5816356b0731e78790e997857ea18668cbec16f68673da1f433da07c97cc` | `compute_bundle_digest()` 仅扫描 `../v1/` |

## 目录文件（7 个 JSON + README）

| 文件 | 契约内容与校验规则 |
| --- | --- |
| `query-envelope.schema.json` | `params.protocol_version const "2.0.0"`；`query` 枚举为 14 个 v1 查询 + `context.render`；`selector`/`as_of_seq`/`page_token` 与 v1 同形。 |
| `query-payloads.schema.json` | `oneOf[context.render, $ref v1/query-payloads]`。`context.render` 严格拒绝额外字段：`task_ref`（必填）、`attempt_ref`、`purpose`（必填）、`token_budget`（int ≥1）、`model_context_limit`（int ≥1）、`output_reserve`（int ≥0）、`include`（非空去重 9 节枚举）、`mandatory_refs`、`since{commit_seq, render_digest?}`、`query`、`allowed_shared_scopes`。 |
| `context-render-result.schema.json` | `context.render` 响应 `data` schema（`schema_version const "2.0.0"`），运行时显式校验结果 `data`：含 `render_id`/`renderer_version`/`render_meta`、integer `token_budget`/`card_tokens`、`token_estimation`、`card`、`render_digest`/`basis_digest`、9 节 `sections[]` 元数据与 `section_digest`、`envelope`（`stable_prefix`/`tail` 及其摘要）与 `freshness`（5 字段）。 |
| `structure-recipe.schema.json` | 新对象类型 `structure_recipe` 的不可变 payload schema（非 query）：`recipe_id`/`kind`/`severity`/`required`/`params`/`reason`；6 种 `kind`（`path_allowlist`、`tests_frozen`、`import_direction`、`no_new_files`、`forbidden_patterns`、`api_surface`）通过 `oneOf` + `if/then` 强绑定参数。 |
| `examples.json` | 合法与非法样例集（含拒绝额外字段如 P1 原型 `manifest` 的负向用例）。 |
| `golden-digests.json` | 11 条 RFC 8785 规范化向量（v2 信封、请求/结果 full & minimal、6 种 recipe body），独立于 v1 golden。 |
| `bundle-manifest.json` | 本目录 6 个资产文件的 SHA-256 清单（`schema_version "2.0.0"`），不进入 19-JSON 线上协商闭包。 |
| `README.md` | 本文件（不参与任何摘要计算）。 |

## 协商、兼容与修订规则

- **协商与分派**：当服务端设 `enable_context_render_v2=True` 且客户端在 `kernel.initialize` offer `"2.0.0"` 时，协商结果选 `"2.0.0"` 并携带闭包摘要 `bbe2a696…`。调用方仍须按动作逐请求传版本——查询 `context.render` 传 `"2.0.0"`，所有写命令继续使用 `"1.1.0"` 或 `"1.0.0"`。校验层对不存在的 v2 command / initialize-result schema 返回受控 `ValidationError`。
- **关键投影设计约定**：`token_budget`/`card_tokens` 统一为 integer；`sections[]` 仅含元数据与 `section_digest`（正文在 `card` 中）；`stable` 标记由 renderer policy 决定；`since` 过滤语义为 `commit_seq > since.commit_seq`。
- **修订与回滚**：修改 `bundle-manifest.json` 所列任意文件时须同步刷新 manifest、更新测试中 pin 的双摘要常量并重跑校验；回滚只需关闭 `enable_context_render_v2`（或移除本目录并同步 `contracts/validation.py`），不影响 v1/v1.1 摘要。

## 三态视图

### 态 A：已落地且可运行的当前事实

- `contracts/validation.py` 已接入 `v2/` 本地 schema 注册与请求/结果双校验；`build_server(..., enable_context_render_v2=True)` 与 JSON host config `"enable_context_render_v2": true` 均可显式开启 `context.render` 查询与 `2.0.0` 协商。

### 态 B：局部实现 / 仅夹具 / 待接线

- **`structure_recipe` 缺少命令与对象生命周期**：仅有 payload schema 与 golden 向量，无 `structure.save`/`structure.confirm`/`structure.preview` 命令查询，也无 `workspace_baseline`/`scope_waiver` 正式对象类型。
- **普通 MCP 未映射 `context.render`**：当前无对应 MCP 技能工具，须经显式 v2 直接入口（如 `HeadlessClient.context_render()` 或 Node `ProtocolClient` 指定 `protocolVersion: "2.0.0"`）调用。

### 态 C：远期架构与科研演进锚点

- **方向 ③ 上下文管理与压缩机制探索**（[科研演进路线](../../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/docs/research-roadmap-20261119.md)）：`context.render` 固定 1,200 估算 token 上限、9 节受保护结构、`stable_prefix` 缓存锚点与 `freshness` 追踪，为真实模型提供商上下文压缩、前缀缓存与质量/成本同条件对照实验提供核心契约。

> P3/P4a 原始阶段记录与延迟证据见 [20261019-context-render-hard-gates](../../../../kernel-management/executions/20261019-context-render-hard-gates/README.md)、[K-CONTRACTS](../../../docs/modules/nodes/contracts.md) 及[历史变更日志](../../../docs/architecture/history-changelog.md)。

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| `structure-recipe.schema.json` 对象生命周期 | 态 B（仅 payload schema 与向量） | 缺 `structure.save`/`confirm`/`preview` 与 `workspace_baseline`/`scope_waiver` 正式对象类型 | P3 契约测试与 11 条 golden 向量 | 决定是否纳入正式命令面并提变更提案（`K-CONTRACTS` / `K-DESIGN`） |
| `context.render` 外部宿主消费与模型实验 | 态 B / 态 C（默认关闭、缺 MCP 映射） | 未进入普通 MCP 技能目录；真实宿主自动注入与同条件模型成本/质量实验未完成 | P4a 本地 opt-in 运行回归与 2026-11-19 协议探针 | 在目标宿主接通显式 v2 渲染并执行同条件对照实验（`K-QUERIES` / `K-CONTRACTS`） |
| `2.0.0` 正式冻结决策 | 未冻结（opt-in 增量） | 仅 `v1/` 为冻结签字契约；`v2/` 是否冻结须在宿主实测后走正式变更评审 | 2026-11-19 双摘要原字节核对一致 | 完成宿主注入与压缩实测后裁决冻结边界（`K-CONTRACTS`） |
