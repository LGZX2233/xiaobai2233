# 模块 IDE 示例夹具说明（fixtures.md）

**本目录三个文件只服务前端设计与人工核对，不接产品运行时。** `fixtures.js` 返回纯数据对象，`fixtures-gallery.html` 是自包含说明页，本文件记录覆盖范围、未知项、字段映射与前端 VM 消费方式。所有业务名、对象 ID、摘要和宿主会话 ID 均为虚构；摘要只用于演示五字段引用形状，不是真实内容哈希。页面醒目标注「示例数据」，不得当作真实 Store、批准、送达、采用或外部效果。

## 1. 运行与核对

- 直接用本机浏览器打开同目录 `fixtures-gallery.html`；页面以经典 `<script src>` 加载 `fixtures.js`，不依赖产品代码、不加载外部资源、不发网络请求。
- Node 侧：`fixtures.js` 在 `type:module` 包内是经典脚本，动态 `import()` 后取 `globalThis.createIdeFixture()`（已在验证脚本中使用）。
- `createIdeFixture()` 每次返回全新 JSON 深拷贝，`meta.deterministic` 为 `true`；两次创建序列化完全一致。
- 人工核对建议按说明页序号走：项目 → 模块树 → 工作 → 对话 → 执行状态层级 → 版本 → 错误与技能 → 待我处理 → 覆盖与未知。

## 2. 规模

| 对象 | 数量 | 说明 |
| --- | ---: | --- |
| 业务模块 | 9 | 两层（项目资料 → 资料复核/资料整理；规则与口径 → 来源规则等），含两个「资料复核」同名模块、空模块、归档模块 |
| 模块关系 | 9 | 每条含方向（依赖/被依赖）与依据模块定义版本 |
| 工作 | 6 | 分布 3 个模块；两个同名「REF-07 复核」；跨组主责+历史贡献；2 项有正式任务、4 项无 |
| 对话 | 7 | 长期讨论、按工作讨论、复验、跨组请求、归档组同名讨论、空会话绑定 |
| 可见回合 | 14 | 每回合含请求文本、引用原句（主张/例外/未决异议）与宿主终态 |
| 正式执行 | 2 | 覆盖候选/检查/采用/人工决定/外部效果五层事实 |
| 待我处理 | 4 | 每项含等待方、等待内容、影响版本、动作 |
| 错误 / 技能 | 2 / 2 | 两条同名错误来自不同会话与回合；技能效果保持未知 |

## 3. 覆盖的用户判断

| 用户判断 | 夹具中的答案 | 主要字段 |
| --- | --- | --- |
| 我在哪个项目、读到哪一版 | 项目资料复核 / `store-main` / #47；项目需求 rev-2，rev-3 已收到通知未同步 | `project`、`versions.projectRequirement` |
| 哪些小组、谁负责、依据哪版 | 9 个模块的路径、职责、目标、负责人字段、固定项目需求版本与模块说明版本 | `businessModules[]` |
| 两个同名模块怎么选 | 项目资料 › 资料复核固定 rev-2；历史归档 › 资料复核固定 rev-1；模块说明版本另行标注 | `businessModules[].requirementRef/version` |
| 哪个组在等谁做什么、下一步谁做 | 每项工作的主责组、参与方、交付项状态、等待方与下一步 | `works[].participants/deliveryItems/waitingOn/nextStep` |
| 同一工作有多项工作和多条对话，接哪条 | 工作固定版/现行版分列；工作关联会话带用途、最近回合与来源引用 | `works[].conversations`、`conversations[]` |
| 能否把原句和依据交给另一个对话 | 3 条交接登记，状态分别为已登记未送达 / 送达未知 / 消费未知，均不给送达假象 | `conversations[].handoff` |
| 候选出来了没有、检查回没回、采用没有 | 候选/检查/采用/外部效果四层独立；A2 候选已产出检查未回、A1 通过未采用、归档组合已采用但效果未知 | `executions[]` |
| 失败样本的预期与实得 | B1 预期 `UNKNOWN_SOURCE`、实得 `默认来源`，检查器 v1.5 与 A1 的 v1.4 不同，暂不可比 | `executions[0].strategies.B.attempt.check`、`comparison` |
| 变更波及哪些工作与旧尝试 | 受影响工作 4 项、历史尝试 4 条，固定版回读 | `versions.affectedWorks/affectedAttempts` |
| 哪一版是采用的组合 | 组合候选资格待核（未采用）；归档组合锁已采用但外部效果未知 | `versions.combination` |
| 同名修订号怎么区分 | 三个同号异物例子：项目需求 rev-1 ≠ 模块说明 rev-1；同版本模块包内容不同；同一需求被不同对象固定 | `versions.sameRev` |
| 错误何时、在哪、是否再出现 | 两条同名错误分别来自 `session-design` 回合 3 与 `session-check` 回合 2，来源范围与影响范围不同 | `learning.errors[]` |
| 技能用在哪、效果如何 | 版本、触发条件、实际使用可查；效果一律 unknown | `learning.skills[]` |

