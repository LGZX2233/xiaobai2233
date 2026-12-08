# xiaobai 工作台（Hannes 宿主与共享前端）

`hannes-workbench`（包版本 `0.52.0`，Node `>=24.10`，客户端契约接口 `1.6.0`）是构建在独立 `project-kernel 0.52.0` 外层的**可选工作台插件与共享前端包**。它向 Hannes 宿主贡献独立面板 `workbench.panel`，不接管宿主的对话消息流、编辑器或侧栏；同时被 [DSH 工作台适配](../dsh-kernel-frontend/README.md) 复用为项目模式界面。详细架构设计见[设计全文](../../docs/architecture/hannes-workbench.md)，历次迭代记录与历史验证快照已归档至[历史变更索引](../../docs/architecture/history-changelog.md)。使用项目 skill 请从[项目入口](../../../README.md)进入。

## 三条入口对照

具备 Hannes 会话 SDK 的宿主默认打开模块工作台。进入模块或工作，选择其下的会话即可在页内读用户与助手消息、直接发文字回复。宿主的原生会话保存消息和回执。可以在工作台设置中打开通用工作台。DSH 项目工作台同样支持这套交互。[两个入口的实际验证](../../../kernel-management/executions/20261127-inline-conversation/README.md)

| 入口路径 | 宿主 / 挂载方式 | 实际视图与能力 |
| --- | --- | --- |
| **Hannes 原生工作台** | `package.json` 导出 `kernelWorkbench` → `client/index.js` 注册 `workbench.panel`（Shadow DOM） | 5 大一级工作区组织 26 个页面标识（`client/data.js:1–10`、`workbench.js:1054–1059`）；经 BFF 调 7 个默认只读服务 + 可选第 8 个 `workflow` 命令服务，不注入 DSH 连续性写接口。 |
| **DSH 共享前端项目模式** | `../dsh-kernel-frontend/workbench/client.js` 注入 `contained`、`projectWorkbench`、`hostResultPage` | `workbench.js` 同时装配 Studio 与 live Module IDE。桌面首页按当前读取水位和目录范围汇总工作状态，直接通往对应工作、对话执行状态、项目能力与连接。桌面保留模块、执行、版本、Skill、Error 页面，Studio 承担资料编辑与需求拆分。首页与对话导航已通过本地定向回归，安装版复验见[续接记录](../../../kernel-management/executions/20261120-desktop-flow-handoff/home-and-conversations.md)。 |
| **独立静态预览** | `client/preview.html`（通用工作台）与 `client/module-ide/preview.html`（Module IDE `preview-adapter.js`） | 纯本地示例数据与交互演练，始终标明示例来源，不连接真实 Store，与上述两条 live 入口相互独立。 |

## 在原工作台看产品进展

在项目总览可切换“模块分工”和“产品进展”。初次进入有产品记录的项目时，优先显示产品进展。选择部件或软件环节，可以同时看记录状态、本版验收结论、上下游及关联工作。初建项目可先从首页保存一句需求。

有项目架构写入权限时，点“登记产品对象”填写名称和可选的状态、说明与依赖，或在已有对象上点“更新状态”。保存生成一版项目架构。若他人先更新了架构，可查看当前记录，再把保留的输入提交到新版本。需要编辑较完整的关联时，可在“项目架构原文与登记格式”中打开项目资料。对象保存在架构正文的 `product-progress/1` 区块。

本版验收读取用户在成果核对中为该对象或验收项记录的具体结论。登记状态和历史成果同时可查。隔离安装版 DSH 已验证对象登记、状态更正和刷新读回。[界面及核验回执](../../../kernel-management/executions/20261201-project-overview-discussion/visual-checks/product-forms/README.md)

## 在设计对话中决定模块归属

在有业务写权限的工作台，打开嵌入对话的工具，选“从消息提出模块建议”，选择原消息，核对承接的需求和职责。可修改后创建、归入已有模块或暂缓。暂缓保存在此浏览器会话，之后可重新从原消息进入。总览的“新建模块”可由用户直接发起。整份拆分草案由用户一次采用。

