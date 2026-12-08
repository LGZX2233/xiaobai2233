# Project Kernel 工作台：模块架构与使用逻辑设计

* 日期：2026-10-28（Asia/Shanghai）原稿；2026-11-19 补充现行实现三态对照。
* 范围：`project-package/extensions/hannes-workbench/client/` 的结构与使用逻辑；不含视觉层。
* 性质：面向使用逻辑的**设计稿（态 C 规格）**，保留 2026-10-28 设计输入；与 [ui-redesign-proposal.md](ui-redesign-proposal.md)（v5.1）并列，§9 列出两者差异。当前运行接线权威见[插件接入说明](README.md)与 [DSH 适配说明](../dsh-kernel-frontend/README.md)。
* 依据：[hannes-workbench.md](../../docs/architecture/hannes-workbench.md) §3.1–3.3、§8、§9；[execution-flow-walkthrough-20261026.md](../../docs/architecture/execution-flow-walkthrough-20261026.md) §0；本目录 `README.md`；`client/index.js`、`client/policy.js`、`client/workspace-workflow.js`、`server/workflow.mjs`。

## 当前实现索引与三态对照（2026-11-19）

### 态 A：已落地且可运行的当前事实

- **派生主动作与收件箱**：`client/next-action.js` 已实现 `deriveNextAction` 与 `actionChannel` 纯函数规则；`kernel.workbench.inbox` 已注册为默认只读服务之一，可按部署接入生命周期 journal、内核任务变更、模块交换通知与 DSH 项目影响源（区别于纯客户端派生的收件箱视图）。
- **L0/L1 与模块读取已存在多条真源**：包根 `index.mjs` 默认注册 **7 个 `kind: 'query'` 服务**（含文件投影 `records` / `createFileRecordsReader`）+ 可选第 8 个 **`workflow`（`kind: 'command'`）**；`query` 开放 **19 项**（含 v1 `knowledge.search` 与 v1.1 `module.describe`）；`client/catalog.json` 同步至 **`1.69.1` / 24 节点**（`freshness = unknown`）。在 DSH 宿主中另已接通 8 类 `project-directory/1`、5 字段 `project-record`、已发布语义文档、Slice 1B/1C 写路径，以及 `native-tools.mjs` 挂载的 Python MCP 工具与 `outline`。

### 态 B：局部实现 / 仅夹具 / 待接线

- **双宿主接线不对称**：DSH 已通过 `native-tools.mjs` 为受管项目挂载内核 MCP 工具，但 Hannes 原生侧车与默认插件仍未在对话内挂载模型写工具；Hannes 原生面板也未注入 DSH 的连续性写路由。
- **局部客户端契约错位**：`skills.relevant` 精确任务分支多传 `digest` 被 4 字段 RPC 拒收；事件页 `next_page_token` 与 `events.read` 游标不匹配；`options.readEvidence` 未注入；DSH live Module IDE 仍有 `check=null` 400、执行夹具形状、跨水位与串选待收敛。

### 态 C：远期架构与科研演进锚点

- 本文下述设计规格持续作为远期目标保留：跨宿主（Codex / Copilot）统一适配层（§7.6、§15.4）、多人 `{principal, role}` 负责人/审阅人字段与逐用户 ACL（§7.5）、完整 `model_exchange` 问答与定向交接（E10）、收尾偏差清单（R0，§14.5）及完整 L0/L1 记录可编辑闭环（§14.7），对应远期科研方向 ③ ④ ⑤ ⑥ ⑦。

***

## 0. 摘要

* 设计从「谁在什么时候打开侧栏、要回答什么问题」出发，不从内核节点出发。24 节点 / 22 视图的保留作为迁移检查项（§8），不作为结构约束。
* 三层状态模型（阶段、blocker、四维状态）完整保留在领域层；界面主信息只有一条：**下一步 + 等待方 + 原因**，由纯函数 `deriveNextAction` 派生（§5）。
* 默认入口按会话绑定分流：已绑定任务的会话直接进入该任务；未绑定时进入「需要你处理」收件箱。
* 每个写动作在界面上有且只有一种通道状态：工作台可执行 / 原生对话 / 独立可信入口（只跳转）/ 未接入（§4.3）。人审决定不在侧栏提交。
* 实施先做领域层并用 node 测试覆盖全部派生规则，再做页面（§10）。
* 前端覆盖内核五层（认知 / 架构 / 流程 / 能力 / 可见），不只覆盖流程层；依据漂移与输出隔离与审批同级进入收件箱（§11）。
* 原生对话负责对话与思维链，模型经内核 MCP 工具写事实，工作台负责看和决定；2026-10-28 设计时对话宿主均未挂载内核工具，现行 DSH 已通过 `native-tools.mjs` 挂载项目 MCP 工具与 `outline`，Hannes 原生侧车仍保持不注册模型工具（§15）。
* 视觉跟随宿主主题，信息层级决定视觉权重，删除背景氛围动画（§12）。跨 agent 框架适配层后加（§7.6）。

***

## 1. 用户与使用场景

主要用户是项目 owner：设定目标、确认设计、审阅候选、做人工决定。执行发生在原生对话（owner 主对话 + 派发产生的执行对话）。工作台是项目事实与决策入口，不替代对话。

| 场景 | 频率 | 用户要回答的问题 | 落点 |
| --- | --- | --- | --- |
| S1 正在某个对话里工作 | 最高 | 这个对话绑定的是哪个任务？约束是什么？下一步是什么？ | 任务页（绑定直达） |
| S2 离开对话，回来看进展 | 高 | 有什么在等我？有什么出了问题？ | 收件箱 |
| S3 某件事失败或状态未知 | 中 | 为什么？证据在哪？现在能做什么、不能做什么？ | 任务页对应段 + 证据 |
| S4 总体把控 | 低 | 需求覆盖到哪里？哪些任务卡住？ | 任务列表、项目页 |
| S5 维护 | 很低 | 恢复版本、管理技能与知识、核对能力环境 | 设置 / 维护 |

**设计推论**

1. 高频场景只需要一个任务的状态和下一步，不需要全局管道图。
2. 「等待我」与「等待系统 / 执行对话」必须明确区分，否则用户无法判断是否该行动。
3. 异常（失败、unknown、批准失效）比正常推进更需要界面帮助，必须能从收件箱直达。

***

## 2. 设计原则

| 编号 | 原则 | 含义 |
| --- | --- | --- |
| PR1 | 按用户任务组织 | 页面对应场景 S1–S5，内核节点只决定数据从哪来 |
| PR2 | 状态派生、单一主信息 | 多维状态在领域层计算，界面主位只显示派生出的下一步 |
| PR3 | 动作通道诚实 | 每个动作显示真实通道；未接线不显示可点按钮，不出成功 toast |
| PR4 | 精确引用 | 所有动作和跳转携带 `(project_id, object_type, object_id, revision_id)` 与 `as_of_seq`，不用「当前」「最近」 |
| PR5 | 未知保持未知 | 缺数据显示「未提供 / 未接入」，不回退样例，不把 unknown 推断成否或成功 |
| PR6 | 人话优先、原始值折叠 | 沿用 proposal R1–R6 |

***

## 3. 模块架构

```
数据层    adapters：7 个默认 query（query / catalog / workspace / library / records / lifecycle / inbox）+ 可选 workflow command（kernel.workbench.*）
          → 统一 store：按精确 ref + as_of_seq 存放，记录 completeness / freshness / gaps
领域层    Task 聚合：phase、blockers、attempt[] / verification / selection / approval / delivery 四维、
          ownerConversation、dispatchConversations[]、evidence 索引
          deriveNextAction(task, ctx) → NextAction        （§5，纯函数）
          deriveInbox(project, ctx)   → InboxItem[]       （§6，纯函数）
动作层    actionChannel(action, ctx) → 通道状态（§4.3）
          门控来源：workflowActionGate、能力表、部署是否注入 workflow、policy 的等待条件
上下文层  binding：当前会话 → 项目 / 任务；只取自可信 hook 的 session.key 映射，不取自浏览器输入
呈现层    页面只读领域层与动作层的派生结果，不直接读原始投影
```

### 3.1 与现有文件的对应

| 层 | 现有文件 | 处理 |
| --- | --- | --- |
| 数据层 | `workspace-data.js`（`selectWorkspace` / `taskFor` / `conversationFor` / `restoreDiff`）、`refresh.js` | 保留，补任务层统计 |
| 领域层 | 无独立模块；派生逻辑散在 `workspace-evidence.js`、`workspace-workflow.js`、`cognitive-views.js` 的渲染函数中 | **新增** `client/next-action.js`（纯函数，无 DOM） |
| 动作层 | `workspace-workflow.js : workflowActionGate`、`workspace-actions.js : workspaceAction`、`policy.js : HUMAN_COMMANDS`、`capabilities.js : resolveCapability` | 新增 `actionChannel` 汇总四个来源，渲染只问它 |
| 上下文层 | `policy.js : createConversationHooks`、`server/bindings.mjs` | 保留；前端只消费绑定结果 |
| 呈现层 | `workbench.js`、`workspace-ui.js` 等 | 按 §7 重组 |