## 4. 保持未知的内容（不伪造）

- 宿主真实消息正文、真实派发/接收回执、执行包：`coverage.notIncluded` 与各执行 `coverage` 标 unknown。
- 交接的送达与回合消费：`send` 能力为 `unavailable`；交接只到登记，`receiptNote` 说明缺哪种回执。
- 人工批准、部署与外部效果：没有审批对象；已采用的组合锁也把 `effect` 保持 `unknown` 并给原因。
- 模块绑定能力：`project.capabilities.moduleBinding = 'unknown'`，`capabilityNotes` 给原因；归档组会话绑定证据因此为「仅宿主会话」。
- 项目需求 rev-3：只收到通知，`ref`/条款正文/摘要都写 unknown + reason，不按标题推定条款。
- 空会话（`session-archive-empty`）没有任何回合，`contentState` 为 unknown，不能据此推断讨论内容。
- 技能复用效果、错误是否再次出现：均缺对照或跨回合证据，保持 unknown。
- 口径未覆盖部分：跨项目对照、真实宿主界面均未提供。

## 5. 与真实读投影的字段映射

| 夹具字段 | 真实来源 | 说明 |
| --- | --- | --- |
| `project.asOf` | `workspace.py` 的 `asOf`、`project_workbench.py` 的 `asOf` | 十进制提交序号字符串，夹具固定为 `'47'`；版本通知不同步时仍是 #47 |
| `project.requirement.ref` | `workspace.py._requirement()` 的 `objectRef`；`project_workbench.py` 的 `requirement.ref` | 五字段 `{project_id,object_type,object_id,revision_id,digest}`，类型 `business_requirement`、ID `overview` |
| `project.requirement.criteria/exclusions` | `requirement.acceptance_items[].criterion`、`negative_requirements` | 夹具用自然语言列表表达验收与排除项 |
| `project.capabilities` | `project_workbench.py` 的 `capabilities` | 保留 `send.send` 语义（此处 `unavailable`），新增 `createConversation/openSession/readHostTurns/moduleBinding` 为拟增适配项，逐项给状态 |
| `businessModules[]` | `project_workbench.py.businessModules`（`MODULE`+`PRESENTATION` 合并） | `name/parentId/archived/order` 来自展示修订；`responsibility/goal`、`requirementRef`、`semanticRef/presentationRef` 对应定义修订；`dependencies` 对应模块定义关系 |
| `works[]` | `project_workbench.py.works` | `fixedRequirementRef` ≈ 工作 `basisRef`/固定资料；`currentRequirementRef` ≈ 项目现行；`formalBinding` 对应 `FORMAL_BINDING` 的 `taskRef/phase`；`sources/outcomes/boundSessions` 对应 `SOURCE`/`OUTCOME`/`NATIVE_BINDING` 投影 |
| `conversations[]` | `workspace.py.conversations` + `project_directory.py` kind=`work-sessions`/`work-context` | `sessionId` 对应原生会话 ID（`session-*`）；`bindingEvidence.state` 合并绑定、可读片段与未知；`workId` 对应 `NATIVE_BINDING.workId` |
| `conversations[].turns[].hostState` | `project_workbench.SOURCE.hostState`、`project_lineage.py` | 沿用 `completed/aborted/blocked/interrupted/error/max-tokens`；`unknown` 附 `hostStateReason` |
| `works[].conversations[]` | `workspace.py._session_projection()` | 摘要对应 `id/title/status/taskIds/requirementIds/bindingCoverage` 的展示子集 |
| `executions[]` | `project_directory.py` kind=`work-branches/work-attempts/work-candidates/work-checks` 与 `workflow.executionEvidence` | `formalTask.taskRef/phase` 对应 `work-context.formalBinding.taskRef/phase`；`batch` 对应批次；`strategies.A/B` 对应分支；`attempt/candidate/check/adoption` 分别对应尝试、候选清单、检查回执、组合采用 |
| `executions[].check.expected/observed/checker` | `execution-and-versions.md` 的公共验收行与 `CheckItemPage` | 保留空值 `null`（未见该项检查）；检查器版本不同即不可比 |
| `versions.projectRequirement` | `project_workbench.py.versions`、`_requirement()` | `ref/current` 对应现行修订；`history/received` 对应历史修订与到达通知 |
| `versions.moduleVersions[]` | `project_workbench.py.versions` 中 `module-presentation/module` 行 | 模块说明版本与项目需求版本分开 |
| `versions.combination` | `read_combination_view()`、`project_combination.py` | candidate 对应组合候选；adopted 对应项目组合采用锁，`previousRef` 可追溯旧锁 |
| `learning.errors/skills` | 记录与技能观察文档；错误记录当前不在工作台读投影内 | 夹具用业务语言字段表达，前端 VM 应把缺投影的字段显示为来源待接 |
| `attention[]` | 首页待我处理的展示模型（现有 pulse/board 的聚合口径） | 每项都带 `workId/executionId` 等稳定 ID，避免只跳到整张看板 |