设计助手需要单独提出一个模块时，可发一条只含下列区块的助手消息。工作台就地显示“核对模块建议”，由用户决定是否采用。DSH 启用可选的 `decisionRouting` 并进入局部设计时才会把此格式提示给模型。普通对话也可由用户从原消息主动提出建议。`overlapModuleIds` 可填写需要一起核对职责的现有模块 ID。

````text
```xiaobai-module-proposal
{"name":"传感器选型","responsibility":"维护测距约束和选型试验","requirement":"识别桌沿并停住","overlapModuleIds":[]}
```
````

## 导入个人外观

在项目工作台的齿轮设置中选择“导入个人外观”，可以修改预填的 JSON 或选择本机文件。预览会显示当下深浅主题的颜色、字体和列表间距。选“应用到本机工作台”后，偏好保存在当前浏览器配置中；设置内可随时恢复内置外观。

```json
{
  "schema": "xiaobai-appearance/1",
  "name": "松墨",
  "light": { "background": "#f2f5ed", "surface": "#fbfcf7", "accent": "#246647" },
  "dark": { "background": "#15201a", "surface": "#1d2b22", "accent": "#9dd2ae" },
  "fontFamily": "Microsoft YaHei",
  "textSize": 16,
  "rowPadding": 10
}
```

`light` 与 `dark` 可分别指定 `background`、`surface`、`item`、`text`、`muted`、`accent`、`line`，使用六位十六进制颜色。省略的字段沿用内置样式。`fontFamily` 使用本机字体，`textSize` 为工作内容正文字号（12–24 像素），`rowPadding` 为列表行的上下留白（4–24 像素）。宿主嵌入的原生编辑器由宿主管理。

## 三态现状总览

### 态 A：已落地且可运行的当前事实

- **服务注册与双协议路由**：默认 `createWorkbenchPlugin()` 注册 **7 个 `kind: 'query'` 服务**（`query`、`catalog`、`workspace`、`library`、`records`、`lifecycle`、`inbox`）；仅当程序显式注入完整 `{read, execute, authorize}` 时注册第 8 个 `kind: 'command'` 服务 `workflow`。`query` 公开浏览器白名单含 **19 项**（v1.0.0 14 项含已接通的 `knowledge.search` + v1.1.0 5 项）。
- 内置 `client/catalog.json` 已随模块注册表同步至 **24 个节点**（`projection_freshness.state = "unknown"`）。`server/protocol/{client,canonicalize}.mjs` 与 `project-package/kernel/bridge/protocol/` 保持原字节一致（SHA-256 分别为 `d0cf581747c0419a860637f465e3a454470b36fadd0c372a7560079c38225ffa` 与 `c364be966c30254fb80f006096099fd6ce8769ec82a5f6aadcdca48916aeed35`）。
- **动态样式与按需读者**：`client/workbench.js:88–124` 在 Shadow DOM 内按模式动态加载样式（8 基础表 + `contained` 下 `pane.css` + 项目模式 11 表 + 9 个 `module-ide/*.css`，最多 29 表）；Pulse 总览通过 `BigInt` 固定水位分页读取最近事件；`records`、`workspace`、`library`、`lifecycle`、`inbox` 均由可信部署注入 reader，未配置时明确返回 `unavailable`。
- **可选部署能力**：支持 `authorizeProjectRead` / `authorizeHookProjectRead` fail-closed 服务级与 hook 级项目读 ACL、`createSidecarWorkbenchDeployment`（v2 Context 默认关闭）、`createLifecycleWorkbenchDeployment`、对话门控工厂与默认关闭的 `installDshRecordCompaction`。