### 3.2 领域层输出类型

```js
// NextAction
{
  kind: 'clarify_requirement' | 'freeze_form' | ... ,   // §5 表中的动作代号
  label: '确认需求缺口',                                 // 人话
  waitingOn: 'me' | 'system' | 'execution' | 'provider' | 'external' | 'none',
  channel: 'workbench' | 'conversation' | 'trusted_entry' | 'kernel_command' | 'unavailable' | 'observe',
  inboxGroup: 'decide' | 'unknown' | 'clarify' | 'invalidated' | null,
  reason: '必需项 REQ-02 无验收项',                      // 一句话原因
  refs: [/* 精确对象引用 */],
  rule: 'D2',                                            // 命中的规则编号，便于测试与排错
}
```

***

## 4. 状态输入与动作通道

### 4.1 输入

领域层只使用内核已有的事实，不新造状态：

| 输入 | 取值 | 来源 |
| --- | --- | --- |
| phase | draft/designing、dispatch_ready、executing、verifying、delivery_ready、approval_pending、delivering、closed | 任务投影 |
| blockers | 与 phase 分开的阻塞项列表 | 任务投影 |
| attempt 执行 | planned、starting、running、completed、failed、cancelled、interrupted、unknown；另有 cancel_pending | 尝试投影 |
| verification 验收 | passed、failed、incomplete、not_run | 独立验收报告 |
| selection 选择 | none、current、superseded、ambiguous（legacy 多选未收敛） | `attempt.select` 结果 |
| approval 审批 | pending、approved、rejected、superseded、expired、revoked | 人审记录 |
| delivery 效果 | prepared、claimed、applying、applied、failed、unknown | 交付观察 |
| 派发 | form 修订 / freeze 结果 / dispatch batch / send intent / host ACK | workflow 投影（v1.1 additive） |
| 投影元数据 | as_of_seq、completeness、freshness、gaps、required_missing | 共享查询元数据 |
| 上下文 | 会话绑定、workflow 是否注入、当前操作是否在途 | 部署 / hook |

### 4.2 等待方

| 值 | 含义 | 是否进收件箱 |
| --- | --- | --- |
| me | 需要 owner 做决定或补信息 | 是 |
| execution | 执行对话正在推进 | 否 |
| system | 内核或工作台正在处理（验收运行、回执读取） | 否 |
| provider | 外部 provider 正在应用 | 否 |
| external | 等待宿主或外部方（如 host ACK） | 超时后转为 me |
| none | 无后续动作 | 否 |

### 4.3 动作通道

| 通道 | 界面表现 | 适用动作（依现有代码） |
| --- | --- | --- |
| workbench | 可点按钮；提交后重读精确 revision / 水位 | `kernel.workbench.workflow` 的 freeze / create / send / reconcile（`server/workflow.mjs : ACTIONS`）。仅在可信部署注入 workflow 时出现，默认只读部署下降级为 unavailable |
| conversation | 「进入主对话 / 执行对话」，附本段上下文摘要 | 需求澄清、方案讨论、`requirement.save` / `design.save` 等在对话中完成的设计工作 |
| trusted_entry | 只读审阅材料 + 「前往可信审阅入口」；不在侧栏提交 | `policy.js : HUMAN_COMMANDS`：approval.decide、approval.revoke、decision.record、verification.record_review、attempt.settle_unobserved、delivery.attest_absent 等 |
| kernel_command | 用户决定（§13 第 4 项）：在工作台可操作。按钮经扩展后的 workflow 服务提交，与 workbench 通道同样重读 revision / 水位并带幂等键；扩展落地前显示命令名与前置条件并标 unavailable | 冻结 v1 链上的 attempt.start、verification.run、attempt.select、delivery.request、delivery.apply、task.close / task.terminate |
| observe | 「观察 / 重读」，只读，不产生副作用 | 读取原幂等键回执、效果观察 |
| unavailable | 灰显 + 一句接入条件，不出成功 toast | 任何依赖未配置的 reader / executor / session / provider |

规则：

* 一个动作只取一个通道；`actionChannel` 按 trusted_entry > unavailable > workbench > conversation > kernel_command 判定，即人审命令永远不会降级成侧栏按钮。
* 预览模式下 workbench 动作显示为「演练 · 不写入」，与现有 `workspace-actions.js` 的预览文案一致。
* `policy.js` 在 waiting 为 human / unknown / external / user 时只放行 attempt.cancel 与 delivery.reconcile；`actionChannel` 必须同样收紧，界面不得显示被策略拒绝的动作为可用。

***

## 5. 下一步派生表（deriveNextAction）

### 5.1 求值顺序

`deriveNextAction` 按下列顺序求值，命中即返回，不再往下看：

1. **G 全局前置**（§5.2）：绑定、投影可信度、在途操作、blocker。
2. **按 phase 的规则**（§5.3–5.10），每个 phase 内自上而下第一个匹配行生效。
3. 都不命中时返回 `X1`（§5.11），并记录诊断，便于发现表格遗漏。

同一任务存在多个可做的事时，表格行序即优先级：先处理 unknown 与失效（风险最高），再处理失败，再处理正常推进。被压下的次要动作在任务页对应段内仍可见，只是不占主位。

列说明：**规则**为测试用编号；**等待方**见 §4.2；**通道**见 §4.3；**收件箱**为 §6 的分组，空表示不进收件箱。

### 5.2 G：全局前置

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| G1 | 项目 reader 未配置（workspace 返回 unavailable） | 「项目数据未接入」，显示接入条件 | none | unavailable | | 不回退 `SAMPLE`；预览模式需明确标注示例 |
| G2 | 投影 completeness 不完整且 `required_missing` 覆盖本任务 | 「数据不完整：缺 X」，提供重读 | system | observe | | 不基于残缺数据推断下一步 |
| G3 | freshness 为 stale | 「数据已过期（水位 rN）」，提供重读 | system | observe | | 重读前所有写动作禁用 |
| G4 | 本任务有在途写操作（`entry.busy` 或 `operationBlocks`） | 「正在提交：动作名」 | system | observe | | 超时后转 D9 / P3 的原键回执读取，不重发 |
| G5 | blockers 非空 | 显示首个 blocker 及其解除条件 | 由 blocker 类型决定（默认 me） | 由 blocker 决定 | clarify | blocker 与 phase 分开显示，phase 不因 blocker 改名 |
| G6 | 已冻结派发包之后，需求 / 方案 / 约束出现新 revision（phase 为 dispatch_ready 至 delivery_ready） | 「依据已更新：执行基于 rA，当前 rB」，查看影响分析：回到设计，还是只调整拆分 / 派发 | me | conversation | invalidated | 依据 kernel-design-and-growth.md §2 需求接收：先留档影响分析再推进；活动尝试按取消 / 结算规则处理，不由界面宣告停止 |

> 会话未绑定不是任务级前置条件，它只影响入口落点（§7.1），不影响单个任务的下一步。

### 5.3 D：draft / designing

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| D1 | 无需求版本 | 「写下目标和必需项」→ 进入主对话 | me | conversation | clarify | 新任务的起点；侧栏不提供自由文本表单 |
| D2 | 需求有必需项缺口（目标 / 必需项 / 约束未定） | 「澄清需求：缺 X」→ 进入主对话 | me | conversation | clarify | 缺口逐条列出，引用需求精确 revision |
| D3 | 需求未确认（仅 draft 指针） | 「确认需求版本 rN」 | me | conversation | decide | 对应 requirement.confirm；确认后草稿与历史都保留 |
| D4 | 必需项缺少对应验收项 / recipe | 「为必需项 X 补验收项」 | me | conversation | clarify | form freeze 的 required coverage 检查会拒绝，提前提示 |
| D5 | 无方案或方案未确认 | 「讨论并确认方案」→ 进入主对话 | me | conversation | decide | 对应 design.save / confirm；多方案时显示同任务方案对照 |
| D6 | branch form 有 blocking unknown 或来源漂移 | 「表单依据已变化：X」，重读后生成新修订 | me | workbench（重读）/ conversation（修改） | clarify | 不静默覆盖；旧修订保留 |
| D7 | form 完整、无 blocker，未冻结 | 「审阅并冻结派发包」 | me | workbench（freeze） | decide | 审阅内容：规则版本、环境事实、范围、输入版本；文案注明「冻结不启动执行」 |
| D8 | freeze 返回 CAS 冲突 / stale | 「别处已更新：读取版本 rA，实际头 rB」，重读 | me | observe | clarify | 冲突展示双方版本，不自动合并 |
| D9 | freeze 请求超时 | 「读取原请求回执」 | system | observe | | 只读原幂等键回执，不重发 |