**不映射到真实读面、仅供前端占位的字段：** `meta.*`、`fixtureStats.*`、`capabilityNotes.*`、`sample` 类型引用、`skill` 版本引用、`execution_flow_check_root` 引用。前端 VM 遇到这些字段应只作展示或置为只读，不当作已核回的 Store 事实。

## 6. 前端 VM 如何消费

建议下一轮前端只从 `createIdeFixture()` 取数据，建立一层 VM（纯函数、无 DOM）：

1. **项目头**：`project.name/projectId/storeId/asOf/goal/requirement/capabilities` → 首屏标题、固定版与现行版、能力徽标；`requirement.receivedRevision` → 「已收到 rev-3 通知」提示，不自动换水位。
2. **模块树**：`businessModules` + `parentId` → 递归树；`same-name` 由 `name` 重复 + 完整路径判定；`archived/empty` 直接来自字段与是否有关联工作/对话；`dependencies` → 方向箭头与依据版本。
3. **工作首页**：每项工作映射为「标题、主责组、固定版→现行版、等待方、下一步、交付项状态」；同名工作以 `moduleId + workId` 消歧；`formalBinding` 决定是否显示「查看执行」。
4. **对话工作面**：`conversations` 按 `moduleId` 分组、按 `workId` 归入工作；回合内 `quotes[].kind` 直接驱动「主张/例外/未决异议」三色标记；`bindingEvidence.state` 决定显示「已登记/仅宿主/未读片段」的读取范围提示；`handoff.state` 只驱动登记/送达/消费三种提示，不得生成送达勾选。
5. **执行工作面**：`executions[].strategies` → 双轨；`attempt → candidate → check → adoption` 四层状态各自成节点；`humanDecision` 与 `effect` 是独立端点；`check.state='未回'` 与 `observed=null` 必须显示为「未见该项检查」，不能复用候选状态。
6. **版本工作面**：`versions.clauses` 三列对照；`rev3` 的 unknown 显示为虚线未知；`combination` 分成候选与已采用两组；`sameRev.items` 作为同号提醒。
7. **待我处理**：`attention[]` 直接渲染首页四项；`action.type/target` 只用于跳转，不执行写入。
8. **只读边界**：夹具没有写动作；VM 只做展示与导航。任何「采用」「批准」「送达」「外部效果」按钮必须由真实回执支撑，不能在示例上点亮。

## 7. 验证（临时产物不进仓库）

产品仓库只保留上述三个文件；验证脚本与截图固定放在 Windows 临时目录 `%TEMP%\xiaobai-ide-v3\fixtures\`：

```powershell
node --check project-package/extensions/hannes-workbench/client/module-ide/fixtures.js
node "$env:TEMP\xiaobai-ide-v3\fixtures\validate.mjs"          # 结构断言 + 未知原因 + 字节上限
.venv/Scripts/python.exe "$env:TEMP\xiaobai-ide-v3\fixtures\verify_gallery.py"  # Edge 1440×900 / 390×844
```

`validate.mjs` 的断言范围：确定性与纯数据、模块父子无环、依赖方向与依据版本、同名/空/归档模块、works 引用与交付状态、对话六类用途与三类绑定证据、执行状态层级四类、版本三修订与组合锁、同名错误可区分、技能效果未知、attention 3–5 项、所有 unknown 带 reason、全部 ObjectRef 五字段合法、三个交付文件合计 < 400KB。浏览器验证断言：无页面错误、无失败资源请求、无横向溢出、页面自检零失败、10 个分区渲染完成。

## 8. 已知边界

- 夹具只是前端设计样例：不写入 Store、不调用宿主、不证明任何真实安装版能力。
- 回合文本是业务化示例，不能当作宿主原文；`sample`/`skill`/`check_root` 等引用是占位形状。
- 跨项目、真实首次使用走读、权限变化与外部效果仍需各自独立取证。
