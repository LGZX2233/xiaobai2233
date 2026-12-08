# xiaobai 的 DSH 集成

`dsh-kernel-frontend`（版本 `0.52.0`）是构建在可独立运行的 `project-kernel 0.52.0`（Python ≥3.12）外层的**可选宿主适配层**。内核本身不绑定任何特定 Agent 宿主，原生提供 Python 受信工厂、stdio JSONL CLI、官方 MCP stdio 桥、独立运维 CLI 与无状态 Node 协议桥；DSH 是首个完整工作台宿主适配方向。使用项目 skill 可从[项目入口](../../../README.md)选择适用方法。

本包包含两套独立装配的宿主入口：
1. **DSH Web 工作台与受管原生工具**：`workbench/index.mjs`、`native-tools.mjs` 与 `panel/*.py`，复用共享前端[工作台包](../hannes-workbench/README.md)。
2. **独立 Cordis 审批桥**：包根 `index.mjs` 与随附 [frontend_helper.py](./frontend_helper.py)，仅负责隔离 test Store 的 `approve` / 可选 `verify` 工具。

## 在正式版 DSH Desktop 导入

保留完整的 xiaobai checkout。首次打开 DeepSeek Harness Desktop 初始化 `desktop` profile，然后完全退出。从仓库根目录运行：

```powershell
& .\project-package\extensions\dsh-kernel-frontend\install-dsh-plugin.ps1
```

安装器查找正式版随附的 `dsh.cmd`，准备 Python 3.12+ 和 `project-kernel[mcp]`，再通过 DSH 的插件管理器添加本地目录。便携安装可加 `-DshCommand D:/dsh/resources/runtime/cli/bin/dsh.cmd` 指定入口。脚本验证链接和启用项，重复运行会确认已有登记。现有 `.venv` 可用时直接复用，缺少运行环境时在宿主数据根下准备 `runtime`。

再打开 DSH，在设置的插件管理器确认 `@project-kernel/dsh-kernel-frontend` 已启用。进入一个本地工作区的原生会话，从左栏底部的「项目」或右栏的 xiaobai 工作台入口开始。原生工具和工作台共用 `~/.dsh/xiaobai-data`，显式设置 `DSH_HOME` 时使用对应数据根下的 `xiaobai-data`。独立审批桥可按下文另行配置。

DSH 已打开时，可运行安装脚本加 `-PrepareOnly`，再到设置的插件管理器「添加插件」粘贴脚本显示的 `link:` 路径。链接会跟随当前 checkout，保留旁边的 Hannes 共享客户端和提供 Python 服务的内核源码。需要使用其他已配置的 Python 时，在 DSH 进程环境中设置 `XIAOBAI_DSH_PYTHON` 为该解释器的绝对路径。

## 在工作台里继续对话

在 xiaobai 工作台首页点「项目对话」，直接在 DSH 原生输入框里描述遇到的事。比如“我们交接东西的时候经常漏项，能帮我理一理吗？”助手可以先追问缺的是哪类信息。出现需求变更建议时，可以在原会话查看依据版本、变更的条款、行动安排与假设。归档能对上这轮发言时，还可展开用户原话。批准后可以接着聊天。已有发言的两个项目在切换和刷新后各自恢复了历史与未发草稿。首次发言前切回项目的单独验证见中文输入记录。[安装版双项目回执](../../../kernel-management/executions/20261202-project-critique/frontend-current/unified/native-embed-status.md) · [中文输入与草稿](../../../kernel-management/executions/20261202-project-critique/frontend-current/unified/native-input-method/README.md)

要继续已有模块或工作的会话，从对应模块或工作打开关联会话，也可使用「接入原生对话」。独立打开的目标会话在工作台内使用 DSH 自带的聊天记录和输入组件，发送、快捷键和会话草稿由宿主管理。对于主区已经打开的同一模块或工作会话，页内输入框直接调用原生会话接口。需要更多空间时，用 DSH 页签栏的全屏按钮让工作台占满主区。

在一项工作里写回复时，其他工作的待审批快照、回合报错或阻塞会显示在工具栏下方。点提醒可以核对来源，再点「返回原页」继续写。右上角的铃铛可查看当前已读范围内的待办和正式技能使用记录。初次打开已有的事项、正常停止的回合都不会打断输入。[安装宿主实拍](../../../kernel-management/executions/20261127-workbench-attention/installed-attention.png)