### 5.4 P：dispatch_ready

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| P1 | 已冻结，未建 dispatch batch | 「按冻结表单建立派发批次」 | me | workbench（create） | decide | 显示固定来源、实际 root、预算、provider 能力 |
| P2 | batch 已建，未发送 | 「发送派发」 | me | workbench（send） | decide | 文案注明「发送不等于尝试已开始」 |
| P3 | send 请求超时或回执丢失 | 「读取原发送回执」 | system | observe | | 只读原键回执；绝不自动再发 |
| P4 | 已发送，等待 host ACK | 「等待执行宿主接收」 | external | observe | | send intent、handoff、ACK 是不同事实，分别显示 |
| P5 | ACK 超出等待窗口仍未到 | 「宿主未确认接收：对账」 | me | workbench（reconcile） | unknown | 对账使用独立稳定 observation key |
| P6 | workflow 服务未注入（默认部署） | 「派发写入未接入」，显示 kernel 命令 dispatch.draft / dispatch.confirm 与前置条件 | me | kernel_command + unavailable | | 不显示可点按钮 |

### 5.5 E：executing

同一任务可有多个尝试。先逐个尝试求值，再按「unknown > interrupted > cancel_pending > failed > 运行中 > 完成」取最高优先级的一条作为任务主位。

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | 某尝试 unknown | 「尝试 X 状态未知：观察或对账」，显示原键 / operation / handle / epoch / 最后可证状态 | me | observe；需人工结算时 trusted_entry（attempt.settle_unobserved） | unknown | 不换键重试；不当作失败或成功 |
| E2 | 某尝试 interrupted | 「尝试 X 中断：观察后决定恢复或新尝试」 | me | observe → kernel_command | unknown | 中断证据保留 |
| E3 | 某尝试 cancel_pending | 「取消已记录，执行未确认停止」 | system | observe | | 不显示为已停止；policy 只允许 attempt.cancel / delivery.reconcile |
| E4 | 全部已结束尝试均 failed，且无运行中 | 「查看失败证据，决定新尝试或重新设计」 | me | kernel_command（attempt.start）/ conversation（改方案） | decide | 失败证据不丢弃；回到设计会生成新 form 修订 |
| E5 | 全部尝试 cancelled | 「已取消：发起新尝试或终止任务」 | me | kernel_command（attempt.start / task.terminate） | decide | |
| E6 | 有尝试 planned / starting | 「尝试已排定，等待执行对话启动」 | execution | observe | | planned 不等于 started |
| E7 | 有尝试 running | 「执行中：尝试 X（执行对话 C）」，可进入该对话 | execution | conversation（查看） | | 可提供 attempt.cancel；unknown 不用运行动画 |
| E8 | 全部尝试 completed，任务仍为 executing | 「执行完成，等待进入验收」 | system | observe | | 投影滞后时提示重读，不推断已验收 |
| E9 | 尝试产生未归属输出，进入 quarantine | 「尝试 X 有 N 个未声明输出被隔离」 | me | observe（查看）/ conversation（调整范围） | clarify | 依据 kernel-design-and-growth.md §3.1；隔离输出不进入 ready，界面不提供移入动作 |
| E10 | 执行对话向设计方提问，待回答（**依赖内核 `model_exchange`，未实现**） | 「执行对话 C 提问：X」→ 进入主对话回答 | me | conversation | clarify | 依据 agent-exchange-and-live-forms.md；内核未实现前此规则不启用，不从聊天文本推断 |

### 5.6 V：verifying

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| V1 | 已完成尝试的验收为 not_run | 「运行验收」 | system | kernel_command（verification.run） | | 未接入时标 unavailable |
| V2 | 验收运行中 | 「验收进行中」 | system | observe | | |
| V3 | 验收 incomplete | 「验收未齐备：缺 X 项」 | me | conversation（补检查）/ kernel_command（重跑） | clarify | 不把 incomplete 当作 failed |
| V4 | 存在需人工记录的检查项 | 「需要人工验收记录：X」 | me | trusted_entry（verification.record_review） | decide | 侧栏只展示材料 |
| V5 | 所有已完成尝试验收 failed | 「全部候选未通过：新尝试或新基线」 | me | kernel_command（attempt.start）/ conversation | decide | 保留失败报告；与 E4 区别在于执行成功但验收失败 |
| V6 | 存在 passed 候选，selection = none | 「从 N 个通过候选中显式选择」 | me | kernel_command（attempt.select）；预览为演练 | decide | 通过不自动选定；同 packet 才可比较，跨 packet 显示不可比较原因。按 parallel-branches.md，选择应以模块为单位、不同模块可同时纳入；内核现以「任务 + 用途」为选择身份，branch / solution_package 未实现，界面先按任务展示，为按模块分组留位 |
| V7 | selection = ambiguous（legacy 多选未收敛） | 「存在多个当前选择：收敛为一个」 | me | kernel_command（attempt.select，带 supersedes） | invalidated | 不按提交时间排名 |
| V8 | selection = current，任务仍为 verifying | 「已选择候选 X，等待进入交付准备」 | system | observe | | |

### 5.7 R：delivery_ready

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| R0 | 收尾偏差清单存在 ✗ 或 ? 项（§14.5） | 处置首个偏差项：修订记录 / 退回设计或执行 / 补证据 | me | conversation / kernel_command | clarify | 偏差审查未实现时不命中，并在收尾段标「偏差审查未接入」 |
| R1 | 选择已 superseded | 「候选选择已被替换：确认新的选择」 | me | kernel_command（attempt.select） | invalidated | 新交付拒绝 superseded 选择 |
| R2 | 选择 current，未提交交付请求 | 「生成固定交付快照并提交审阅」 | me | kernel_command（delivery.request） | decide | 快照内容：字节摘要 / manifest / 验收 / 目标 |
| R3 | 由 approval rejected 退回 | 「审阅被拒：查看理由」，可新尝试或重新选择 | me | conversation / kernel_command | decide | 拒绝理由原文显示 |
| R4 | 由 approval expired 退回 | 「批准已过期：重新提交审阅」 | me | kernel_command（delivery.request） | invalidated | |
| R5 | 由 approval revoked 退回 | 「批准已撤销：查看撤销范围与理由」 | me | kernel_command（delivery.request） | invalidated | |
| R6 | 由 approval superseded 退回（关键依据变化） | 「依据变化导致批准失效：范围 X」，生成新快照并重新审阅 | me | kernel_command（delivery.request） | invalidated | 只有关键依据变化才算失效；名称变化不误报 |

### 5.8 A：approval_pending

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | approval = pending，有效期内 | 「审阅交付快照 vX」→ 前往可信审阅入口 | me | trusted_entry（approval.decide） | decide | 侧栏展示快照 / 候选 / 验收 / 目标 / 有效期；不放批准按钮；聊天中的同意不构成人审 |
| A2 | approval = pending，临近到期（默认剩余 < 24h，可配置） | 同 A1，标注剩余时间并置顶 | me | trusted_entry | decide | |
| A3 | 审阅材料缺失（快照摘要或验收报告未提供） | 「审阅材料不完整：缺 X」 | system | observe | | 不鼓励在缺材料时去审阅 |
| A4 | 决定已提交，投影尚未更新 | 「决定已提交，等待记录」 | system | observe | | 提交后重读队列 / eligibility |

### 5.9 L：delivering

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| L1 | 已批准，效果 prepared，未下发 apply | 「执行交付」 | me | kernel_command（delivery.apply） | decide | 显示所依据的批准与快照 |
| L2 | 效果 claimed / applying | 「交付执行中」 | provider | observe | | accepted 只表示命令已记录 |
| L3 | 效果 unknown | 「交付效果未知：观察或显式对账」 | me | workbench / kernel_command（delivery.reconcile） | unknown | 不重跑 apply |
| L4 | 效果 failed | 「交付失败：查看原因，决定重试或放弃」 | me | kernel_command | decide | 失败证据保留 |
| L5 | 效果 applied，未记录采用 | 「核对效果并记录采用」 | me | kernel_command / trusted_entry | decide | 核对真实 effect identity 与内容 |
| L6 | 需证明某效果不存在 | 「记录效果不存在」 | me | trusted_entry（delivery.attest_absent） | decide | |
| L7 | 采用已记录，任务未关闭 | 「关闭任务」 | me | kernel_command（task.close） | decide | |

### 5.10 C：closed

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| C1 | 存在未归属 / 临时 / 失败输出未处理 | 「整理输出：X 项待归档或清理」 | me | kernel_command（dry-run 后独立授权） | clarify | 引用保护；清理可恢复 |
| C2 | 其他 | 「已完成」，保留对话与证据可查 | none | — | | 关闭不删除对话记录（§7.4） |

### 5.11 X：兜底

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| X1 | 未命中任何规则 | 「状态组合未识别」，显示原始四维状态 | system | observe | | 写诊断日志；测试中视为失败 |

### 5.12 B：项目与模块记录（L0 / L1）

这些规则作用于项目或模块，不属于某个任务的 phase；`deriveInbox` 在任务规则之外单独求值，结果与任务条目一起排序。依据见 §7.8。

