# Runtime bridge（Node 协议客户端）

`protocol/client.mjs`（`ProtocolClient`）负责无状态 Node JSON-RPC 分帧、乱序请求匹配、超时与原键回执读取；`protocol/canonicalize.mjs` 负责严格 JSON 边界校验与 RFC 8785 JCS SHA-256 `inputHash`（与 Python 服务端逐字节一致）。完整节点规格与关系归属 [K-BRIDGE](../../docs/modules/nodes/bridge.md)，测试与共享严格 JSON 向量位于[桥接测试目录](../../../kernel-management/executions/legacy-migration/designs/existing-implementation/flows/original-validation/tests/bridge/)。

## 直接接入与恢复约定

- **私有宿主管道**：宿主启动 `python -B -m project_kernel.interfaces.headless.host --config HOST.json`（见[本机进程宿主接入](../../docs/integration/local-headless-host.md)），向 `ProtocolClient` 注入 `write` 回调并绑定宿主签发的可信 `machineContextId`。所有 pending/orphan 状态仅驻留内存，不持独立数据库。
- **默认参数与逐请求选版**：默认入站帧上限 **1 MiB**、默认超时 **30 秒**。`initialize()` 默认仅 offer `1.0.0`，可显式 offer `1.1.0`/`2.0.0` 并核对选中版本与 64 位小写 hex 摘要形状；**后续 typed `query`/`command` helper 仍默认 `1.0.0`**，调用方必须按具体动作显式传协议版本（v1.1 写/读传 `1.1.0`，仅 v2 查询传 `2.0.0`），并显式传入服务端要求的 `selector`。
- **错误与原键回执恢复**：服务端错误沿用 `error.data.code`（无应用码时映射 `RPC_<number>`）；超时统一抛出本地 `COMMIT_OUTCOME_UNKNOWN` 且不发取消信号，写操作超时后禁止自动重放，须按原 `idempotency_key` 查 `command.receipt`（项目域回执形状为 `data={input_hash, receipt}`，见 [K-RPC](../../docs/modules/nodes/rpc.md)）。

## 三态与边界摘要

### 态 A：已落地且可运行的当前事实

- 任意字节块 LF 分帧、乱序 ID 匹配、严格 JSON/负零校验、`inputHash` 跨语言一致性与 `hannes-workbench` vendored 原字节复用已落地运行。

### 态 B：局部实现 / 仅夹具 / 待接线

- `recoverReceipt({receiptDomain})` 固定按 v1 查询并解包 `data.receipt`，对直接返回 `data=receipt` 的独立身份入口会**误读为 `null`**。
- typed helper 允许省略 `selector`（与服务端必填要求存在差异）；客户端缺少出站帧上限、in-flight 限制与完整响应校验；坏入站帧终止客户端并拒绝全部 pending，迟到响应留存内存。

### 态 C：远期架构与科研演进锚点

- 注入式 `write` 回调与无状态 wire 客户端为多 Node/Electron/IDE 宿主复用、断线重连与证据化对账提供基础协议层。

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| `ProtocolClient.recoverReceipt`（身份域） | 态 B（已知解包缺陷） | 固定读取 `data.receipt`，误将身份域直接回执读为 `null` | `protocol/client.mjs:365–375` | 区分 `project`/`identity` 解包并补双域测试（`K-BRIDGE` / `K-RPC`） |
| 出站校验、必填 `selector` 与真实宿主活性 | 态 B / `release_approved=false` | 缺出站帧/in-flight/完整响应校验；超时不取消对端；真实生产 Node 宿主长期活性未验收 | 共享向量 24 passed 与 Workbench 本地回归 | 由 Bridge/RPC owner 联审校验收紧并在目标宿主实测（`K-BRIDGE` / `K-RPC`） |