- **当前开放式桌面**。七个视图使用发丝线分栏，模块树行与治理评分行直接排在画布上，具体对话保留分支卡和可操作的轻量节点。[高清图与去框化实测](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#deboxing)
- **桌面快速查找**。在 DSH 项目工作台按 `Ctrl+K` 或 `⌘K`，可按名称、上级路径或版本过滤当前快照里的模块、工作与对话。用方向键选择，按 `Enter` 跳转，按 `Esc` 回到原控件。跳转后用「返回查找前」继续原会话手头的草稿。完整项目目录仍可从搜索面板打开。

- **阅读外观**。设置里可恢复“跟随宿主或系统”，也可手动选浅色、深色。列表密度影响主页入口和模块对话树；在同一浏览器重开后可继续使用上次选定的密度。[桌面交互与验证](../../../kernel-management/executions/20261120-readme-workbench-adoption/README.md)

- **Stage 2.2 桌面**。主页展示可聚焦的空间拓扑，具体对话按分支连接固定依据、核验与采用，样本随选择高亮。Skill 的四维图和耗时对照保留缺项。安装版 DSH 已从原生入口核对四项写入并重读 Store。[截图与实测](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#stage-22-a)

- **Stage 2.1 人类工作闭环**。48px 顶栏保留对象路径和一个当前动作。项目需求条款联动架构节点，模块列出变动与三级对话树。打开对话后左侧阅读与续写，右侧处理对应工作、分支与样本。具备写权限时可原位修订需求、编辑模块、创建绑定对话、确认成果及处理版本偏移。具体对话的执行分支可选用已核验候选，或登记独立冻结分支的重试关系。Skill 与错误界面可编辑、复制复核材料并返回来源。[安装版工作台实测](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/checks/conversation-decisions-installed.json)。[本轮实测与边界](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#stage-21-human)
- **具体工作对话的分支处置**。授权连接通过实时目录读取当前对话和工作的精确方案。人在泳道内选择已通过验证的候选，或选择已经冻结、尚未派发的独立分支登记重试，并填写理由。完成后按 Store 记录显示当前选择与已登记的重试。断线时在同一对话核对原请求的精确历史回执。旧协作配置可由登记的项目管理会话在“人工采用”阶段显式启用采用权限。[执行记录与验证范围](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/docs/conversation-decisions-handoff.md)
- **查询与证据**。相关 Skill 按四字段查询，事件按提交序号与事件序号翻页，切换项目重新协商能力。正式工作流可省略检查引用，并与目录及正文共享固定水位。两端可读取有授权的制品字节，历史水位或超限时保留后端返回的元数据及导出提示。
- **生产资源**。认证资产路由覆盖工作台的静态与动态导入。预览夹具、旧样式目录和未挂载的旧 UI 文件保留在源树中，生产工作台使用自己的资产清单。

### 态 B：局部实现 / 仅夹具 / 待接线

- **单机范围与前端演练边界**：`activeDelivery` 仅在 DSH `{trustedRuntime: true}` 保留；通用工作台 `review-submit` / 恢复草稿等仍为本地演练，真实人审、外部 provider 执行与跨项目多租户隔离仍待独立验收。

### 态 C：远期架构与科研演进锚点

- 对应远期路线中的**上下文管理与压缩机制**（方向 ③：按需 v2 `context.render` 与费用感知原生压缩实证）、**多对话多 Agent 协作拓扑**（方向 ④：跨宿主统一工作面与模块级定向交接）、**新型编程架构**（方向 ⑤：L0/L1 精确协同与组合演进）、**认知画像适配**（方向 ⑥：`profile.view` 可控投影）及**相近语义经验辨析**（方向 ⑦：四维无总分评估与独立复验链）。

## 服务注册与部署边界

所有服务名均带 `kernel.workbench.` 前缀，通过宿主同源 BFF 调用；浏览器不接触 Python、SQLite 路径或第二套 socket。宿主策略必须允许对应插件行的 `services`。

| 服务 | 类型 | 输入契约 | 默认与显式部署边界 |
| --- | --- | --- | --- |
| `query` | `query` | `{query, payload, project_key?, as_of_seq?, page_token?}`（水位为十进制字符串；外层 `page_token` 仅允许 `project.timeline` / `approvals.queue`） | 默认注册。按项目维护私有 `KernelConnection`，受白名单、范围与冻结载荷校验。未配置项目时无可用连接。 |
| `catalog` | `query` | `{}` | 默认注册。返回包内 `catalog.json`（24 个节点）、当前可见项目、能力标志及接口版本 `1.6.0`。 |
| `workspace` | `query` | `{project_key?}` | 默认注册。仅配置 `readWorkspace` 时返回经 `server/workspace.mjs` 校验的六类有界索引；默认剥离 `activeDelivery`（DSH 传 `{trustedRuntime:true}` 保留）；未配置返 `unavailable`。 |
| `library` | `query` | `{project_key?}` | 默认注册。仅配置 `readLibrary` 时返回带来源路径与 SHA-256 的项目资料；未配置返 `unavailable`，不回落预览快照。 |
| `records` | `query` | 列表 `{project_key?}` 或正文 `{project_key?, id, body:true, expected_digest?}` | 默认注册。仅配置 `readRecords`（如 `createFileRecordsReader`）时读取 L0/L1 Markdown 投影并回报 `changed`；与 DSH 五字段 `project-record` 相互独立。 |
| `lifecycle` | `query` | 过滤 `{project_key?, scope?, conversation_ref?, as_of_seq?}` 或历史 `{project_key?, history:{kind, recordId, beforeSeq?, limit?, scope?, conversationRef?, asOf?}}`（二者互斥） | 默认注册。经 `server/lifecycle-view.mjs` 读取独立宿主 SQLite journal；未配置 `readLifecycle` 返 `unavailable`。 |
| `inbox` | `query` | `{project_key?, cursor?}` | 默认注册。注入 `inbox` 配置与可信 `resolveInboxScope` 后汇总 journal / 内核任务 / 模块交换通知；未配置明确提示。 |
| `workflow` | **`command`** | `{project_key?, action, task_ref, payload?, expected_heads?, idempotency_key?}`（`task_ref` 为 5 字段 pin，CAS `object_ref` 为 4 字段） | **默认不注册**。仅程序显式注入有效 `{read, execute, authorize}` 时注册（JSON 配置绝不启用）；仅允许 `read/freeze/create/send/reconcile`，逐次核对可信 `invocation.actor.id`、授权、当前头、模板与 CAS；独立连接需 `new KernelConnection(config, {workflow:true})`。人审、apply 与 host consume 不走此服务。 |

> BFF 默认业务服务提供查询。`approvals.queue` 的首次读取和分页均只读；底层 host 在启动时可能初始化 Store。

## 公开 `query` 白名单与协议路由

`KernelConnection` 初始化按 `1.1.0 / 1.0.0` 协商；单次受信 v2 `contextRender` 单独协商 `2.0.0`。

- **v1.0.0 公开查询（14 项）**：`project.overview`、`project.timeline`、`project.trace`、`requirements.coverage`、`attempts.compare`、`approvals.queue`、`environment.report`、`archive.status`、`command.receipt`、`operation.status`、`events.read`、`context.resolve`、`dataset.preview`、**`knowledge.search`**（已通过 v1 接通）。
- **v1.1.0 公开查询（5 项）**：`evidence.read`、`capabilities.describe`、`skills.relevant`、`profile.view`（后端另需可信 `profile_root`）、`module.describe`。协商降级至 v1 时拦截 v1.1 请求。
- **仅连接内部路由（未开放给普通浏览器 `query` 的 8 项 v1.1 查询）**：`context.sync`、`records.changed_since`、`records.get`、`module.validate`、`execution.records`、`execution_flow.task_workflow`（走可选 `workflow` 服务）、`supervisor.report`、`supervisor.events`。
- **v2.0.0 条件查询（默认关闭）**：`context.render`，仅在受信侧车/生命周期部署显式开启且 Kernel 配置 `enable_context_render_v2: true` 时按当前水位调用。

## 真实只读连接、多项目与可选 ACL

未配置时仍可查看内置模块目录，真实项目页显示未连接且不回落示例。部署通过环境变量 `PK_WORKBENCH_CONFIG` 指向宿主私有 JSON：

```json
{
  "python": "D:/your-env/Scripts/python.exe",
  "cwd": "D:/your-kernel/project-package/kernel",
  "hostConfig": "D:/your-private-config/host.json",
  "projectId": "your-project"
}
```

多项目部署使用 `{ "projects": [{ "key", "name", "projectId", "storeId", "python", "cwd", "hostConfig" }] }`（均为绝对路径，每项目独立私有子进程连接，浏览器仅持不透明 `project_key`）。`host.json` 遵循 Python `MachineSession` 精确格式（见 [`host-config.example.json`](host-config.example.json)）：

```json
{
  "store_path": "D:/your-data/project.db",
  "project_id": "your-project",
  "store_id": "your-store",
  "principal": "workbench-reader",
  "capabilities": ["project.read"],
  "mode": "production",
  "enable_context_render_v2": false
}
```

仅赋予 `["project.read"]` 时，`capabilities.describe` 对新增写能力报告 `not_authorized`；可信写部署须显式按需授予 `knowledge.write`、`module.register`、`execution_flow.contract.write` 等能力（这仍不赋予人类审批或外部 provider 权限）。

### 工程导入

在需要导入的宿主私有项目条目中增加以下 `projectImport` 配置。工程根 `root` 与运行 Kernel 的 `cwd` 可以是不同目录。项目条目还需提供 `projectId`、`storeId` 和 `hostConfig`。

```json
{
  "projectImport": {
    "root": "D:/source/warehouse",
    "writeActorIds": ["local-maintainer"]
  }
}
```

从工作台选择已登记的项目即可打开工程导入，读取项目自带的 `xiaobai.project.json`，或填写工程内已有清单的相对位置。保存及本机模块登记需要已认证的 Hannes 主体在 `writeActorIds` 中，并通过宿主原生命令确认。`hostConfig` 按此处的 Hannes `MachineSession` 示例配置。省略 `writeActorIds` 时可预览、读原件，并在宿主确认后下载导出的材料包。`authorizeProjectRead` 继续控制项目的可见和读取范围。

把工程文件复制到另一个宿主后，可将副本目录登记为新部署的工程根。工程与模块 ID 由清单读回。本机映射在打开时独立核对，用户确认当前结构后可登记到新 Store。只有工程文件时可以继续读项目和模块原件。已配置并核实本机 Store 时，可看其中的普通模块和工作，并读取精确版本。部署注入的 `readWorkspace` 仍优先用于完整工作面。历史对话能否接续由各自宿主核对。

**可选项目读 ACL**：未配置 ACL 回调时，目录中全部项目属于部署授予该服务的单机范围（不构成多租户隔离）。部署如需按主体过滤，可显式传入：
- `authorizeProjectRead({project, service, invocation})`：在 `query/workspace/library/lifecycle/catalog` 路径前执行，缺可信 `invocation.actor.id`、拒绝或异常均 fail closed。
- `authorizeHookProjectRead({project, service, sessionKey})`：与上项配套用于无 `actor` 的 `HookContext`（基于可信 `sessionKey → principal` 映射授权 Context hook）。

客户端在首次打开、显式刷新、切换项目或会话、恢复可见及收到宿主 `session.projection.subscribe` 通知时读取。已登记项目的模块 IDE 保持可见时，每 60 秒还会单独重读一次工作区，让其他会话产生的回合和待审事项出现在当前页。相同内容沿用已显示的快照。关闭或隐藏工作台、固定历史水位、离开模块 IDE 或失去读取权限都会停止定时读取。在途的工作区请求共用，切换上下文后丢弃迟到响应，临时失败保留上次数据并标旧。

模块工作台的铃铛显示当前读取范围内的后台事项。具有精确工作归属的报错和阻塞可以显示短条，正式技能观察进入列表。共享组件还能显示经受信运行时核验的待审交付；Hannes 默认服务依上表剥离该快照。[三种提醒设计与两端验收](../../../kernel-management/executions/20261127-workbench-attention/README.md)

## 项目记录（L0 / L1，显式部署）

`kernel.workbench.records` 通过部署注入 `createFileRecordsReader({base, roots})`（绝对路径）读取项目架构/需求/计划、模块契约与执行包 README 的元信息与 SHA-256；正文按 `id` 按需读取并检测 `changed`。未声明的 `lifecycle_state` / `projection_state` 保持 `unknown`，未声明 `baseline:` 的 L1 固定标示“项目基线未声明”。reader 拒绝 `..`、越界路径与符号链接，缺口记入 `coverage`。该接口是文档文件投影，不替代 Kernel `records.get` 或 DSH `project-record`。

## 宿主侧车、生命周期、对话门控与可选扩展

配置采集器、处理未结批次或解释“超时升级”时，见 [Hannes 宿主生命周期记录](../../docs/architecture/hannes-lifecycle.md)。

除默认只读导出外，本包提供若干**显式程序装配工厂**（默认关闭，均由可信部署代码传入实际宿主对象，不从浏览器输入或模型参数取身份）：

| 装配入口 | 模块路径 | 职责与核心约束 |
| --- | --- | --- |
| `createSidecarWorkbenchDeployment` | `./server/sidecar-host.mjs` | 只读侧车：显式 `attachSession(actualSessionImpl, projectKey)` 订阅 committed 通知与独立 journal/checkpoint；Context 每会话显式 `setContextEnabled` 开启（支持可选 v2 `resolveContextRequest`，强制 `enable_context_render_v2: true` 与当前水位复核），不注册工具、不包装执行。 |
| `createLifecycleWorkbenchPlugin` / `createLifecycleWorkbenchDeployment` | `./server/lifecycle-host.mjs` / `./server/lifecycle-deployment.mjs` | 宿主 SQLite 生命周期 journal（`createLifecycleStore`）、固定 `lastSeq` 续读原话、`kernel_record_lifecycle` 与原子批写 `kernel_record_lifecycle_batch`（1–100 条）、`before_step` 原话屏障与 `context` 纠偏基线（仅追加 `additionalContext`，不物理重建 KV）。支持成对可选 `renderContext` + `verifyContextCurrent`（v2 状态卡，默认关闭）与可选 `skillObservation`（注册 `kernel_skill_start/finish/correct`，详见[技能成长接入](../../docs/integration/skill-growth.md)）。 |
| `createKernelWorkflowCallbacks` | `./server/workflow-kernel.mjs` | 为可选 `workflow` 命令服务提供 `read/execute/authorize` 适配，仅在 Kernel 声明 `designDraftCapability=true` 且精确匹配时从可信 `resolveDesignDraft` 提供 freeze 表单，超时只读原键回执，对账用独立稳定 key。 |
| `createWorkbenchPlugin({resolvePolicy, authorizeTool, observeResult})` + `createBindingStore` | `./index.mjs` / `./server/bindings.mjs` | 对话门控工厂：沿 `before_step → context → tool_call → tool_result → turn_stopping` 逐次授权，仅 `resolvePolicy` 明确返回 `null` 视为未治理，缺失/损坏/异常均 fail closed；`turn_stopping` 最多提醒一次且不替代内核与 OS 沙箱边界。 |
| `installDshRecordCompaction` + `buildContextCostForecast` | 包主入口 + [`cost-compaction.config.example.json`](cost-compaction.config.example.json) | DSH 按费用自动压缩（默认 `enabled: false`）：基于原生 `BasicCompactionEngine.compactRegion`、离线 SHA-256 校验价格目录与可信 `verifyRecordCoverage` 比较未来请求成本；默认未启用，不代表线上收益或模型质量接受。 |

## 交互收件箱

工作台在看板打开、会话变化或收到宿主投影通知时调用只读 `kernel.workbench.inbox`（入参 `project_key` 与可选 `cursor`）。部署提供 `resolveInboxScope(project, invocation)` 返回可信范围，按需挂载生命周期 journal、`resolveInboxConnection`（内核任务变更）与 `resolveInboxExchange`（`ModelExchangeService.read_notices`）；DSH HTTP `inbox` 另接项目影响源。各来源独立保存续读游标，返回有界摘要、精确引用与缺口状态，合并重复项并保留未接入提示。宿主可复用 `createInboxReader`。[实施与验证](../../../kernel-management/executions/20261028-record-driven-inbox-design/docs/implementation-20261110.md)

## 样式资源、预览与验证

- **实际挂载样式（`client/workbench.js:88–124`）**：Shadow DOM 内按顺序加载 8 个基础表（`style.css → workspace.css → workspace-task.css → cognitive.css → visual-refresh.css → board.css → polish.css → pulse.css`），`contained` 模式加 `pane.css`，DSH 项目模式追加 11 个 `project-*.css` / `workbench-shell.css` 与 9 个 `module-ide/*.css`。`client/styles/**`、`client/views/registry.js`、`client/ui/shell.js` 为未挂载旧残留，保留待独立清理。
- **本地静态预览**（仓库根运行，Python 仅作静态文件服务）：

```powershell
& .venv/Scripts/python.exe -B -m http.server 8768 --bind 127.0.0.1 --directory project-package/extensions/hannes-workbench
```

访问 `http://127.0.0.1:8768/client/preview.html`（支持 `?view=pulse&theme=dark&density=compact` 深链）或 `http://127.0.0.1:8768/client/module-ide/preview.html`。两处可用 `?whale=eating|happy|confused|candidate|panicked` 演练大肥鱼的接入、退出和跳转。预览始终标注示例数据，不触发真实写操作或批准。

- **Hannes 大肥鱼**随 `workbench.panel` 注册。已选项目可通过「接入当前项目」验证读权限和账本水位，再打开工作台。多项目目录可先打开工作台选择项目。收起可保留当前只读工作面，退出会清空本界面的读取状态并返回原生对话。DSH 由自己的宿主注册与回程接口维护会话工具，Hannes 使用既有只读 BFF。

- **导入 Hannes**：在 Hannes「设置 → 插件 → 从来源安装」填写本包目录 `file:` 来源，按宿主审核启用并授予 `services` 权限（不拷贝本机 `node_modules` 或 `.venv`）。若本机有未跟踪的本地 AGH 构建，可选运行只读 `node uncertain/bisai/agh-build/runtime/agnes.mjs package inspect file:./project-package/extensions/hannes-workbench` 核对清单。
- **Node 单元测试**（仓库根运行，隔离临时根目录落在 `.validation-tmp`）：

```powershell
node --test project-package/extensions/hannes-workbench/test/*.test.mjs
```

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| 相关 Skill、事件、能力握手 | 定向回归通过 | 相关查询使用四字段引用；事件固定首读水位翻页。选择项目重新握手，v1 会返回具体的不支持原因。 | Node 服务和 UI 回归 | 原生 Hannes 安装实例验收由宿主负责 |
| 制品字节 | 已接通双宿主适配 | 当前授权、已发布映射与匹配制品库就绪时可返回原始字节，单帧原字节上限 720 KiB | 已认证 DSH 临时 Store 和 Hannes 服务回归 | 部署归档与受信存储由部署方配置 |
| 模块桌面与 DSH 挂载 | 共享客户端回归及 DSH 安装版隔离验收 | 项目、模块、具体对话按对象进入。覆盖五轴、同名隔离、草稿回程、未知写入核对及专项错误出口。私有消息需要有权会话。 | [Stage 2.1 全量测试与截图](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#stage-21-human) | Hannes 原生实例部署和正式治理审批需分别验收 |
| 退役前端资源 | 生产入口已撤下 | 旧 UI 与示例夹具在 DSH 认证服务返回 404 | 生产入口可达资源遍历 | 历史/测试仍引用的源码保留 |
| 真实宿主生产部署、人审、外部 provider 与费用压缩 | 态 B / 态 C（未验收） | 历史单机隔离 Host 仅覆盖 ScriptedProvider / 人工 HookPort 刺激；多租户逐用户 ACL 与生产人审未接线 | 见[历史变更索引](../../docs/architecture/history-changelog.md)各原执行包 | 真实目标 Hannes/DSH 实例安装、可信 reader、人审入口与生产资格独立验收（owner：宿主部署 + K-DELIVERY） |