| 规则 | 条件 | 下一步（人话） | 等待方 | 通道 | 收件箱 | 约束 |
| --- | --- | --- | --- | --- | --- | --- |
| B1 | L1 模块契约引用的 L0 revision 不是 L0 当前 revision | 「模块 X 基于项目基线 rA，当前 rB：待复核」 | me | conversation | invalidated | 依据 document-information-architecture.md「L0/L1 基线关系」：显示待复核，不静默改写 L1 基线 |
| B2 | L1 契约未列出所依据的 L0 revision（未迁移的既有文档） | 「模块 X 的项目基线未声明」 | none | observe | | 按历史 / 未核验处理，只在模块页标注，不进收件箱，避免一次性涌入全部旧文档 |
| B3 | 有待人工确认的模块纳入提案 | 「模块 X 纳入提案待确认」→ 前往可信入口 | me | trusted_entry（module.adopt） | decide | `module.adopt` 是人类入口；侧栏只展示提案、验收、去耦判据结果 |
| B4 | 去耦判据结果为 `pending_rule` | 「去耦判据未转正：结论仅供参考」 | none | observe | | 依据 dual-layer-storage.md 2026-10-26 追加；在提案材料内标注，不作为通过 |
| B5 | 记录投影 `projection_state` 为 stale / pending_sync / incomplete | 「记录摘要未同步：显示的是 rN（读取于 T）」 | system | observe | | 可展示旧快照，但必须标版本与读取时间 |

### 5.13 测试要求

* 每条规则至少一个命中用例和一个邻近不命中用例。
* 必测组合：执行完成 + 验收失败（V5）；已批准 + 效果 unknown（L3）；cancel_pending（E3，不显示为已停止）；多尝试中一个 unknown 一个 passed（E1 优先）；approval superseded（R6）；workflow 未注入（P6）；stale 水位下写动作禁用（G3）。
* 断言：任何 `HUMAN_COMMANDS` 中的动作 `channel` 只能是 `trusted_entry`。

***

## 6. 收件箱（deriveInbox）

收件箱收集所有 `waitingOn = me` 且 `inboxGroup` 非空的任务主位动作。多人场景下 `me` 指当前 principal（§7.5）。

| 分组 | 含义 | 来源规则 | 排序 |
| --- | --- | --- | --- |
| unknown 待确认 | 状态未知，需观察或对账 | P5、E1、E2、L3 | 最先显示 |
| 已失效 | 批准、选择或执行依据因变化失效 | G6、V7、R1、R4、R5、R6、B1 | 第二 |
| 待我决定 | 需要确认、冻结、选择、审阅、交付 | D3、D5、D7、P1、P2、E4、E5、V4–V6、R2、R3、A1–A2、L1、L4–L7、B3 | 有到期时间的按到期，其余按等待时长 |
| 待澄清 | 需求或依据有缺口、输出被隔离、执行方提问、收尾偏差 | G5、D1、D2、D4、D6、D8、E9、E10、V3、R0、C1 | 按等待时长 |

* 每条显示：任务名 · 人话动作 · 一句原因 · 等待时长 / 剩余时间。
* 处理完一条（投影重读后该任务主位变化）自动聚焦下一条。
* 人审条目逐条跳转可信入口，不提供批量处理；只读筛选与导出可批量。

***

## 7. 入口、页面与使用逻辑

### 7.1 使用前提（2026-10-28 用户确认）

| 事项 | 用户回答 | 设计影响 |
| --- | --- | --- |
| 并行任务数 | 一个项目常有 10 个以上 | 需要分组、筛选和跨对话的总览；不能只靠单任务页 |
| 跨 agent 框架 | 希望跨 Codex、Copilot 等；适配层后加 | 本期只约束 host 边界（§7.6），状态与对话记录以内核为准 |
| 已完成对话 | 希望保留 | 任务关闭后对话与产出仍可查（§7.4） |
| 人审入口 | 同意侧栏只展示与跳转 | A1 等规则通道固定为 trusted_entry |
| 主要工作位置 | 在对话里工作 | 侧栏以窄看板常驻，任务页按需展开（§7.2） |
| 用户数 | 多人 | 等待方要细化到具体人和角色（§7.5） |

### 7.2 侧栏看板（默认形态）

用户主要在对话中工作，侧栏是常驻的窄面板。默认显示**按等待方分列的看板**，不按 9 门分列：

```
┌ 当前对话：任务 B（已绑定）  下一步：审阅交付快照 v3 · 等你 ┐   ← 绑定条，仅在会话已绑定时出现
├ 等我（4）        ── unknown / 已失效 / 待决定 / 待澄清 依次排
│   任务 B  审阅交付快照 v3 · 剩 6h
│   任务 F  尝试 2 状态未知 · 对账
│   …
├ 进行中（7）      ── 等待方为 execution / system / provider / external
│   任务 A  执行中 · 执行对话 E1
│   …
├ 等别人（2）      ── 多人：等待其他成员（§7.5）
└ 已完成（折叠）   ── closed 任务，可展开查对话与产出
```

* 按等待方分列的原因：10 个以上任务分布在 9 门时多数列为空，用户仍要逐列扫描找自己的事；按等待方分列后，「等我」一列就是收件箱。
* 每张卡一行：任务名 + 主位动作 + 一个关键量（剩余时间 / 尝试数 / 对话名）。四维状态不上卡，进任务页看。
* 筛选：按阶段、需求、对话、成员。需要宏观阶段分布时，在项目页提供阶段分布条，不作为默认视图。
* 点击卡片在侧栏内展开任务页；「进入对话」跳到对应会话（宿主支持时），否则显示会话标识让用户手动切换。

### 7.3 任务页

| 区域 | 内容 |
| --- | --- |
| 顶栏 | 任务名 · 主位下一步 · 等待方 · 原因 · 负责人 |
| 设计段 | 需求版本与缺口、方案、branch form 与冻结状态、派发批次 |
| 执行段 | 尝试列表（每条：状态、验收、所属执行对话、证据入口）；同 packet 候选比较 |
| 收尾段 | 验收矩阵、当前选择、交付快照、审批状态（只读）+ 可信入口跳转、效果观察 |
| 对话 | 主对话与执行对话按段挂接，每条显示「对话 → 产出」与状态（进行中 / 已完成） |
| 证据 | 本任务事件与证据，人话摘要，原始字段折叠 |

三段结构沿用 2026-10-28 已落地的「设计 → 分发执行 → 收尾」工作面。次要动作（未占主位的规则）显示在各自段内。

### 7.4 已完成对话的保留

* 对话与任务的关联以内核 readWorkspace 的 conversations / tasks 双向引用为准，不以宿主当前打开的会话为准（`Client.sessions` 只含已 attach 会话）。
* 每个对话记录：标识、所在宿主、角色（主对话 / 执行对话）、关联任务与段、产出引用、状态（进行中 / 已结束）、结束时间。
* 任务关闭或对话结束后，记录仍在任务页「对话」区和看板「已完成」列中可查；产出以精确引用跳转证据。
* 对话正文是否由工作台保存取决于宿主：工作台只保证**关联与产出**可查；正文可回到宿主打开，宿主不可达时显示「原对话在宿主 X，当前不可打开」。
* 待确认：是否需要内核侧保存对话摘要，以便宿主不可达时仍能阅读（见 §13）。

### 7.5 多人

| 角色 | 典型动作 | 说明 |
| --- | --- | --- |
| owner | 需求、方案、冻结、派发、关闭 | 每个任务一个负责人 |
| reviewer | 人工验收记录、批准 / 拒绝 | 经可信入口；建议不与该候选的执行者为同一人 |
| executor | 在执行对话中推进尝试 | 可以是成员或代理 |
| viewer | 只读 | |

* `waitingOn` 从 `me` 细化为 `{ principal, role }`；看板「等我」只显示当前 principal 的条目，「等别人」显示等待其他成员的条目及其姓名。
* 当前 principal 来自宿主可信 actor（`invocation.actor.id`），不来自浏览器输入。
* **依赖与现状**：现有实现只有项目级读授权（`authorizeProjectRead`）和单 owner 对话模型（hannes-workbench.md §8.1、§9.1 明确「本包没有逐用户项目 ACL」）。多人需要：任务级负责人 / 审阅人字段、逐用户授权、按 principal 过滤的收件箱投影。这些属于内核与部署接线，不是前端结构能单独完成的。前端先按 `{principal, role}` 建模，数据缺失时退化为单人（所有 `me` 都指当前 actor）。

### 7.6 跨 agent 框架（本期只留边界）

用户目标：跨 Codex、Copilot 等 agent 框架使用。2026-10-28 用户决定**先按内核设计做好前端，适配层后加**。本期只约束一条边界：