切换会话再返回，可以接着写各自的草稿。页内接口模式的草稿保存在当前页面内，发送遇到断线时可从原会话刷新历史核对。[正式版实拍与验证](../../../kernel-management/executions/20261127-inline-conversation/README.md)

## 三态现状总览

### 态 A：已落地且可运行的当前事实

- **独立内核与可选宿主分离**：`workbench/index.mjs` 在 `enabled: true` 后挂载同源认证 HTTP 路由，经 `panel/*.py` 直接调用已安装的 `project_kernel` 应用服务；`native-tools.mjs` 从独立 Python MCP 宿主拉取项目工具目录；独立 `index.mjs` 经固定 argv 长驻 JSONL helper 对接审批。
- **轻重分流与 Slice 1 连续工作**：支持普通工作轻路径（`create-work`、Slice 1B 单/双面 CAS `patch-business-module`、Slice 1C 建会预留/认领/绑定/独立打开 `reserved → dispatched → native_known / unknown → bound`、`confirm-work-result`、`end-work`）、仅设计轻收尾（v1.1 `task.complete_scoped`）以及显式建正式根与组合封包（`prepare-formal-work`、`discard-formal-preparation`、`create-formal-root`、`seal-combination-package`、`propose-combination`）。
- **开放式工作台**。DSH 从认证资源路由加载共享客户端；本轮在安装版从原生项目进入具名对话核对四项持久化操作。[当前验证记录](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#deboxing)

- **Stage 2.2 安装版回归**。从原生项目进入具体对话，关联回合、确认成果、打回重试和采用方案均已重新打开隔离 Store 核对。治理页返回时保留对话草稿与选区。[原生对话回执](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/checks/stage22-installed-decisions.json) · [治理回程回执](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/checks/stage22-installed-desktop.json)

- **L0/L1 桌面读取**。项目、模块、工作通过分页面、五字段精确记录和固定水位的正式工作流按需展开。项目级和模块级治理面共享真实记录来源与权限。

### 态 B：局部实现 / 仅夹具 / 待接线

- **受管审批配置。** 项目登记生成 `dsh-test-review-operator` 与单项 `approval.decide`；helper 校验隔离 Store、测试模式和主体，对旧版受管配置按精确形状兼容并将实际会话权限收窄为单项。[配置生成](project_registration.py) · [helper 校验](frontend_helper.py)
- **桌面工作区**。通过原生项目目录进入，按项目、模块和具体对话钻取。DSH 依据连接权限提供原位写入；执行前保留操作引用，回读时核对项目、Store 和对象。安装版隔离项目验证了需求发布、采用预存拆分草案、模块编辑、工作创建与对话绑定、结束工作。安装版另验具体工作对话中的人工采用、打回重试、关联已结束原生回合与确认成果。会话成员和管理权限限定可读、可写范围。[四项 Store 回执](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/checks/conversation-decisions-installed.json)。[本轮实测与边界](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#stage-21-human)
- **固定工作流水位**。阶段二生产客户端省略缺失检查引用并传递 `asOf`，认证 HTTP 回归确认成功应答；显式传入无效 `check=null` 仍返回 400。[阶段二实测](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md)
- **`project-record` 白名单与学习翻页缺口**：`project-record` 仅开放业务与组合白名单对象，不接受 checker 回执、环境探测、学习送达、原生建会意图、尝试或集成输入清单（各自走专用查询）；`GET /learning` 返回 `has_more` 但尚未提供续页游标；双亲封包 `parentPackageRefs` 的后端与 Studio 回读已通，浏览器尚无收集双亲包的提交表单；`capabilities.send` 与组合 `capabilities.deploy` 在当前宿主为 `unavailable`。

### 态 C：远期架构与科研演进锚点

- 对应远期路线中的**多对话多 Agent 协作拓扑**（方向 ④：独立模块对话、跨组交付项与真实宿主定向送达回执）、**新型编程架构**（方向 ⑤：L0/L1 物理分库与模块级 ACL）、**上下文管理**（方向 ③：跨水位一致投影与预算控制）、**认知画像与宿主保真**（方向 ⑥）及**相近语义经验辨析**（方向 ⑦：独立核验归因与全量学习翻页）。设计规格见 [R2 设计总览](../../docs/architecture/design-review-20261116/README.md) 与 [模块工作台设计](../../docs/architecture/module-ide-design/README.md)。

## DSH Web 工作台

[工作台适配器](./workbench/)装载共享的[项目工作台](../hannes-workbench/README.md)。先在 DSH 添加工作区并选定目录，再打开左侧栏底部的「项目」：选择「建立项目」登记当前工作区并打开新项目会话（原会话留在 DSH 历史），或点「打开项目工作台」「查看工作区成果」。右栏「＋」也可打开工作台并恢复同会话内的工作位置。

桌面从项目弹窗打开已登记项目或成果时工作台默认占满工作区，可通过标题栏在全屏与对话分栏间切换并拖动分栏宽度；窄窗沿用 DSH 全屏返回按钮。[工作区实施与实测](../../../kernel-management/executions/20261118-kernel-workspace-redesign/project-implementation.md) · [安装版布局检查](../../../kernel-management/executions/20261115-project-journey-pilot/designs/journey-comparison/flows/installed-dsh/attempts/wider-project-workspace/README.md)

在部署中为 `native-tools.mjs` 和 `workbench/index.mjs` 配置同一绝对 `projectDataRoot`（工作区以外的宿主受控目录）即可启用「建立项目」。登记时自动创建身份 SQLite、独立项目 Store 和受管配置；之后按原目录开启任意新会话均可找回项目。既有单项目 `projectRoot` / `workspaceRoot` + `kernelConfigPath` 仍受支持，精确匹配时优先打开预配置项目。受管配置由宿主核对完整性，手工修改能力会导致核对失败。[实施与回归](../../../kernel-management/executions/20261115-project-journey-pilot/designs/journey-comparison/flows/installed-dsh/attempts/durable-project-registration/README.md)

工作台所有 HTTP 入口先经 DSH `connection.requestRejection` 与方法校验，携带同源浏览器凭据；数据路由按持久会话真实目录解析项目（区分已登记、显式旧配置、未绑定 404、暂不可核对 503）。首次打开、显式刷新和回合结束触发投影读取，无后台轮询。HTML 成果支持在侧栏预览或下载到本机打开，更新前先导出记录。[成果实施与证据](../../../kernel-management/executions/20261115-project-journey-pilot/designs/journey-comparison/flows/installed-dsh/attempts/lightweight-project-results/README.md) · [安装版下载复验](../../../kernel-management/executions/20261115-project-journey-pilot/designs/journey-comparison/flows/installed-dsh/attempts/first-use-project-connection/README.md#html-成果的预览与使用)

工作台选中会话后，按真实会话 ID 借用 DSH 的会话读面，读取人类发言与已入历史的助手正文，可以继续加载旧轮次。回复交给该会话的原生队列。若宿主断线且未回送确认，同一浏览器标签保留请求编号，等待原会话历史出现该编号后恢复发送。会话在项目外、是委派子会话、未能核对身份或宿主连接不支持发送时，工作台显示相应状态。[实现与验证记录](../../../kernel-management/executions/20261127-inline-conversation/README.md)

### HTTP 路由契约

| HTTP 入口 | 装配条件与输入/输出边界 |
| --- | --- |
| `GET /project-kernel/workbench/assets/<asset>` | `enabled: true` 即挂载。按清单读取共享客户端 JS、CSS 和桌宠 PNG，校验实际路径。 |
| `GET /project-kernel/workbench/whale-session.js` | 原生聊天用同源认证加载桌宠的会话适配器。 |
| `GET /project-kernel/workbench/native-conversation.js` | 工作台原生会话适配器，复用 DSH 客户端会话读取、订阅和队列接口。 |
| `GET /project-kernel/workbench/native-conversation-scope` | 接收 `session,target,projectId,storeId`，核对两端存续会话的项目、Store 与真实目录。显式旧部署从服务端配置核对项目身份，可省略 `projectId,storeId`。 |
| `GET /project-kernel/workbench/read` | `operation` 必填。除 `project` 外均需合法 `session`。 |
| `POST /project-kernel/workbench/session-mode` | `{session,cwd,attached,projectId,storeId}`。对当前普通原生会话接入或退出，按实际工作目录核对身份。首次接入未登记目录时传空项目与 Store 标识，默认关闭经验采集。退出保留账本和其他会话，重开后沿用该会话的选择。 |
| `POST /project-kernel/workbench/register` | 登记功能启用时注册。JSON `{session, learningEnabled?}`，按真实目录登记并返回连接投影；已有登记学习选项冲突返回 409。 |
| `POST /project-kernel/workbench/collaboration` | 登记功能启用时注册。JSON `{session}`，为已登记项目启用受管协作，返回 `collaboration.{state,can_enable,reason,qualification,testApproval}`（资格固定 `test_directory_only`）。 |
| `POST /project-kernel/workbench/membership-operator` | 由已获本机浏览器授权的操作员，为旧登记项目显式登记一个管理根会话。JSON `{session,projectId,storeId}`。重复登记同一会话返回原结果，另一会话返回 `409 OPERATOR_ALREADY_ENROLLED`。 |
| `GET` / `POST /project-kernel/workbench/learning` | 登记功能启用时注册。GET 需 `project.read` 返回经验页（含 `deliveries/experiences/policy/can_review/has_more`）；POST 需叠加 `knowledge.write` 提交受限审阅动作（≤8192 B），回复核对 `project_id/store_id`。 |
| `POST /project-kernel/workbench/continuity` | 登记功能启用时注册。常规载荷 `{session,action,projectId,storeId,input,key}`（≤64 KiB），另有直接动作与操作管理（见下表）。 |
| `GET /project-kernel/snapshot` | 独立旧面板入口（`panel/index.mjs` + `panel/snapshot.py`），单独启用，按 `session` 与目录返回只读快照。 |

<a id="read-17-项操作与-project-directory1"></a>

#### `/read` 操作与 `project-directory/1`

| `operation` | 参数、响应与边界 |
| --- | --- |
| `project` / `connection` | `project` 无需 `session`，返回连接选择状态；`connection` 按会话返回 `status,cwd,project,projectIdentity,toolsStatus,toolsDiagnostic,outlineStatus,collaboration,canRegister` 中适用字段。 |
| `whale-status` | 返回当前项目与 Store 的标识及桌宠所需的水位、模块和待处理信号。切换会话、打开气泡、工作台写入或恢复可见时刷新。 |
| `management-session` | 重新核对已登记项目、Store、目录和宿主管理会话后返回项目内办理目标。工作台可从「设置 → 项目权限」显式打开该会话；模块任期另由已授权角色按需授予。 |
| `catalog` | 返回 `modules,projects,workflow,inbox`；DSH 侧 `workflow:true` 仅宣告只读入口，浏览器写调用由客户端拒绝。 |
| `workspace` | `panel/workspace.py` 以只读事务与 `project.read` 返回 `{status:"available",data}`（显式 `{trustedRuntime:true}` 保留受管 `activeDelivery`），校验共享 workspace Schema、`projectContinuity` 与外层一致并附 `hostResults`。`versions/backups` 为空，业务版本在 `projectContinuity.versions`。 |
| `inbox` | 可选 `cursor`，由现有项目影响源组装收件箱（`after/asOfSeq/limit` → `after/as_of_seq/limit`）。 |
| `results` / `work-sources` | 可选宿主成果 `cursor`；返回宿主持久回合投影，`work-sources` 开启 `includeDialogue` 附带来源回合对话材料。 |
| `project-directory` | 提供模块/工作/关系、上下文、会话、成员和协作目录。正式工作分页支持 `work-branches/work-attempts/work-candidates/work-checks/module-packages/work-check-items`，工作与后续页固定同一项目、Store、水位和过滤条件。管理目录按会话授权，私有问答受成员及寻址约束。[目录协议](../../docs/integration/workbench-directory.md) |
| `project-record` | `ref` 为一次 URL 编码的五字段 pin（含 64 位小写 hex `digest`），返回 `project-continuity-record/1`（含相对于本次读取水位的 `current`）。白名单覆盖业务需求/导入/草稿、业务模块定义与展示、项目文档、已发布语义记录、工作及发送意图、正式准备/绑定、原生绑定、来源、成果确认、业务影响处置，以及模块包/组合候选/锁/决定/旧采用；**不接受** checker 回执、环境探测、学习送达、原生建会意图、尝试或集成输入清单。 |
| `workflow` | 必传五字段 task 引用和可选 checker 引用及 `asOf`。缺省检查时省略 `check`。响应 `workbench-workflow/1` 提供 forms、branches 和 executionEvidence。 |
| `evidence` / `profile-view` / `context-render` | 按制品库授权读取证据或历史元数据。画像及上下文需受信配置，后者校验工作、任务版本和水位，预算 1–1200 tokens。 |
| `error-library` / `skill-library` | 从登记项目工作区读取错误档案及项目/共享 Skill 名册与来源。 |
| `maintenance-document` | 按 `node` 读取当前本体检出中已登记节点的设计文档，如 `K-STORAGE`。自助登记项目的根目录与插件的仓库根相同时，首页从 `workspace.data.maintenanceArchitecture` 取得当前架构树和直接依赖，点选后读取正文。 |

#### `/continuity` 写动作与 Slice 1B / 1C

普通工作台操作经 `panel/continuity.py` 和 `WorkbenchOperations` 登记、认领与恢复回执。正式准备与建根另需 test 配置与 `design.write`。模块协作使用独立的操作授权与回执范围。

- **操作管理**（省略 `key` 的登记/列表，及带原 `key` 的状态/确认/取消）：`operation-register`、`operation-list`、`operation-status`、`operation-acknowledge`、`operation-cancel`。
- **直接动作**：`decide-impact`（`{source,basis,disposition,reason}`）与 `attach-result`（HTTP `{task,sourceSession,endSeq}`，经宿主验证回合后转 `link_project_result`）。内部另用 `read-work-sessions` 在结束工作前核对宿主活动。
- **业务与组合 `projectActions` 白名单**：
  - 项目说明与文档：`publish-basis`、`save-basis-intake`、`save-basis-draft`、`save-project-document`、`decide-business-impact`。
  - 业务模块与 Slice 1B：`save-business-module`、`patch-business-module`（按定义 `expectedModuleRef` 与展示 `expectedPresentationRef` 双面 CAS 局部编辑，新增父项/依赖分别校验 `targetPresentationRef` / `targetModuleRefs`）、`rebase-business-module`。
  - 工作与正式任务：`create-work`、`attach-work-source`、`confirm-work-result`、`end-work`、`prepare-formal-work`、`discard-formal-preparation`、`create-formal-root`。
  - Slice 1C 工作建会与绑定解耦：`reserve-work-conversation`、`claim-work-conversation`、`cancel-work-conversation`（仅 `reserved` 可取消）、`record-work-conversation-native`、`bind-work-conversation`。持久阶段为 `reserved → dispatched → native_known / unknown → bound`（有效预留与已绑定合计上限 24）；首次成功认领可附 `dispatchGranted: true` 与确定的 `nativeSessionId`，已绑定会话的打开独立重试且打开不等于发送。
  - 组合封包与提案：`seal-combination-package`（支持可选双亲 `parentPackageRefs`）、`propose-combination`。

模块对话可从空模块开始。`prepare-module-conversation` 固定名称、用途、模块和可选工作，`claim-module-conversation` 一次性授权原生建会，`link-module-conversation` 绑定宿主已核对的会话。`module-conversation-intent` 按原意图找回当前阶段及已派发的目标会话 ID。浏览器的模块成员管理、模块对话建会与回执恢复归项目已登记的管理根会话，项目控制目录保留该会话的身份。首次项目登记保存管理会话，旧项目可通过单独的 `membership-operator` 路由登记一次。

`share-context-packet` 按顺序固定主张、例外、异议与未知条目。条目可用可共享的记录 pin，或用同一发件会话经宿主验证的事件序号、全文摘要和 UTF-8 字节范围定位原句。认领和答复使用问题的精确版本。原操作可回查同一回执与 `pins`。撤回后旧水位与旧 pin 仍校验当前权限。问答与撤回提交持久投递意图，成员可按收件对象查询。宿主派送与消费在缺少观察时保留 `unknown`。

### 原生工具装配（`native-tools.mjs`）

本节描述工作树版。留存的 v0.50.0 Windows 候选包对 `decisionRouting` 报配置无效，配套 Python MCP 也缺少范围化启动参数。两版清单都标 0.50.0。核对环境时先看实际加载的原生入口和 Python MCP 的 `--help`，再检查动态登记项目的配置与会话工具清单。[版本比对与安装宿主回执](../../../kernel-management/executions/20261127-module-doc-consolidation/README.md#版本与新增优化核对)

已登记项目如有受信的 Lifecycle Skill 观察账本，可在工作台插件的服务端 `config.skillObservationSources` 中登记源。每条配置包含 `projectId`、`storeId`、`journalPath`（绝对路径）、`sourceId`、`projectKey`、`importerPrincipal` 及可选 `sessionKeys`（DSH 会话 ID 到原账本会话键）。这些标识与部署的 [LifecycleSkillBridge 导入配置](../../docs/integration/skill-growth.md#宿主观察与语义导入)一致。工作台核对当前注册项目、Store、会话、导入者和原始日志，再展示有授权的已导入观察及四维证据。会话未配置映射时只读项目公开观察。机器观察评分、独立评估及人工正式资格分别核对。

已登记项目的活动根会话通过 `collaborate` 读取定向资料包、原生会话问答和成员自己的任期，并办理问答和封包前交付项。工具从 DSH 当前活动代理绑定解析真实会话。先用 `operation-register` 登记 `{action,input}`，再提交原 `key` 和相同业务输入，失联后使用 `operation-status`。工具的 `input_json` 是业务输入的 JSON 字符串。`read-directory` 接受 `kind` 与对应的 `moduleId`、`conversationId` 或 `workId`，`read-record` 接受精确 pin。

`native-tools.mjs` 按绑定项目从独立 Python MCP 宿主读取工具目录并注册，短名集合为 `discover`、`query`、`command`、`sync`、`pull`、`commit`、`deployment`、`capture`、`context`、`prepare`、`snapshot`、`impact`、`integrate`（单项目实际可用子集取自目录、角色与配置）。

已登记项目的普通根会话在启动内核时选择 `ordinary`，DSH 直接挂载 `handoffread`、`handoffwrite`（对应 MCP 的 `handoff_read`、`handoff_write`），不再挂载或提示 `discover/query/command`。旧登记数据无需重写。显式启用受管协作且宿主就绪后，新会话仍使用正式工具；静态配置接入不变。本地实际 stdio 回归覆盖重启后交接、跨项目隔离、正式建任务和学习策略撤销；不代表已发布到用户安装版。

开启可选 `decisionRouting`（默认 `false`，见 [native-decision-routing.mjs](./native-decision-routing.mjs) 与 [native-transport.mjs](./native-transport.mjs)）后，已登记协作会话亦从 `--scoped-ordinary` 轻量面起步并挂载 `designgate`：常规跨文件落实保持 `light` 零升级；遇缺失或冲突契约时按三要素通过 `--scoped-design` 局部切入设计、最多 2 轮有界 `@module` 黑板对齐（`respond_board`），落定后绑定 `decision_ref` 与 `module_slices` 退回轻执行（`settle_design`）；`pwsh`/沙箱环境受阻通过 `report_verification_block` 隔离并禁止派生 `subagent` 空转（`subagent_retry_forbidden: true`）。

已登记会话单独注册 `outline`（`read` 取材料、`save` 存候选；需兼容旧客户端时在部署配置设 `outlineName: legacy` 后开新会话注册 `kernel_project_outline`）。日常学习工具 `learn` 与经验召回由 `native-experience.mjs` 独立装配；`native-review.mjs` 与 `native-activation.mjs` 分别处理受管设计的宿主确认与已接受派发后的受信分支启动，完成与回执语义仍归内核，超时与断连保持 `unknown` 并沿原回执恢复。[工具名与兼容细节](../../../kernel-management/executions/20261118-xiaobai-naming/tool-names.md)

### 项目经验送达试验

已登记项目可在受信 `native-tools.mjs` 配置中提供 `experienceRecall`（默认省略）：每个 `entries` 项绑定 `storeId`、含 `digest` 的精确知识 `ref`、`phrases` 和可选 `platform`。匹配的项目根会话在新用户目标前有界读取当前原记录、适用条件与来源（默认等待 600 ms，上下文预算 2,048 UTF-8 字节），不相关跳过、缺数据继续对话；撤回从下次读取生效，DSH 历史保留原始送达证据。[范围与真实宿主结果](../../../kernel-management/executions/20261115-project-journey-pilot/designs/journey-comparison/flows/installed-dsh/attempts/project-experience-reuse/README.md)

## 独立审批桥：模型能调用的两个工具

以下两项工具**仅属于包根 `index.mjs` 导出的独立 Cordis 审批桥插件**（默认关闭），复用 DSH 既有的 `ctx.approval.request → approval/request → ApprovalPanel 按钮 → approval/decided`，不接管工作台或交付执行。

| 工具 | 唯一模型参数 | 宿主行为 |
| --- | --- | --- |
| `approve` | `{ "approval_id": "现有请求ID" }` | helper 准备并固定 exact 快照；将完整中文 `display_text` 原样送入审批面板；仅在本次 `allowed-once` 与实时 audit pair 一致且未取消时提交决定。 |
| `verify` | `{ "candidate_ref": { "完整exact引用": "由Kernel定义" } }` | 将候选引用交给外部 helper 的固定 `verify` 操作；checker 路径与范围仅来自可信部署配置。示例 overlay 设 `verificationEnabled: false` 关闭此工具。 |

`actor`、`proof`、`decision`、session/call、脚本路径和授权参数均不在模型入参中，额外字段在执行前拒绝。拒绝、取消、无答复、通道不可用、未知 outcome、缺失/不一致/重复 audit 均不提交决定；helper 失败、超时或退出绝不自动重试或重放，结果不明保留 `unknown`。

## 正规加载方式

包根导出标准 Cordis function module（`name`、`inject`、`apply`），通过 `ctx.tools.register` 注册原始 JSON Schema `ToolDefinition`，仅依赖 Node 内置模块，无需修改或复制 DSH 源码。

复制 [cordis.patch.example.yml](./cordis.patch.example.yml) 并核对文件 URL 与绝对路径，确保 Python 可导入当前 `project_kernel`。新建独立审批桥配置使用隔离 Store 和单独的 test 审批配置，主体使用 `dsh-test-review-*` 前缀，能力精确为 `["approval.decide"]`：

```json
{
  "store_path": "D:/absolute/path/to/isolated-test-store.sqlite",
  "project_id": "test-project",
  "store_id": "test-store",
  "principal": "dsh-test-review-operator",
  "mode": "test",
  "capabilities": ["approval.decide"]
}
```

核对后同时设 `disabled: false` 与 `config.enabled: true`（未知字段、相对路径或无效路径在加载期直接失败）。兼容旧客户端或外部 helper 时可设 `toolNames: legacy`（helper JSON 同步设 `"tool_names": "legacy"`）注册 `kernel_delivery_approval` / `kernel_verify_candidate`。

启动 overlay 参考命令：

```powershell
& 'D:/dsh/resources/runtime/cli/bin/dsh.cmd' --profile web --patch 'D:/absolute/path/to/reviewed-kernel-frontend.patch.yml'
```

DSH 审批服务 audit 仅记录 outcome 而非 answerer 身份，因此插件本身无法从 `allowed-once` 证明来自特定真人；实际部署需核对 answerer composition 并保留真实前端观察证据。父 DSH 只读核对依据：`docs/user/develop/basic/{index,tool}.md`、`docs/subsystems/approval.md`、`packages/interaction/user-approval/src/index.ts`、`packages/client/ui-approval/src/client/ApprovalPanel.tsx`。

## 可信 helper 协议

宿主按审核配置以固定 argv 启动单一长驻子进程（无 shell）：

```text
<pythonExecutable> -B <helperPath> --host-jsonl --config <trustedConfigPath>
```

- 首行 stdin：`{"operation":"bootstrap","protocol":"dsh-kernel-frontend/v1","host_auth":"宿主内存随机64hex"}`；首行 stdout 应答 `{"request_id":"bootstrap","ok":true,"result":{"ready":true}}`。`host_auth` 不入 argv、环境变量、磁盘或工具输出，stderr 不转发，含 auth 的输出会被扣留或遮蔽。
- `prepare` 请求携带 `approval_id`、`session_id`、`call_id`，返回非空 `challenge_id`、`shown_digest`、`snapshot_digest`、`display_text`；challenge 仅驻留该进程内存，退出后不可重放。
- `decide` 仅在前端返回 `allowed-once` 且匹配实时 `session/event` 的 `asked_seq` / `decided_seq` / `request_id` / `tool_name` / `call_id` 后发送，提交前再次复核快照摘要。
- `verify` 传递 `{operation:"verify",candidate_ref:{...},session_id:"actual",call_id:"actual"}`。
- 正常响应 `{request_id,ok:true,result}`，失败响应 `{request_id,ok:false,error:{code,message}}`；stale、`unknown`、越权和未提交必须返回 `ok:false`。随机 `host_auth` 不提供同账号恶意代码间的 OS 隔离。

## 当前验证

从仓库根运行审批桥定向测试与 DSH 扩展全量 Node 回归：

```powershell
node --test project-package/extensions/dsh-kernel-frontend/test/host.test.mjs project-package/extensions/dsh-kernel-frontend/test/bridge.test.mjs
node --test project-package/extensions/dsh-kernel-frontend/test/*.test.mjs
```

2026-11-23 工作树回归实测：`dsh-kernel-frontend` 全量 Node 测试 **`72 pass / 0 fail`**（`317660.95ms`，含 `decision-routing.test.mjs` 真实 MCP 三向转换与阻塞隔离、91 份认证生产资源、工作台连续性与独立审批桥）；同批对账中 `hannes-workbench` **`565 pass / 0 fail`**、`bridge` **`21 pass / 0 fail`**、Kernel 全量 `pytest` **`1970 passed / 0 failed / 1 skipped`**（详见[工作树回归回执](../../../kernel-management/executions/20261120-v5-video-and-p0-validation-plan/checks/decision-routing-and-long-task-20261121/worktree-regression-20261123.json)）。用户安装态与真实模型生产发布仍待各自独立验收（`release_approved=false`）。

历史模拟服务、Node→Python 进程与工作台回归证据见[审批续作](../../../kernel-management/executions/20261107-dsh-frontend-user-flow/docs/approval-continuation-20261110.md)与[历史变更索引](../../docs/architecture/history-changelog.md)。

## 边界与待验项

| 对象或入口 | 当前状态 | 生效条件或缺口 | 现有证据范围 | 下一验收判据及 owner |
| --- | --- | --- | --- | --- |
| 受管审批配置 | 已核对生成器与 helper 的兼容分支 | 新受管配置只授予 `approval.decide`，旧格式只接受指定主体及既有能力对 | [配置生成](project_registration.py) · [校验实现](frontend_helper.py) | 目标部署仍按其隔离配置与真实批准回执核对 |
| `GET /read?operation=workflow` | 已认证 HTTP 回归通过 | 缺省检查返回 200，无效空检查返回 400，错误摘要拒绝。工作流与目录固定同一水位。 | [阶段二验收](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md) | 按新部署重复服务与安装实例验收 |
| `GET /read?operation=project-record` 白名单 | 态 A（有明确边界） | 仅开放业务与组合白名单对象；checker 回执、环境报告、学习送达、建会意图、尝试与集成清单须走专用入口 | 源码核对与目录回归 | 补齐尝试/集成清单的专用只读下钻与双亲封包前端表单（owner：DSH 适配 + Studio/IDE） |
| `GET/POST /learning` 分页与 `capabilities.send/deploy` | 态 B（局部实现） | `learning` 返回 `has_more` 但无续页游标；DSH 当前未开放原生定向发送 `send` 与组合外部 `deploy` | 2026-11-19 源码核对 | 补齐学习游标、定向送达/回合消费回执与独立部署入口（owner：K-KNOWLEDGE + K-ORCHESTRATION + DSH 适配） |
| 独立 Cordis 审批桥（`index.mjs` + `frontend_helper.py`） | 态 A（隔离 test）/ 态 B（生产未验） | 仅支持 `mode:"test"` 隔离 Store；DSH audit 不含真人身份，需人工核对 answerer composition | Node 单测与临时 Store 进程测试（2026-11-10） | 在已安装 DSH 验证真实插件加载、Web 审批按钮、真人身份与生产资格（owner：DSH 适配 + K-DELIVERY） |
| DSH Web 工作台 | 安装版 DSH + Edge 隔离验收 | 需 `enabled: true` 与 `projectDataRoot`。从原生目录打开项目，授权建会、三个专项回程及版本决定均有实机回读。共享资产从认证入口加载。 | [Stage 2.1 回执与测试](../../../kernel-management/executions/20261119-backend-repair-and-desktop-ide/README.md#stage-21-human) | 真实模型运行、生产身份与发布须由宿主另验 |