* 前端只经过一个 host 接口取得四样东西：可信 actor、当前会话绑定、打开会话（可选）、状态变化通知（可选）。其余数据全部来自 `kernel.workbench.*` 服务。
* 本期只实现 Hannes 一个 host（现有 `client/index.js`）。领域层与呈现层不得直接引用 `ctx.session`、`ctx.slots` 等宿主对象。
* 缺少可选能力时降级为显示会话标识与手动刷新。
* 适配层设计另行进行。

### 7.8 项目整体与模块局部记录（L0 / L1）

依据：[dual-layer-storage.md](../../docs/architecture/dual-layer-storage.md)（L0 / L1 存储与收敛语义的唯一权威）、[document-information-architecture.md](../../docs/architecture/document-information-architecture.md)（文档类型、范围路由与读者视图）。

**要展示的记录**

| 范围 | 主记录 | 用户要回答的问题 |
| --- | --- | --- |
| L0 项目整体 | `docs/architecture/`、`docs/requirements/`、`docs/plans/` | 项目目标、整体架构、跨模块约束、当前整体需求是什么？最近改了什么？ |
| L1 模块局部 | `docs/modules/nodes/<module>.md` + `modules/registry.json` | 模块职责、局部架构、拆分需求、接口、接受条件是什么？基于哪个 L0 版本？ |
| 执行 / 尝试 | `kernel-management/executions/<id>/` | 这项工作的输入、分析、结果、余项？ |
| 错误、知识、Skill | `kernel-management/errors/`、`knowledge/`、`skills/` | 已在维护页（§7.9） |

**2026-10-28 原设计输入与现行状态**：原稿编写时工作台仅能读任务需求（`readWorkspace`）、资料库（`readLibrary`）与 `1.50.0` 静态目录快照，尚无 L0/L1 文档读口。**现行已落地（态 A）**：包内 `catalog.json` 已同步至 `1.69.1`（24 节点，`freshness = unknown`）；Hannes 侧已新增只读 `kernel.workbench.records`（`createFileRecordsReader` 读 L0/L1 Markdown 与执行包 README）及 v1.1 `module.describe`；DSH 侧已接通已发布语义文档、8 类 `project-directory/1` 与 5 字段 `project-record`。跨宿主统一的 L0/L1 完整可编辑视图与权限边界仍为态 B/C 目标。

**展示设计**

* 项目页分两栏：「项目（L0）」和「模块（L1）」。L1 每个模块一行：职责 · 基线状态（当前 / 待复核 / 未声明）· 关联任务数 · 纳入状态。
* 每条记录先显示人类当前概览：当前结论、状态、最近重要变化、阻塞 / 未知、下一步，加来源链接与读取时间（document-information-architecture.md「面向不同读者的视图」）。正文按需展开，只读渲染，保留章节锚点。
* 每条记录标三个独立状态，不合并：`lifecycle_state`（draft / candidate / current / superseded / …）、`projection_state`（current / stale / …）、所属范围（project / module / execution / attempt）。
* 关系可点击：整体需求 → 受影响模块 → 关联任务 → 验收结果；L1 → 其依据的 L0 revision；模块 → 纳入提案（`module.describe` / `module.validate`）。
* 任务页设计段显示「本任务依据：L0 需求 rA、L1 模块 X 契约 rB」，与 G6、B1 的漂移提示共用同一组引用。
* 历史版本只读，与当前版本分开显示。

**需要新增的数据入口**

* 插件 server 新增只读 `readRecords`：按 `document-types.json` 的类型目录和 `modules/registry.json` 返回记录列表、类型、范围、lifecycle / projection 状态、来源路径、revision / digest、读取时间；正文按需单独读取。
* 模块纳入状态读内核已有的 `module.describe` / `module.validate`。
* 未配置 reader 时显示「记录未接入」，不加载打包快照冒充当前（与 readLibrary 规则一致）。

### 7.9 导航

| 入口 | 内容 | 对应场景 |
| --- | --- | --- |
| 看板（默认） | §7.2；会话已绑定时顶部显示绑定条 | S1、S2 |
| 任务页 | §7.3，由看板或绑定条进入 | S1、S3 |
| 项目 | 项目（L0）/ 模块（L1）记录（§7.8）、需求覆盖矩阵、阶段分布、跨任务时间线、版本与恢复 | S4 |
| 维护（设置） | 技能、知识、错误复盘、上下文装配、能力环境、模块目录、对话控制 | S5 |

***

## 8. 现有视图迁移

| 现有视图（`data.js : GROUPS`） | 新位置 |
| --- | --- |
| overview | 看板 + 项目 > 阶段分布 |
| modules | 维护 > 模块目录；任务页可按模块筛选 |
| requirements | 项目 > 需求覆盖；任务页设计段 |
| versions、recovery | 项目 > 版本与恢复 |
| current-basis | 任务页设计段（依据与水位） |
| execution-evidence、execution、compare | 任务页执行段 |
| conversations | 看板（按对话筛选）+ 任务页对话区 |
| dispatch | 任务页设计段 |
| delivery | 任务页收尾段 |
| lifecycle、trace、events | 任务页证据区；项目 > 跨任务时间线 |
| outputs | 任务页收尾段 + C1 |
| context、skills、knowledge、errors | 维护 |
| conversation、capabilities | 维护 |

每个视图迁移后都要能到达；回答不出用户场景的视图放入维护或开发者视图。

***

## 9. 与 ui-redesign-proposal.md（v5.1）的差异

| 项 | proposal v5.1 | 本设计 | 理由 |
| --- | --- | --- | --- |
| 组织依据 | 24 节点 / 22 视图零删除映射 | 用户场景 S1–S5；零删除作为迁移检查 | 避免结构跟着内核模块走 |
| 主状态表达 | 卡片同时显示 9 门、8 相位、4 维 | 主位只显示派生的下一步 + 等待方 | 9 门与 8 相位近似一一对应，并列显示造成两套口径 |
| 默认页 | 9 门泳道式工作流 | 按等待方分列的侧栏看板 | 10+ 任务时 9 门多数列为空；收件箱是高频需求 |
| 人审 | 侧栏人工决定卡，含批准 / 拒绝 | 只展示材料并跳转可信入口 | README 与 `policy.js : HUMAN_COMMANDS` 明确人审不走浏览器服务 |
| 写路径现状 | 「BFF 只读，mutation 未接线」 | workflow 服务已有 freeze / create / send / reconcile，默认未注入 | 依据 `client/index.js`、`server/workflow.mjs` 与 README |
| 收尾对话 | 独立的收尾对话类型 | 不设；人审通过可信入口 | 现有文档只证明 owner 主对话 + 执行对话 |
| L1 会话切换 | 侧栏点击切换宿主会话 | 宿主支持时跳转，否则显示会话标识 | `ServiceContext` 无 session.key，宿主定位能力未验证 |
| 多人 | 未涉及 | `{principal, role}` 建模，数据缺失时退化为单人 | 用户确认多人 |

proposal 中保留采用的部分：四维状态独立、失败回环与 unknown 对账规则、R1–R6 人话化、执行记录挂任务二级、§12 需求与实现对照表的定位方式。

***

## 10. 实施顺序

| 步骤 | 内容 | 文件 | 验收 |
| --- | --- | --- | --- |
| M1 | 领域层 `deriveNextAction` / `deriveInbox` / `actionChannel` | 新增 `client/next-action.js`；测试放 `test/` | §5.12 全部用例通过；每条规则有编号断言 |
| M2 | 侧栏看板 + 绑定条 | `workspace-ui.js`、`workbench.js` | 10+ 任务样例下「等我」列与派生结果一致 |
| M3 | 任务页三段 + 对话区（含已完成对话） | `workspace-ui.js`、`workspace-evidence.js`、`workspace-workflow.js` | 每个 phase 的主位与次要动作可见；关闭任务后对话仍可查 |
| M4 | 动作通道统一 | `workspace-actions.js`、`workspace-workflow.js` | 人审动作无侧栏按钮；未注入 workflow 时无可点写按钮 |
| M4b | `readRecords` 只读服务 + 项目页 L0 / L1 两栏（§7.8） | 新增 server reader；`workspace-ui.js` | L0 / L1 记录可读，基线状态与 B1–B5 一致；未配置时显示未接入 |
| M5 | 导航重组与视图迁移 | `data.js : GROUPS`、`workbench.js` | §8 全部视图可达 |
| M6 | 多人字段；跨 agent 适配层（后加，§7.6） | 依赖内核 / 部署；adapter 另行设计 | 单人退化路径不回归；多人需内核字段到位后验证 |
| M7 | 视觉层（§12） | CSS 收敛为 tokens / components / views | §11.2 指标不退化；亮暗主题对比度达标 |

M1 不依赖任何页面改动，可以先独立合入。

***

## 11. 优化框架：从内核设计推出前端该做什么

### 11.1 推导链

内核的定位（[project-intent.md](../../docs/architecture/project-intent.md)）：让模型在长周期工作中不丢目标、不乱建结构、不跳过过程，让 skill / 错误可积累，让用户能看见并把握模型在做什么。内核按五层组织要解决的问题；工作台属于其中的**可见层**，职责是帮助用户理解已有事实，不承担另一套业务状态机（[kernel-design-and-growth.md](../../docs/architecture/kernel-design-and-growth.md) §4.1）。

所以前端不按模块逐个配页面，而是对每一层回答「用户此刻要发现什么问题」：

| 内核层 | 内核要防的失效 | 用户要回答的问题 | 前端需要的事实 | 落点 |
| --- | --- | --- | --- | --- |
| 认知层 | 早期约束被忽略；基于错误摘要修改 | 模型现在依据的是不是最新的目标和约束？ | 执行所依据的需求 / 方案 revision 与当前 head 的差异；ContextManifest 的选择与排除 | G6；任务页设计段「依据」；绑定条显示依据版本 |
| 架构层 | 乱建文件、复制目录、技术债 | 模型有没有越出范围、留下垃圾？ | 执行 root、output 声明、staging / quarantine、未归属输出、模块影响 | E9、C1；任务页执行段「输出归属」 |
| 流程层 | 未确认就开工；检查通过当成已交付 | 现在卡在哪一步？下一步是谁的？ | 阶段、四维状态、回执、等待方 | §5 全表；看板 |
| 能力层 | 同一错误反复犯；有效方法不沉淀 | 这类问题以前遇到过吗？该用哪个 skill？ | 与当前任务 / 模块相关的错误记录与 skill 评价 | 任务页内「相关经验」；维护页只做管理 |
| 可见层 | 用户只看到最终回答 | 我能否追到任何结论的原始依据？ | 原话、依据、尝试、拒绝、unknown 的投影与来源水位 | 每条状态可展开到证据；原始字段折叠 |

推论：

1. 流程层是骨架（§5），但只做流程层的工作台只是一个任务看板。认知层和架构层的偏差才是长任务里最难被用户自己发现的问题，所以 G6、E9 进入收件箱，与审批同级。
2. 能力层的信息放在发生问题的位置（任务页），不让用户去另一个页面找。
3. 展示形式由用户的问题决定：状态与下一步用文字和列表，比较用表格，依赖与追溯用关系图，输入用表单（kernel-design-and-growth.md §4.1）。

### 11.2 评估指标

以下指标作为 M2–M5 的验收口径，在 15 个任务、30 个对话（含已完成）的样例上测量：

| 指标 | 目标 | 测法 |
| --- | --- | --- |
| 找到下一步 | 打开侧栏后 0 次点击可见自己的下一步 | 「等我」列首行与 `deriveInbox` 首项一致 |
| 状态可信 | 任何状态旁可看到来源水位；stale 时写动作全部禁用 | 抽查所有状态组件；G3 测试 |
| 偏差可见 | 依据漂移、输出隔离不需导航即可发现 | G6、E9 样例出现在「等我」列 |
| 可追溯 | 任一结论 ≤ 2 次点击到原始证据 | 对看板、任务页每类状态逐一走查 |
| 不误导 | 无未接线的可点写按钮；人审动作无侧栏按钮；unknown 不显示为运行中或失败 | `actionChannel` 断言 + 截图走查 |
| 规模 | 15 个任务时「等我」列完整、有序；已完成对话可查 | 样例走查 |

### 11.3 信息分级

每个界面元素必须属于以下一级，并据此决定位置和视觉权重（§12）：

| 级别 | 内容 | 位置 |
| --- | --- | --- |
| L1 主位 | 下一步、等待方、原因 | 看板行、任务页顶栏 |
| L2 支撑 | 四维状态、尝试列表、验收矩阵、依据版本 | 任务页各段 |
| L3 证据 | 事件、回执、原始字段、digest、水位 | 默认折叠 |

### 11.4 内核缺口与前端处理

| 缺口 | 来源 | 前端处理 |
| --- | --- | --- |
| `model_exchange` 未实现 | agent-exchange-and-live-forms.md | E10 不启用；不从聊天文本推断提问 |
| branch / solution_package / 按模块收敛未实现 | parallel-branches.md | 执行段先按 strategy 分组；选择按任务展示，为按模块分组留位 |
| L0 / L1 文档无读取入口 | 本设计 §7.8 | 新增 `readRecords`（M4b） |
| L1 契约多数未声明所依据的 L0 revision | document-information-architecture.md | B2 只标注不进收件箱 |
| 逐用户 ACL 与任务负责人字段 | hannes-workbench.md §9.1 | 单人退化（§7.5） |
| ContextManifest 是否有工作台读取投影 | 未核实 | 需核对现有「上下文装配」视图的数据来源后再决定认知层的展示深度 |

***

## 12. 视觉方向

### 12.1 原则

* **视觉层级等于信息层级。** L1 主位是唯一高对比元素；L2 正常文字；L3 弱化、等宽、折叠。
* **侧栏贴着对话。** 用户主要在对话里工作（§7.1），侧栏常驻在对话旁，所以宽度窄、密度高、颜色克制，不和对话抢注意力。
* **跟随宿主主题。** 颜色、字体、圆角从宿主取，工作台只定义语义 token，不自带一套品牌色。
* **状态不靠颜色单独表达。** 每个状态有形状 + 颜色 + 文字三重编码。
* **动效只表达变化。** 不做背景氛围动画。

### 12.2 状态语言

| 语义 | 图形 | 颜色 token | 用于 |
| --- | --- | --- | --- |
| 等我 | 实心圆点 | `--kw-accent` | 看板「等我」行、主位动作 |
| 进行中 | 半圆 | `--kw-fg-muted` | execution / system / provider 等待 |
| 完成 / 通过 | 对勾 | `--kw-ok` | 执行完成、验收通过、已生效 |
| 失败 | 叉 | `--kw-danger` | 执行失败、验收失败、交付失败 |
| 未知 | 问号（虚线圈） | `--kw-warn` | unknown 任何维度；不用旋转 |
| 未检查 / 未提供 | 空心圆 | `--kw-fg-subtle` | not_run、缺数据 |
| 已失效 | 带斜线的圆 | `--kw-warn` | superseded / expired / revoked |
| 可信入口 | 盾形 + 描边按钮 | `--kw-trusted` | 只用于跳转可信审阅入口 |
| 演练 / 未接入 | 虚线描边按钮 | `--kw-fg-subtle` | 预览写动作、unavailable |

`--kw-trusted` 与 `--kw-accent` 必须可区分，避免用户把「去可信入口」看成普通提交。

### 12.3 Token 与排版

* 颜色：`--kw-bg`、`--kw-surface`、`--kw-fg`、`--kw-fg-muted`、`--kw-fg-subtle`、`--kw-border`、`--kw-accent`、`--kw-ok`、`--kw-warn`、`--kw-danger`、`--kw-trusted`。全部映射到宿主变量（Hannes 现由 `ctx.theme` 提供），亮 / 暗两套都满足正文 4.5:1 对比度。
* 字体：宿主 UI 字体，中文回退 PingFang SC / Microsoft YaHei / Noto Sans CJK SC。正文 13px / 行高 20px；次要 12px；顶栏动作 14px 半粗。数字用 `tabular-nums`。等宽字体只用于 L3 的代号、digest、水位。
* 间距：4px 栅格。看板行高 32px，任务页段间距 16px。
* 圆角与阴影：圆角取宿主值，默认 4px；不用投影，层级靠背景色区分。

### 12.4 版式

窄（320–480px，默认）：

```
┌──────────────────────────────────┐
│ ● 任务 B · 审阅交付快照 v3   等你 │  绑定条（已绑定时）
│   依据 需求 r3 / 方案 r2  [展开]  │
├──────────────────────────────────┤
│ 等我 4                            │
│ ● 任务 F  尝试 2 状态未知   12m   │
│ ● 任务 B  审阅快照 v3     剩 6h   │
│ ● 任务 K  依据已更新 r3→r4        │
│ ● 任务 D  确认需求缺口            │
│ 进行中 7                          │
│ ◐ 任务 A  执行中 · E1             │
│ …                                │
│ 等别人 2   已完成 11 ▸            │
└──────────────────────────────────┘
```

点开任务后在侧栏内替换为任务页，顶部有返回。

宽（≥ 720px）：左侧看板，右侧任务页，两栏并排。

```
┌ 看板 ───────────┬ 任务 B ─────────────────────────────┐
│ 等我 4          │ 下一步：审阅交付快照 v3 · 等你 · 剩6h│
│ ● 任务 F …      │ [盾 前往可信审阅入口]                 │
│ ● 任务 B …  ◀   ├ 设计 ✓  执行 ✓  收尾 ●               │
│ …               │ 验收矩阵 / 当前选择 / 快照 / 审批      │
│                 │ 对话：D1 主对话 · E1 E2 执行（已结束） │
│                 │ ▸ 证据（折叠）                         │
└─────────────────┴──────────────────────────────────────┘
```

### 12.5 动效

* 保留：状态变化时该行背景短暂提示（≤ 200ms）；展开 / 折叠的高度过渡；焦点环。
* 删除：背景光场漂移、鼠标高光、粒子、执行泳道扫光、节点 / 边入场动画。现有 `visual-refresh.css` 有 9 个 `@keyframes`、`style.css` 有 2 个、`workspace.css` 有 1 个，逐个按此规则保留或删除。这一条改变 hannes-workbench.md §8 中「背景光场缓慢移动、鼠标位置影响局部高光、执行泳道有轻扫光」的既有设计，需同步修订该文档。
* `prefers-reduced-motion` 下关闭全部过渡。

### 12.6 组件清单

绑定条、下一步栏、看板行、状态标记、段标题（设计 / 执行 / 收尾）、尝试行、比较矩阵、验收矩阵、对话行（含已结束状态）、证据折叠区、动作按钮（四种通道变体：主操作 / 进入对话 / 可信入口 / 演练与未接入）、空状态与未接入状态。

### 12.7 CSS 整理

现有 5 个样式文件（`style.css`、`visual-refresh.css`、`workspace.css`、`workspace-task.css`、`cognitive.css`）收敛为三层：`tokens.css`（语义变量与宿主映射）、`components.css`（§12.6 组件）、`views.css`（看板、任务页、项目、维护的布局）。在 M7 执行，结构（M1–M5）定稿前不动 CSS。

***

## 13. 已确认决定（2026-10-28 第二轮）

| # | 问题 | 用户决定 | 设计落点 |
| --- | --- | --- | --- |
| 1 | 已完成对话保留什么 | 展示原始需求和产出，可以摘要 | 对话行显示：原始输入摘要 → 产出引用；原话可展开（§14.2） |
| 2 | 多人审阅与转交 | reviewer 可与执行者不同；负责人可转交但一般不改 | `{principal, role}` 模型保留转交动作，放在任务页「更多」中，不占主位 |
| 3 | 到期提醒 | 同意 24h；可主动弹出接入对应平台的弹窗 | A2 命中时弹出一次「前往可信审阅入口」对话框，按平台打开对应入口（§15.4）；同一审批只弹一次 |
| 4 | 侧栏无入口的内核命令 | 可以在工作台操作 | §4.3 kernel_command 通道改为可操作；需要扩展 workflow 服务（M4c） |
| 5 | 上下文装配 | 数据来自 ContextManifest，但不一定启动 | 认知层展示按「已启用 / 未启用」两态；未启用时显示「上下文装配未启用」，不显示空清单 |
| 6 | L0 / L1 记录 | 可以编辑 | 编辑走草稿 → 确认，带 expected head；冲突显示读取版本与实际头（§14.7） |
| 7 | 执行包文档 | 按建议 | 不单设入口；在任务页证据区和 L1 模块页的「相关执行」中只读展示 |

***

## 14. 逐项使用设计

每项先写现状（已核对的代码或文档），再写设计。

### 14.1 给人用：输入框与文字说明的硬规则

| 规则 | 内容 |
| --- | --- |
| 允许的自由输入 | 只有三处：L0 / L1 记录正文编辑器、搜索框、驳回 / 撤销等必须写理由的短文本（单行，带用途标签） |
| 其余输入 | 一律用选择器、勾选、按钮。对象引用用「项目 → 任务 → 版本」逐级选择，不手填 JSON 或 ID |
| 页面说明文字 | 页面和分区不放说明段落。状态用 §12.2 的标记 + ≤ 8 字短语表达 |
| 必要解释 | 只在两处出现：按钮禁用原因（悬停或聚焦时显示一句）、unknown / 未接入的原因（一句，附「查看详情」） |
| 代号 | K-*、attempt_id、digest 等首屏不出现；需要时在 L3 证据区折叠显示 |
| 验收 | M2–M5 走查时逐页列出所有输入框和段落文字，每个都要能对应上表一行，否则删除 |

现状对照：现有 `workspace-task-form.js` 的需求 / 方案多字段表单、对象引用 textarea、各页 `head()` 副标题段落都不符合上表，在 M3 / M5 中改造。

### 14.2 设计 → 分发 → 执行对话

现状：2026-10-28 已落地「设计 → 分发执行 → 收尾」三段工作面和 v1.1 form / dispatch 路径；dispatch 的 send intent、host handoff、session 绑定、attempt intent、ACK 是不同事实（implementation-results-20261028.md 第 2 条）。

设计：任务页「对话」区画成一棵小树，体现因果：

```
主对话 D1（设计）  原始需求摘要 → 需求 r3 · 方案 r2 · 表单 r4（已冻结）
└─ 派发批次 #2   发送 ✓ · 宿主接收 ✓
   ├─ 执行对话 E1  策略 A → 尝试 1 ✗ · 尝试 3 ✓   已结束
   ├─ 执行对话 E2  策略 B → 尝试 2 ✓              已结束
   └─ 执行对话 E3  策略 C → 尝试 4 ?              状态未知
```

* 每个节点一行：对话或批次、对应的内核事实、状态标记。点击对话行展开「原始输入摘要 → 产出」，原话可再展开（§13 第 1 项）。
* 派发批次节点分开显示「发送」与「宿主接收」两个事实，不合并成一个「已派发」。
* 已结束的对话保留在树中，灰显，不移走。

### 14.3 多种实现方案

现状：同 packet 多策略尝试已有，`cognitive-views.js : compareRows / attemptRows` 提供比较；branch / solution_package / 按模块收敛未实现（parallel-branches.md）。

设计：执行段用**比较矩阵**，不用卡片：

| 行 | 内容 |
| --- | --- |
| 列 | 每个候选（尝试或将来的方案包）一列，列头为人话名「策略 B · 尝试 2」 |
| 行 | 必需验收项逐行（✓ / ✗ / ? / ○），其后是范围、预算消耗、制品数、风险 |
| 底部 | 每列一个「选择此候选」按钮（kernel_command：attempt.select） |
| 不可比较 | 跨 packet 的候选不放进同一矩阵，单独列出并显示「依据不同：packet rA / rB」 |

将来按模块分组：矩阵上方加模块切换，每个模块单独选择，不同模块可同时纳入。

### 14.4 执行过程的交接表单

现状：`BranchTaskFormService` / `branch_task_form.v1.0.0` 保存不可变表单修订，固定 task / design packet / baseline / acceptance / module refs、需求到验收项映射、分支 owner / scope、来源 digest 与水位，逐字段 provenance（implementation-results-20261028.md 第 1 条、Phase 2）。

设计：**要展示**，它是设计段交给执行段的唯一依据。在设计段以只读结构化视图显示，不显示为可编辑表单：

| 分组 | 显示 |
| --- | --- |
| 依据 | 需求 rN、方案 rN、L0 / L1 基线 rN，每项带来源标记 |
| 需求 → 验收映射 | 两列对照表；缺映射的必需项标红（D4） |
| 范围与执行 | 模块、允许修改范围、策略、预算、执行 root |
| 输出与停止 | 声明的输出、停止条件、失败返回方式 |
| 字段来源 | 每个字段一个小标记：用户原话 / 模型分析 / 工具观察 / 未知 |

修改只能「在主对话中修改 → 生成新修订」；冻结后显示「已冻结 r4」，旧修订可在版本区查看。

### 14.5 收尾交接与实现偏差

现状：closeout-deviation-review.md 已选定设计，状态 `selected_design_not_implemented`；S3 已能生成不可变比较 / 提案。

设计：收尾段在审批材料之前放**偏差清单**，四类结论各一个标记：

| 结论 | 标记 | 主位动作 |
| --- | --- | --- |
| 证据覆盖且记录一致 | ✓ | 无，进入审阅 |
| 文档遗漏或夸大 | ⚠ | 「修订记录 X」→ L1 / L0 编辑（§14.7） |
| 新需求未覆盖、验收失败、实质偏差 | ✗ | 「退回设计 / 执行」 |
| 证据缺失、范围不全、依据过期 | ? | 「补证据：X」 |

* 新增规则 R0（delivery_ready 中先于 R2 求值）：偏差清单存在 ✗ 或 ? 项时，主位为该项处置，不进入「生成快照并提交审阅」。
* 偏差清单未实现前，收尾段显示「偏差审查未接入」，不显示空清单冒充「无偏差」。

### 14.6 skill、用户知识与评分

现状：`lifecycle-ui.js` 已有四维标签（正确性 / 适用性 / 复用收益 / 维护性）。skill-growth.md 规定：0 / 1 / 2 / null，四维不取平均、不制造总分，每个非空分数附证据；版本状态为 candidate / trial / active / review_required / suspended / retired。

设计：

* **评分展示**：每个 skill 版本一行，四个格子各显示 0 / 1 / 2 / —（null），不显示总分或星级。格子可点开看证据与限制。行尾显示版本状态与 validation_status。任一维为 0 时整行标「待复核」。
* **任务内**：任务页「相关经验」列出本任务用到的 skill 版本及本次评分、相关错误记录；点「查看原文」打开 skill 正文。
* **用户知识库**：与 skill 分开显示。知识条目显示来源、适用范围、使用反馈；提升为项目知识（knowledge.promote）属于人类命令，走可信入口。
* **维护页**：skill 目录（按状态筛选）、知识条目、错误复盘三块，只做管理。

### 14.7 版本管理

现状：`workspace-library.js : versionView` 支持选择历史版本、`restoreDiff` 计算差异、建立恢复预览草稿；草稿只在内存，生产写入禁用（hannes-workbench.md §9.2）。所以现在**可以点、可以看差异，但恢复不会写入内核**。

设计：

* 版本时间线：点任一版本看内容；选两个版本看逐行差异；版本标 lifecycle_state。
* 恢复：「从此版本建立草稿」生成新 draft，当前指针和历史不动；确认新修订后才影响派发。
* 编辑 L0 / L1：编辑器保存为草稿，「确认」时带 expected head；冲突时并排显示读取版本与实际头，重读后生成新草稿，不覆盖。
* 要真正可用，需要写入口：业务资料草稿保存 / 确认（M4c）。未接入前按钮标「演练 · 不写入」。

### 14.8 项目结构与模块

2026-10-28 原稿记录：`workbench.js : graph()` 已画模块关系图（`depends_on` / `navigation_parent`），当时数据仅来自静态快照 `1.50.0`（registry `1.51.0`）且看不到模块架构文档。现行 `catalog.json` 与 registry 均已同步至 **`1.69.1`**（24 节点，`freshness = unknown`）；Hannes 侧已有 `kernel.workbench.records` 文件读口与 v1.1 `module.describe`，DSH 侧已有 `project-directory/1`（含 `module-context`、`relations`）与 `project-record` 精确正文，但 Hannes 原生模块关系图直接联动 L1 正文仍属待补齐项。

设计：

* 关系图保留两种连线切换；节点双行标签「人话名 · 关联任务数」，有待复核（B1）的节点加 ⚠。
* 点节点进入**模块页**：L1 契约（职责、局部架构、拆分需求、接口、接受条件）、依据的 L0 版本、直接依赖与被依赖、关联任务、纳入状态（`module.describe` / `module.validate`）、相关执行。
* 数据改为 `readRecords` + 实时 registry；静态快照只在预览模式使用并标「示例」。

***

## 15. 工作台与原生对话的关系

### 15.1 三个面，各管一件事

| 面 | 谁用 | 负责 | 不负责 |
| --- | --- | --- | --- |
| 原生对话 | 用户与模型 | 对话、思维链、模型调用工具 | 保存项目事实；人审 |
| 内核工具（MCP / RPC） | 模型 | 模型读写项目事实：保存需求、确认设计、启动尝试、请求验收…… | 展示；人审 |
| 工作台 | 用户 | 看状态、找下一步、比较、审阅材料、编辑记录、触发机器可做的动作 | 复制对话或思维链；替模型写代码 |

工作台**不重做对话和思维链**。设计中的「对话」区（§14.2）只是对话的索引：哪个对话、做了什么、产出了什么，点击回到原生对话。

### 15.2 现在缺的是哪一段

已有：

* 插件 hooks（`policy.js : createConversationHooks`）：Context 注入任务事实；工具调用前门控（阶段、允许命令、人类命令拒绝）；stopping 判断。hannes-workbench.md §9.3 用真实 Host 验证过注入与拒绝。
* 内核 MCP 桥（`project_kernel.interfaces.headless.mcp`）：工具名如 `kernel_query_project_overview`、`kernel_command_task_create`；默认只读，`allow_commands: true` 才暴露写命令；写入要求 `idempotency_key`；unknown 返回原键不重放。
* 人审 CLI（`headless.human_cli`）：需要重输快照摘要前 8 位才发出决定。

缺口现状分化：**Hannes 原生侧车**仍保持不注册模型工具（README 侧车节），原生对话里的模型尚未默认接入内核 MCP 桥；而 **DSH 宿主**现已通过 `dsh-kernel-frontend/native-tools.mjs` 从独立 Python MCP 宿主读取目录并按项目注册原生工具与 `outline`（详见 [DSH 适配说明](../dsh-kernel-frontend/README.md)）。跨宿主（Codex / Copilot）统一挂载与门控联动仍待后续适配。

### 15.3 建议的接法

1. **模型经内核 MCP 工具写事实。** 对话宿主挂载内核 MCP 服务。按对话角色给不同工具集：
   * 主对话（设计）：需求、设计、表单的保存与确认，查询。
   * 执行对话：attempt 的启动 / 结算、输出采集，查询；不给设计确认类命令。
   * 所有对话：不暴露 `HUMAN_COMMANDS`。
2. **插件 hooks 做三件事。** 会话开始时注入绑定任务的事实（已有）；每次工具调用前按任务阶段门控（已有，需要把内核 MCP 工具名纳入门控表）；工具返回后通知工作台重读（tool_result 观察）。
3. **工作台只做人和机器都能做、但人更适合看着做的事。** 比较、选择、冻结、派发、提交审阅等动作，工作台按钮和模型工具调用的是同一组内核命令、同一套幂等与 CAS；谁先提交，另一方重读后看到结果。
4. **人审只走可信入口。** 工作台展示材料，A2 到期时弹窗把人带到对应平台的入口（§13 第 3 项）。

这样对话负责「想和做」，内核负责「记」，工作台负责「看和决定」，三者通过同一组内核事实对齐。

### 15.4 分平台优化方向（不做适配，只记录差异）

| 平台 | 写事实 | 注入与门控 | 可信人审入口 | 工作台位置 |
| --- | --- | --- | --- | --- |
| Hannes | 内核 MCP 或宿主服务 | 插件 HookPort（已有） | 独立入口（待定） | `workbench.panel`（已有） |
| Codex | 内核 MCP（`codex mcp add`） | hooks：SessionStart / PreToolUse 可注入 additionalContext、可拒绝工具调用 | human_cli 或网页入口 | 无面板槽位，需独立页面 |
| Copilot（VS Code） | 内核 MCP | agent hooks（预览）：sessionStart / preToolUse | human_cli 或网页入口 | VS Code webview |

Codex 与 Copilot 的 hook 能力来自各自官方文档，未在本项目中验证；Codex 文档自述 tool hooks 是「护栏而非完整强制边界」，与 hannes-workbench.md §9.3「强约束落在工具门控、内核资格与真实 provider 上」一致。

### 15.5 新增实施步骤

| 步骤 | 内容 | 依赖 |
| --- | --- | --- |
| M4c | 扩展 workflow 服务：§4.3 kernel_command 动作、L0 / L1 草稿保存与确认、业务版本恢复写入 | 可信部署注入；内核命令已存在 |
| M4d | 在 Hannes 中挂载内核 MCP 工具，按对话角色配置工具集；门控表纳入 MCP 工具名；tool_result 后通知工作台 | 插件 hooks；MCP 桥 |
| M4e | 偏差清单（§14.5）的投影读取 | 收尾偏差审查实现 |

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| `deriveNextAction` / `actionChannel` 与来源收件箱 `inbox` | 态 A（核心已落地）/ 态 B（双口径并存） | 纯函数派生与持久化多源 `kernel.workbench.inbox` 已分别实现，尚未统一为跨宿主单一人责待办模型 | `client/next-action.js`、`server/inbox.mjs` 与 Node 单测 | 统一跨宿主待办来源与具名等待事实，不从阶段推测责任方（owner：前端 + K-ORCHESTRATION） |
| L0/L1 文件记录读口与 DSH 精确正文 | 态 A（分别接通）/ 态 B（未跨宿主统一） | Hannes 走 `createFileRecordsReader`（L0/L1 Markdown），DSH 走 `project-directory/1` + `project-record`；Hannes 原生侧缺 L0/L1 写编辑与模块图直连正文 | 2026-11-19 源码核对 | 明确两套读口边界并按目标宿主补齐模块正文联动（owner：Hannes/DSH 适配 + 前端） |
| 对话宿主挂载内核 MCP 工具 | 态 A（DSH `native-tools.mjs`）/ 态 B（Hannes 原生未接） | DSH 已按绑定项目挂载 MCP 目录与 `outline`；Hannes 原生侧车与默认插件未注册模型写工具 | 2026-11-19 源码核对 | 完成 Hannes / Codex 角色限域 MCP 挂载与 `tool_call` 门控联动（owner：宿主适配 + K-BRIDGE） |
| 多人 `{principal, role}`、跨宿主适配、`model_exchange` 与偏差清单 R0 | 态 C（设计目标） | 当前仅项目级可选读 ACL，缺任务级负责人/审阅人、完整收尾偏差投影与跨宿主真实安装验收 | 本文设计稿与 [R2 设计](../../docs/architecture/design-review-20261116/README.md) | 领域先落地对象与权限契约，再在真实宿主逐切片联验（owner：K-IDENTITY + K-ORCHESTRATION + 前端） |

