/* 模块 IDE 示例夹具 v3 · 项目资料复核
 *
 * 纯数据 + 纯函数：不读 DOM、不 import、不发请求、不写存储。
 * 经典脚本形态供 fixtures-gallery.html 直接用 <script src> 加载；
 * Node 侧可用动态 import 取 globalThis.createIdeFixture（见 fixtures.md）。
 *
 * 数据约束：
 * - 只在 #47 读取水位内组织示例事实，所有时间都是 2026-11-18 前后的固定 ISO 字符串；
 * - 未取得的批准、送达、消费、采用与外部效果一律写 state:'unknown' + reason，不伪造回执；
 * - object_type / 字段名尽量对齐 project_workbench.py、project_directory.py、workspace.py 的读投影；
 * - 样例对象 ID、摘要与宿主会话 ID 均为虚构，摘要只用于演示引用形状，不代表真实内容哈希。
 */
(function () {
  'use strict';

  var PROJECT_ID = 'store-daily-report';
  var STORE_ID = 'store-main';
  var AS_OF = '47';

  // 确定性伪摘要（64 位小写十六进制）：仅用于示例 ObjectRef，不是真实内容哈希。
  function digestOf(seed) {
    var a = 0x811c9dc5, b = 0x9e3779b9, c = 0x85ebca6b, d = 0xc2b2ae35;
    for (var i = 0; i < seed.length; i += 1) {
      var code = seed.charCodeAt(i);
      a = Math.imul(a ^ code, 16777619) >>> 0;
      b = Math.imul(b + code, 2246822519) >>> 0;
      c = Math.imul(c ^ (code << 1), 3266489917) >>> 0;
      d = (d + Math.imul(code, 668265263)) >>> 0;
    }
    function hex(n) { return (n >>> 0).toString(16).padStart(8, '0'); }
    return (hex(a) + hex(b) + hex(c) + hex(d)).repeat(2);
  }

  // 五字段 ObjectRef：{project_id, object_type, object_id, revision_id, digest}。
  function pin(objectType, objectId, revisionId) {
    return {
      project_id: PROJECT_ID,
      object_type: objectType,
      object_id: objectId,
      revision_id: revisionId,
      digest: digestOf(objectType + '|' + objectId + '|' + revisionId)
    };
  }

  function unknown(reason) {
    return { state: 'unknown', reason: reason };
  }

  function absent(note) {
    return { state: 'absent', note: note };
  }

  function build() {
    // ---------- 引用常量：项目需求、文档、样本、宿主会话 ----------
    var REQ = 'business_requirement';
    var MODULE = 'business_module';
    var PRESENTATION = 'business_module_presentation';
    var DOCUMENT = 'project_document';
    var WORK = 'project_work';
    var NATIVE = 'project_work_native_binding';
    var TASK = 'task';
    var RECEIPT = 'execution_flow_checker_receipt';
    var CANDIDATE = 'candidate_manifest';
    var PACKAGE = 'project_module_package';
    var LOCK = 'project_combination_lock';
    var COMBO = 'project_combination_candidate';
    var SOURCE = 'project_work_source';
    var OUTCOME = 'project_outcome_review';
    var ARTIFACT = 'artifact';

    var reqOverview = 'overview';
    var reqRev1 = pin(REQ, reqOverview, 'rev-1');
    var reqRev2 = pin(REQ, reqOverview, 'rev-2');
    var projectArchitectureRef = pin(DOCUMENT, 'project.architecture', 'rev-2');
    var sampleRef07 = pin('sample', 'REF-07', 'rev-1');
    var sourceListRef = pin(DOCUMENT, 'module.module-capture.source-list', 'rev-1');
    var archiveManifestRef = pin(ARTIFACT, 'archive-c1', 'rev-1');
    var importBatchRef = pin(ARTIFACT, 'import-batch-1115', 'rev-1');
    var reportModuleDocRef = pin(DOCUMENT, 'module.module-report.requirement', 'rev-2');
    var reportModuleArchitectureRef = pin(DOCUMENT, 'module.module-report.architecture', 'rev-2');
    var captureModuleDocRef = pin(DOCUMENT, 'module.module-capture.requirement', 'rev-2');
    var archiveModuleDocRef = pin(DOCUMENT, 'module.module-archive-report.requirement', 'rev-1');
    var rulesModuleDocRef = pin(DOCUMENT, 'module.module-rules.requirement', 'rev-2');

    // ---------- 7 条模块对话（先定义，工作表再引用其摘要） ----------
    var conversations = [
      {
        sessionId: 'session-design',
        title: '口径设计',
        purpose: '确定资料来源的复核规则，留下主张、例外与未决异议。',
        moduleId: 'module-report',
        workId: null,
        status: '进行中',
        hostStatus: 'running',
        boundAt: '2026-11-17T08:55:00Z',
        bindingEvidence: {
          state: '已登记绑定',
          note: '宿主原生会话已登记到模块；回合 1–7 可读，后续回合尚在运行。',
          bindingRef: pin(NATIVE, 'session-design', 'rev-1')
        },
        turns: [
          {
            turn: 1,
            at: '2026-11-17T09:05:00Z',
            requestText: '讨论资料来源的登记规则，先写清待验证的主张。',
            quotes: [
              { kind: '主张', text: '按已登记的来源分组。', ref: reqRev1 }
            ],
            artifacts: [],
            hostState: 'completed'
          },
          {
            turn: 3,
            at: '2026-11-17T09:40:00Z',
            requestText: '确认缺少来源时的处理，避免用默认来源估算。',
            quotes: [
              { kind: '例外', text: '缺少来源时标记为未知，不套用默认来源。', ref: reqRev2 }
            ],
            artifacts: [],
            hostState: 'completed'
          },
          {
            turn: 6,
            at: '2026-11-17T11:40:00Z',
            requestText: '样本 REF-07 缺少可核对的来源。复验时保留这个缺失值。',
            quotes: [
              { kind: '主张', text: '按已登记的来源分组。', ref: reqRev1 },
              { kind: '例外', text: '缺少来源时标记为未知。', ref: reqRev2 },
              { kind: '未决异议', text: '归档样本尚未复核。', ref: reqRev2 }
            ],
            artifacts: [
              { kind: '样本引用', label: '样本 REF-07 · 来源缺失', ref: sampleRef07 }
            ],
            hostState: 'completed'
          },
          {
            turn: 7,
            at: '2026-11-18T02:15:00Z',
            requestText: '把主张、例外和 REF-07 来源交给资料整理组核对来源。',
            quotes: [],
            artifacts: [
              { kind: '交接登记', label: '交接 handoff-source-1', ref: pin('project_work_send_intent', 'handoff-source-1', 'rev-1') }
            ],
            hostState: 'unknown',
            hostStateReason: '宿主没有回传该回合终态，只登记了发送请求。'
          }
        ],
        handoff: {
          id: 'handoff-source-1',
          fromSession: 'session-design',
          toSession: null,
          toModule: 'module-capture',
          workId: 'work-review',
          items: [
            { kind: '主张', text: '按已登记的来源分组。', ref: reqRev1 },
            { kind: '例外', text: '缺少来源时标记为未知。', ref: reqRev2 },
            { kind: '未决异议', text: '归档样本尚未复核。', ref: reqRev2 }
          ],
          state: '已登记未送达',
          registeredAt: '2026-11-18T02:16:00Z',
          receiptNote: '宿主 send 能力为 unavailable；交接只完成登记，未取得送达回执。'
        }
      },
      {
        sessionId: 'session-check',
        title: '样本复验',
        purpose: '重放样本 REF-07，核对缺少来源时的输出与独立检查回执。',
        moduleId: 'module-report',
        workId: 'work-review',
        status: '进行中',
        hostStatus: 'running',
        boundAt: '2026-11-17T15:00:00Z',
        bindingEvidence: {
          state: '已登记绑定',
          note: '工作绑定已登记；该会话是 REF-07 复验的指定会话。',
          bindingRef: pin(NATIVE, 'session-check', 'rev-1')
        },
        turns: [
          {
            turn: 1,
            at: '2026-11-17T15:10:00Z',
            requestText: '按收到的例外与 REF-07 来源重放；缺少来源时输出业务值 UNKNOWN_SOURCE。',
            quotes: [
              { kind: '例外', text: '缺少来源时标记为未知。', ref: reqRev2 }
            ],
            artifacts: [
              { kind: '执行候选', label: 'A1 候选清单', ref: pin(CANDIDATE, 'cand-A1', 'rev-1') }
            ],
            hostState: 'completed'
          },
          {
            turn: 2,
            at: '2026-11-18T03:55:00Z',
            requestText: 'v1.4 检查回执已到：期望与实际一致，记录复验结论。',
            answerText: 'REF-07 的来源为空，示例输出符合预期。另行核对已有来源的 S-017。',
            quotes: [],
            artifacts: [
              { kind: '检查回执', label: 'A1 独立检查', ref: pin(RECEIPT, 'check-A1', 'rev-1') }
            ],
            hostState: 'completed'
          },
          {
            turn: 3,
            at: '2026-11-18T04:20:00Z',
            requestText: '起草复验结论并说明尚未取得的采用决定。',
            quotes: [
              { kind: '未决异议', text: '归档样本尚未复核。', ref: reqRev2 }
            ],
            artifacts: [],
            hostState: 'unknown',
            hostStateReason: '该回合仍在宿主运行，样例没有回读终态。'
          }
        ],
        handoff: {
          id: 'handoff-check-design',
          fromSession: 'session-check',
          toSession: 'session-design',
          toModule: null,
          workId: 'work-review',
          items: [
            { kind: '主张', text: 'REF-07 缺少来源时输出 UNKNOWN_SOURCE。', ref: pin(RECEIPT, 'check-A1', 'rev-1') },
            { kind: '例外', text: '缺少来源时不得套用默认来源。', ref: reqRev2 },
            { kind: '未决异议', text: '归档样本尚未复核。', ref: reqRev2 }
          ],
          state: '送达未知',
          registeredAt: '2026-11-18T04:05:00Z',
          receiptNote: '宿主只给出请求已登记；目标回合是否读取该片段没有回执。'
        }
      },
      {
        sessionId: 'session-attempt-a1',
        title: '按来源分组 · 原样本核验',
        purpose: '复验缺少来源时保留未知的分组规则。',
        moduleId: 'module-report',
        workId: 'work-review',
        attemptId: 'A1',
        hostStatus: 'completed',
        turns: [{
          turn: 1,
          at: '2026-11-18T03:41:00Z',
          requestText: '按已登记的来源复核样本，来源缺失时保留未知。',
          quotes: [{kind:'例外',text:'缺少来源时标记为未知。',ref:reqRev1}],
          hostState: 'completed'
        }]
      },
      {
        sessionId: 'session-attempt-a2',
        title: '按来源分组 · 补样重试',
        purpose: '补充对照样本，等待独立检查回传。',
        moduleId: 'module-report',
        workId: 'work-review',
        attemptId: 'A2',
        hostStatus: 'running',
        turns: []
      },
      {
        sessionId: 'session-attempt-b1',
        title: '默认来源方案 · 失败复盘',
        purpose: '记录错误填入日期的样本差异与检查器版本。',
        moduleId: 'module-report',
        workId: 'work-review',
        attemptId: 'B1',
        hostStatus: 'completed',
        turns: []
      },
      {
        sessionId: 'session-tz',
        title: '登记来源核查',
        purpose: '核对两份资料的登记表和补记来源。',
        moduleId: 'module-capture',
        workId: 'work-capture-tz',
        status: '进行中',
        hostStatus: 'running',
        boundAt: '2026-11-17T14:30:00Z',
        bindingEvidence: {
          state: '已登记绑定',
          note: '该会话是资料整理组接续来源交付项的指定会话。',
          bindingRef: pin(NATIVE, 'session-tz', 'rev-1')
        },
        turns: [
          {
            turn: 1,
            at: '2026-11-17T14:35:00Z',
            requestText: '收到资料复核的来源核对请求；请核对两份资料的来源登记。',
            quotes: [
              { kind: '主张', text: '按已登记的来源分组。', ref: reqRev1 },
              { kind: '例外', text: '缺少来源时标记为未知。', ref: reqRev2 }
            ],
            artifacts: [
              { kind: '来源表', label: '资料 A 来源表（示例）', ref: sourceListRef }
            ],
            hostState: 'completed'
          },
          {
            turn: 2,
            at: '2026-11-18T01:50:00Z',
            requestText: '答复：S-017 的来源已核对。REF-07 缺少来源，应标为未知。归档样本仍待复核。',
            quotes: [
              { kind: '例外', text: 'REF-07 缺少来源，应标为未知。', ref: pin(SOURCE, 'src-source-reply', 'rev-1') },
              { kind: '未决异议', text: '归档样本尚未复核。', ref: reqRev2 }
            ],
            artifacts: [],
            hostState: 'completed'
          }
        ],
        handoff: {
          id: 'handoff-source-reply',
          fromSession: 'session-tz',
          toSession: 'session-check',
          toModule: null,
          workId: 'work-review',
          items: [
            { kind: '例外', text: 'REF-07 缺少来源，应标为未知。', ref: pin(SOURCE, 'src-source-reply', 'rev-1') },
            { kind: '未决异议', text: '归档样本尚未复核。', ref: reqRev2 }
          ],
          state: '消费未知',
          registeredAt: '2026-11-18T01:52:00Z',
          receiptNote: '答复已登记；没有回执证明复验会话实际读入了这几条片段。'
        }
      },
      {
        sessionId: 'session-archive',
        title: '归档字段复核',
        purpose: '核对归档资料字段与旧口径的关系。',
        moduleId: 'module-archive-report',
        workId: 'work-archive-ref07',
        status: '已暂停',
        hostStatus: 'unknown',
        hostStatusReason: '宿主没有声明该会话当前状态，界面保留上次可见状态。',
        boundAt: '2026-11-16T07:10:00Z',
        bindingEvidence: {
          state: '仅宿主会话',
          note: '宿主会话存在且可打开，但模块绑定登记缺失；moduleBinding 能力记为 unknown。',
          bindingRef: null
        },
        turns: [
          {
            turn: 1,
            at: '2026-11-16T07:20:00Z',
            requestText: '核对归档资料字段清单是否仍按默认分组规则。',
            quotes: [
              { kind: '主张', text: '归档字段沿用 2026-10 的默认分组规则。', ref: pin(PACKAGE, 'pkg-archive-120', 'rev-1') }
            ],
            artifacts: [
              { kind: '归档清单', label: '归档批次 C1（示例）', ref: archiveManifestRef }
            ],
            hostState: 'completed'
          },
          {
            turn: 2,
            at: '2026-11-16T07:45:00Z',
            requestText: '保留旧口径可读；按登记来源归档的对照批次另行复验。',
            quotes: [
              { kind: '未决异议', text: '按登记来源归档的对照批次尚未复验。', ref: reqRev2 }
            ],
            artifacts: [],
            hostState: 'completed'
          }
        ]
      },
      {
        sessionId: 'session-archive-empty',
        title: '归档口径交接复核',
        purpose: '待复验（尚无回合）',
        moduleId: 'module-archive-report',
        workId: null,
        status: '已绑定 · 尚无回合',
        hostStatus: 'planning',
        boundAt: '2026-11-18T06:30:00Z',
        bindingEvidence: {
          state: '已登记绑定',
          note: '绑定已登记；尚无回合可读，因此业务内容未知。',
          bindingRef: pin(NATIVE, 'session-archive-empty', 'rev-1')
        },
        contentState: unknown('会话尚无回合，无法据此判断讨论内容与结论。'),
        turns: []
      },
      {
        sessionId: 'session-capture-import',
        title: '旧资料导入校验',
        purpose: '核对旧资料编号与导入批次，保留原始记录。',
        moduleId: 'module-capture',
        workId: 'work-capture-import',
        status: '进行中',
        hostStatus: 'running',
        boundAt: '2026-11-17T16:10:00Z',
        bindingEvidence: {
          state: '已登记绑定',
          note: '工作绑定已登记，回合可读。',
          bindingRef: pin(NATIVE, 'session-capture-import', 'rev-1')
        },
        turns: [
          {
            turn: 1,
            at: '2026-11-17T16:20:00Z',
            requestText: '核对 11 月 15 日导入批次的资料编号，保留原始记录。',
            quotes: [
              { kind: '主张', text: '导入不修改原始资料，只追加补全记录。', ref: reqRev2 }
            ],
            artifacts: [
              { kind: '导入清单', label: '导入批次 2026-11-15', ref: importBatchRef }
            ],
            hostState: 'completed'
          }
        ]
      },
      {
        sessionId: 'session-report-ref07',
        title: 'REF-07 复核记录',
        purpose: '记录主责组的 REF-07 复核过程与待人工决定。',
        moduleId: 'module-report',
        workId: 'work-report-ref07',
        status: '进行中',
        hostStatus: 'running',
        boundAt: '2026-11-18T05:10:00Z',
        bindingEvidence: {
          state: '未读片段',
          note: '绑定已登记，但本样例没有获准读取的回合片段；不得据此推断讨论内容。',
          bindingRef: pin(NATIVE, 'session-report-ref07', 'rev-1')
        },
        turns: [
          {
            turn: 1,
            at: '2026-11-18T05:15:00Z',
            requestText: '整理 A1 通过独立检查后的待决事项。',
            quotes: [
              { kind: '主张', text: 'A1 通过检查不等于已经采用。', ref: pin(RECEIPT, 'check-A1', 'rev-1') }
            ],
            artifacts: [],
            hostState: 'interrupted'
          },
          {
            turn: 2,
            at: '2026-11-18T05:40:00Z',
            requestText: '等待人工采用决定前先保留草稿。',
            quotes: [],
            artifacts: [],
            hostState: 'unknown',
            hostStateReason: '回合在样例截断，宿主终态未回读。'
          }
        ]
      }
    ];

    var conversationsById = {};
    conversations.forEach(function (conversation) { conversationsById[conversation.sessionId] = conversation; });

    function conversationSummary(sessionId) {
      var conversation = conversationsById[sessionId];
      var last = conversation.turns.length ? conversation.turns[conversation.turns.length - 1] : null;
      var refs = [];
      conversation.turns.forEach(function (turn) {
        turn.quotes.forEach(function (quote) {
          if (quote.ref && quote.ref.object_type && refs.length < 4) refs.push(quote.ref);
        });
      });
      return {
        sessionId: conversation.sessionId,
        purpose: conversation.purpose,
        moduleId: conversation.moduleId,
        status: conversation.status,
        lastTurn: last ? last.turn : null,
        lastAt: last ? last.at : null,
        sourceRefs: refs
      };
    }

    // ---------- 9 个业务模块：两层以上、同名模块、空模块、归档模块 ----------
    var businessModules = [
      {
        id: 'module-business',
        name: '项目资料',
        parentId: null,
        responsibility: '负责项目资料来源与资料汇总的编制与核验。',
        goal: '每日产出可回溯到记录原始记录的项目资料复核。',
        dependencies: [
          {
            moduleId: 'module-rules',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-business', 'rev-2'),
            verb: '发布口径',
            note: '来源分类归属按规则与口径组发布的规则版本执行。'
          }
        ],
        archived: false,
        version: 'rev-2',
        versionKind: '模块说明',
        requirementRef: reqRev2,
        requirementPinnedAt: '2026-11-17T09:00:00Z',
        ownerLabel: '项目资料组 · 值班组长',
        ownerNote: '模块定义登记的负责人为组内值班角色。',
        documentsRefs: [
          { kind: '模块需求', label: '项目资料 · 模块需求', ref: pin(DOCUMENT, 'module.module-business.requirement', 'rev-2') },
          { kind: '模块架构', label: '项目资料 · 模块架构', ref: pin(DOCUMENT, 'module.module-business.architecture', 'rev-2') }
        ]
      },
      {
        id: 'module-report',
        name: '资料复核',
        parentId: 'module-business',
        responsibility: '按已登记的来源核对资料，并查明缺少来源的条目。',
        requirementIds: ['item-1', 'item-2'],
        goal: '让每份资料汇总的每一行都有可复核的来源分类与来源。',
        acceptanceItems: [
          {id:'accept-report-origin',criterion:'按已登记的来源分组，并保留原始记录。'},
          {id:'accept-report-source-gap',criterion:'资料缺少来源时输出未知来源，并注明待补证的资料与来源。'},
          {id:'accept-report-recheck',criterion:'分别复核缺少来源的 REF-07 和有登记来源的 S-017，保留独立检查结果。'}
        ],
        dependencies: [
          {
            moduleId: 'module-capture',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-report', 'rev-3'),
            verb: '提供记录',
            note: '核对来源分类需要资料整理提供资料来源与原始资料。'
          },
          {
            moduleId: 'module-rules',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-report', 'rev-3'),
            verb: '发布规则',
            note: '来源规则引用来源规则的最新已发布版本。'
          }
        ],
        archived: false,
        version: 'rev-3',
        versionKind: '模块说明',
        requirementRef: reqRev2,
        requirementPinnedAt: '2026-11-17T09:10:00Z',
        ownerLabel: '资料复核组',
        ownerNote: '负责人按组名记录；具体值班人不在本样例。',
        documentsRefs: [
          { kind: '模块需求', label: '资料复核 · 模块需求', ref: reportModuleDocRef },
          { kind: '模块架构', label: '资料复核 · 模块架构', ref: reportModuleArchitectureRef }
        ]
      },
      {
        id: 'module-capture',
        name: '资料整理',
        parentId: 'module-business',
        responsibility: '维护项目资料与资料登记来源，交付可复验的采集依据。',
        requirementIds: ['item-2'],
        goal: '让资料复核能按资料取得记录、来源与补记来源。',
        dependencies: [
          {
            moduleId: 'module-rules-source',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-capture', 'rev-2'),
            verb: '提供来源表',
            note: '登记来源登记遵循来源规则组维护的资料来源表。'
          },
          {
            moduleId: 'module-report',
            direction: '被依赖',
            basisRef: pin(MODULE, 'module-capture', 'rev-2'),
            note: '资料复核依赖本组提供资料来源表与原始资料。'
          }
        ],
        archived: false,
        version: 'rev-2',
        versionKind: '模块说明',
        requirementRef: reqRev2,
        requirementPinnedAt: '2026-11-17T09:20:00Z',
        ownerLabel: '资料整理组',
        ownerNote: '负责人按组名记录。',
        documentsRefs: [
          { kind: '模块需求', label: '资料整理 · 模块需求', ref: captureModuleDocRef }
        ]
      },
      {
        id: 'module-finance',
        name: '历史归档',
        parentId: null,
        responsibility: '保管归档资料与历史凭据，维护归档口径。',
        goal: '保存可回查的归档资料与凭据。',
        dependencies: [
          {
            moduleId: 'module-business',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-finance', 'rev-1'),
            verb: '提供资料汇总',
            note: '归档字段沿用项目资料组发布的历史口径。'
          }
        ],
        archived: false,
        version: 'rev-1',
        versionKind: '模块说明',
        requirementRef: reqRev1,
        requirementPinnedAt: '2026-11-10T11:00:00Z',
        ownerLabel: null,
        ownerNote: '模块定义未登记具名负责人，界面按组名显示。',
        documentsRefs: [
          { kind: '模块需求', label: '历史归档 · 模块需求', ref: pin(DOCUMENT, 'module.module-finance.requirement', 'rev-1') }
        ]
      },
      {
        id: 'module-archive-report',
        name: '资料复核',
        parentId: 'module-finance',
        responsibility: '回查归档资料，按归档口径核对历史归档凭据。',
        goal: '让归档资料可按当时口径回查。',
        dependencies: [
          {
            moduleId: 'module-rules',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-archive-report', 'rev-1'),
            verb: '提供历史口径',
            note: '归档字段按规则与口径的历史版本执行。'
          }
        ],
        archived: false,
        version: 'rev-1',
        versionKind: '模块说明',
        requirementRef: reqRev1,
        requirementPinnedAt: '2026-11-10T11:10:00Z',
        ownerLabel: '历史归档组',
        ownerNote: '负责人按组名记录。',
        documentsRefs: [
          { kind: '模块需求', label: '历史归档 › 资料复核 · 模块需求', ref: archiveModuleDocRef }
        ]
      },
      {
        id: 'module-archive-fields',
        name: '归档字段',
        parentId: 'module-finance',
        responsibility: '维护归档资料的字段清单与历史凭据说明。',
        goal: '保证归档字段含义稳定、可回查。',
        dependencies: [
          {
            moduleId: 'module-archive-report',
            direction: '依赖',
            basisRef: pin(MODULE, 'module-archive-fields', 'rev-1'),
            verb: '核对字段',
            note: '归档字段清单由同名资料复核组固定口径后再回查。'
          }
        ],
        archived: false,
        version: 'rev-1',
        versionKind: '模块说明',
        requirementRef: reqRev1,
        requirementPinnedAt: '2026-11-10T11:15:00Z',
        ownerLabel: null,
        ownerNote: '模块定义未登记负责人；由历史归档组按组名承担。',
        documentsRefs: [
          { kind: '模块需求', label: '归档字段 · 模块需求', ref: pin(DOCUMENT, 'module.module-archive-fields.requirement', 'rev-1') }
        ]
      },
      {
        id: 'module-rules',
        name: '规则与口径',
        parentId: null,
        responsibility: '发布来源分类、来源与归档口径的规则版本。',
        goal: '让各业务组按同一已发布口径判断来源分类。',
        dependencies: [],
        archived: false,
        version: 'rev-2',
        versionKind: '模块说明',
        requirementRef: reqRev2,
        requirementPinnedAt: '2026-11-17T09:30:00Z',
        ownerLabel: '规则与口径组',
        ownerNote: '负责人按组名记录。',
        documentsRefs: [
          { kind: '模块需求', label: '规则与口径 · 模块需求', ref: rulesModuleDocRef }
        ]
      },
      {
        id: 'module-rules-source',
        name: '来源规则',
        parentId: 'module-rules',
        responsibility: '维护资料来源表与登记来源判定规则。',
        requirementIds: ['item-1'],
        goal: '为资料提供可用、可回溯的登记来源。',
        dependencies: [
          {
            moduleId: 'module-capture',
            direction: '被依赖',
            basisRef: pin(MODULE, 'module-rules-source', 'rev-1'),
            note: '资料整理的登记来源登记引用本组规则。'
          }
        ],
        archived: false,
        version: 'rev-1',
        versionKind: '模块说明',
        requirementRef: reqRev2,
        requirementPinnedAt: '2026-11-17T09:35:00Z',
        ownerLabel: null,
        ownerNote: '空组，尚未登记负责人。',
        emptyNote: '本组暂无工作与模块对话；可以先新建一条长期讨论，或由规则与口径组代为维护。',
        documentsRefs: [
          { kind: '模块需求', label: '来源规则 · 模块需求', ref: pin(DOCUMENT, 'module.module-rules-source.requirement', 'rev-1') }
        ]
      },
      {
        id: 'module-data-platform',
        name: '数据平台',
        parentId: null,
        responsibility: '原记录数据平台，已并入基础平台。',
        goal: '保留只读入口与归档引用。',
        dependencies: [],
        archived: true,
        archivedAt: '2026-10-30T08:00:00Z',
        archivedNote: '已归档：模块保留只读，历史工作与资料仍可回查。',
        version: 'rev-1',
        versionKind: '模块说明',
        requirementRef: reqRev1,
        requirementPinnedAt: '2026-10-28T09:00:00Z',
        ownerLabel: null,
        ownerNote: '归档模块不再维护负责人。',
        documentsRefs: []
      }
    ];

    var moduleById = {};
    businessModules.forEach(function (module) { moduleById[module.id] = module; });

    // ---------- 6 项工作（3 个模块、两个同名工作、跨组主责+历史贡献、有/无正式任务） ----------
    var works = [
      {
        id: 'work-review',
        title: '来源复核示例',
        moduleId: 'module-report',
        primaryModuleId: 'module-report',
        goal: '核对资料按已登记的来源分组，保留缺少来源的条目。',
        status: '进行中',
        basisState: '需要核对',
        basisNote: '工作固定 rev-1，项目现行已到 rev-2；旧尝试继续按 rev-1 读取。',
        fixedRequirementRef: reqRev1,
        currentRequirementRef: reqRev2,
        fixedAt: '2026-11-17T14:05:00Z',
        participants: [
          {
            moduleId: 'module-report',
            role: '主责',
            deliveryItem: 'REF-07 复验记录',
            state: '待交付',
            evidence: { state: '部分可读', reason: '已有候选与独立检查回执，但人工采用决定尚未登记。' }
          },
          {
            moduleId: 'module-capture',
            role: '协作',
            deliveryItem: '核对两份资料的来源',
            state: '已接手',
            evidence: { state: '已登记', ref: pin(SOURCE, 'src-source-reply', 'rev-1') }
          },
          {
            moduleId: 'module-archive-report',
            role: '历史贡献',
            deliveryItem: '归档旧口径记录',
            state: '已交付',
            historical: true,
            evidence: { state: '已登记', ref: pin(PACKAGE, 'pkg-archive-120', 'rev-1') }
          }
        ],
        deliveryItems: [
          {
            id: 'di-source',
            title: '核对两份资料的来源',
            ownerModuleId: 'module-capture',
            recipientSessionId: 'session-tz',
            acceptance: '列出两份资料的来源，缺少来源时保留未知',
            state: '已接手',
            claimedByModuleId: 'module-capture',
            stateReason: '资料整理已认领，来源表待交付。'
          },
          {
            id: 'di-ref07',
            title: 'REF-07 复验记录',
            ownerModuleId: 'module-report',
            acceptance: '按 rev-1 对样本 REF-07 输出业务值 UNKNOWN_SOURCE，并附独立检查回执',
            state: '待交付',
            stateReason: '独立检查已通过，人工采用决定尚未登记。'
          },
          {
            id: 'di-archive',
            title: '归档旧口径记录',
            ownerModuleId: 'module-archive-report',
            acceptance: '提交沿用默认来源规则的旧版归档批次和凭据',
            state: '已交付',
            stateReason: '归档组已提交旧口径批次，留作历史对照。'
          }
        ],
        waitingOn: {
          label: '等资料整理认领两份资料的来源核对',
          moduleId: 'module-capture',
          reason: '交付项 di-source 已登记交付要求，尚未收到来源表。',
          since: '2026-11-17T14:20:00Z'
        },
        nextStep: { owner: '资料整理', label: '认领来源复核并提交登记表' },
        conversations: [conversationSummary('session-design'), conversationSummary('session-check')],
        sources: [
          {
            sessionId: 'session-design',
            startSeq: 3,
            endSeq: 6,
            hostState: 'completed',
            digest: digestOf('source|session-design|3-6'),
            attachedAt: '2026-11-17T14:10:00Z',
            note: '原回合 3–6 已被工作引用；文本仍留在宿主会话。'
          }
        ],
        outcomes: [
          {
            id: 'out-ref07-review',
            label: 'REF-07 复验记录（候选与检查回执）',
            state: '待人工决定',
            at: '2026-11-18T05:00:00Z',
            ref: pin(OUTCOME, 'out-ref07-review', 'rev-1'),
            note: '只登记了候选与独立检查；采用与外部效果尚未发生。'
          }
        ],
        formalBinding: {
          state: '已登记绑定',
          taskId: 'task-review',
          taskRef: pin(TASK, 'task-review', 'rev-3'),
          phase: 'verifying',
          phaseLabel: '核验中',
          boundAt: '2026-11-18T03:10:00Z'
        },
        notes: '工作固定 rev-1；项目已发 rev-2。旧尝试 A1/B1 继续按 rev-1 读取，另起的 A2 用 rev-2。',
        fixedDocs: [
          { kind: '项目需求', label: '项目需求 · rev-1', ref: reqRev1 },
          { kind: '模块需求', label: '资料复核 · 模块需求 rev-2', ref: reportModuleDocRef },
          { kind: '样本', label: '样本 REF-07 · 来源缺失', ref: sampleRef07 }
        ]
      },
      {
        id: 'work-report-ref07',
        title: 'REF-07 复核',
        moduleId: 'module-report',
        primaryModuleId: 'module-report',
        goal: '记录主责组对 REF-07 的复核与待人工决定。',
        status: '等待中',
        basisState: '需要核对',
        basisNote: '工作固定 rev-1，项目现行 rev-2。',
        fixedRequirementRef: reqRev1,
        currentRequirementRef: reqRev2,
        fixedAt: '2026-11-18T05:05:00Z',
        participants: [
          {
            moduleId: 'module-report',
            role: '主责',
            deliveryItem: 'REF-07 复核结论',
            state: '待交付',
            evidence: { state: 'unknown', reason: '复核会话的获准读取片段为空，尚无可引用证据。' }
          }
        ],
        deliveryItems: [
          {
            id: 'di-ref07-review',
            title: 'REF-07 复核结论',
            ownerModuleId: 'module-report',
            acceptance: '写清检查结论、依据版本与仍待人工决定的部分',
            state: '待交付',
            stateReason: '等 A1 采用决定与 REF-07 复核会话的片段可读。'
          }
        ],
        waitingOn: {
          label: '等人工采用决定后完成复核结论',
          moduleId: 'module-report',
          reason: 'A1 已通过独立检查但未采用；复核结论不能先写成已采用。',
          since: '2026-11-18T05:50:00Z'
        },
        nextStep: { owner: '资料复核组 · 值班组长', label: '作 A1 采用决定并回写复核结论' },
        conversations: [conversationSummary('session-report-ref07')],
        sources: [],
        outcomes: [],
        formalBinding: {
          state: '未建立',
          label: '未建立正式任务',
          note: '普通工作；复核记录走普通会话，建立正式任务需另行固定条件。'
        },
        notes: '与「历史归档 › 资料复核」下的同名工作「REF-07 复核」区分：本工作属主责组，另一项属归档组。',
        fixedDocs: [
          { kind: '项目需求', label: '项目需求 · rev-1', ref: reqRev1 },
          { kind: '检查回执', label: 'A1 独立检查 · v1.4', ref: pin(RECEIPT, 'check-A1', 'rev-1') }
        ]
      },
      {
        id: 'work-archive-ref07',
        title: 'REF-07 复核',
        moduleId: 'module-archive-report',
        primaryModuleId: 'module-archive-report',
        goal: '按归档口径复核 REF-07 的历史归档凭据。',
        status: '等待中',
        basisState: '需要核对',
        basisNote: '归档模块固定项目需求 rev-1；项目现行 rev-2。',
        fixedRequirementRef: reqRev1,
        currentRequirementRef: reqRev2,
        fixedAt: '2026-11-16T06:00:00Z',
        participants: [
          {
            moduleId: 'module-archive-report',
            role: '主责',
            deliveryItem: '归档口径对照记录',
            state: '已交付',
            evidence: { state: '已登记', ref: pin(LOCK, 'combo-archive-01', 'rev-1') }
          }
        ],
        deliveryItems: [
          {
            id: 'di-archive-compare',
            title: '归档口径对照记录',
            ownerModuleId: 'module-archive-report',
            acceptance: '列出旧口径与新口径的差异，并标注仍未复验的样本',
            state: '已交付',
            stateReason: '归档组已提交对照记录；外部效果仍未取得。'
          }
        ],
        waitingOn: {
          label: '等部署与合并回执',
          moduleId: 'module-archive-report',
          reason: '组合采用锁已登记，但部署与合并操作尚未请求，外部效果未知。',
          since: '2026-11-16T09:35:00Z'
        },
        nextStep: { owner: '历史归档组 · 组长', label: '决定是否请求部署并登记外部效果' },
        conversations: [conversationSummary('session-archive')],
        sources: [
          {
            sessionId: 'session-archive',
            startSeq: 1,
            endSeq: 2,
            hostState: 'completed',
            digest: digestOf('source|session-archive|1-2'),
            attachedAt: '2026-11-16T08:00:00Z',
            note: '归档字段复核的原回合。'
          }
        ],
        outcomes: [
          {
            id: 'out-archive-adopt',
            label: '归档口径组合采用锁',
            state: '已采用',
            at: '2026-11-16T09:30:00Z',
            ref: pin(LOCK, 'combo-archive-01', 'rev-1'),
            note: '采用记录来自组合锁；部署与外部效果未知。'
          }
        ],
        formalBinding: {
          state: '已登记绑定',
          taskId: 'task-archive-combo',
          taskRef: pin(TASK, 'task-archive-combo', 'rev-2'),
          phase: 'delivery_ready',
          phaseLabel: '待交付',
          boundAt: '2026-11-16T06:00:00Z'
        },
        notes: '与「项目资料 › 资料复核」下的同名工作「REF-07 复核」并存；同名工作以模块路径与工作 ID 区分。',
        fixedDocs: [
          { kind: '项目需求', label: '项目需求 · rev-1', ref: reqRev1 },
          { kind: '模块需求', label: '历史归档 › 资料复核 · 模块需求 rev-1', ref: archiveModuleDocRef },
          { kind: '归档清单', label: '归档批次 C1（示例）', ref: archiveManifestRef }
        ]
      },
      {
        id: 'work-capture-tz',
        title: '资料来源表核对与补录',
        moduleId: 'module-capture',
        primaryModuleId: 'module-capture',
        goal: '核对两份资料的来源表并补记来源责任。',
        status: '进行中',
        basisState: '需要核对',
        basisNote: '作为协作组沿用主责工作固定 rev-1；补录字段引用项目需求 rev-2 的来源责任。',
        fixedRequirementRef: reqRev1,
        currentRequirementRef: reqRev2,
        fixedAt: '2026-11-17T14:30:00Z',
        participants: [
          {
            moduleId: 'module-capture',
            role: '主责',
            deliveryItem: '核对两份资料的来源',
            state: '已接手',
            evidence: { state: '已登记', ref: sourceListRef }
          },
          {
            moduleId: 'module-report',
            role: '协作',
            deliveryItem: 'REF-07 复验记录',
            state: '待交付',
            evidence: { state: 'unknown', reason: '复验记录尚未形成，不能作为已完成依据。' }
          }
        ],
        deliveryItems: [
          {
            id: 'di-source-table',
            title: '资料 A 来源表已核实',
            ownerModuleId: 'module-capture',
            acceptance: '记录登记来源与核实人角色',
            state: '已交付',
            stateReason: '来源表已登记为采集依据。'
          },
          {
            id: 'di-source-gap',
            title: '补记资料 B 的登记来源责任',
            ownerModuleId: 'module-capture',
            acceptance: '说明谁负责补齐、预计补齐日期；未补齐前保留未知',
            state: '待认领',
            stateReason: '资料铺缺少来源，来源责任尚未指定。'
          }
        ],
        waitingOn: {
          label: '等资料整理指定资料 B 登记来源责任人',
          moduleId: 'module-capture',
          reason: '交付项 di-source-gap 仍为待认领。',
          since: '2026-11-18T01:55:00Z'
        },
        nextStep: { owner: '资料整理组', label: '认领补记任务并登记来源责任人' },
        conversations: [conversationSummary('session-tz')],
        sources: [],
        outcomes: [],
        formalBinding: {
          state: '未建立',
          label: '未建立正式任务',
          note: '普通协作工作；不进入正式执行流程。'
        },
        notes: '本组主责工作；对 work-review 的来源交付项由这里承接。',
        fixedDocs: [
          { kind: '项目需求', label: '项目需求 · rev-2（来源责任）', ref: reqRev2 },
          { kind: '模块需求', label: '资料整理 · 模块需求 rev-2', ref: captureModuleDocRef },
          { kind: '来源表', label: '资料 A 来源表（示例）', ref: sourceListRef }
        ]
      },
      {
        id: 'work-capture-import',
        title: '旧资料导入校验',
        moduleId: 'module-capture',
        primaryModuleId: 'module-capture',
        goal: '核对旧资料编号与导入批次，确保原始记录不被改写。',
        status: '进行中',
        basisState: '需要核对',
        basisNote: '固定 rev-1；项目现行 rev-2 的来源责任条款尚未纳入本工作。',
        fixedRequirementRef: reqRev1,
        currentRequirementRef: reqRev2,
        fixedAt: '2026-11-17T16:00:00Z',
        participants: [
          {
            moduleId: 'module-capture',
            role: '主责',
            deliveryItem: '导入批次核对记录',
            state: '已交付',
            evidence: { state: '已登记', ref: pin(OUTCOME, 'out-import-1115', 'rev-1') }
          }
        ],
        deliveryItems: [
          {
            id: 'di-import',
            title: '导入批次核对记录',
            ownerModuleId: 'module-capture',
            acceptance: '列出原始记录与补全记录，说明未修改原始资料',
            state: '已交付',
            stateReason: '核对记录已登记，待项目资料组确认批次。'
          }
        ],
        waitingOn: {
          label: '等项目资料组确认导入批次',
          moduleId: 'module-business',
          reason: '核对记录已交付，接收组尚未答复。',
          since: '2026-11-17T17:10:00Z'
        },
        nextStep: { owner: '项目资料组', label: '确认导入批次并答复资料整理组' },
        conversations: [conversationSummary('session-capture-import')],
        sources: [],
        outcomes: [
          {
            id: 'out-import-1115',
            label: '导入批次 2026-11-15 核对记录',
            state: '已登记',
            at: '2026-11-17T17:00:00Z',
            ref: pin(OUTCOME, 'out-import-1115', 'rev-1'),
            note: '普通工作成果；没有正式任务与人工采用记录。'
          }
        ],
        formalBinding: {
          state: '未建立',
          label: '未建立正式任务',
          note: '普通工作；后续如需正式验收再固定条件。'
        },
        notes: '历史导入工作，与本轮的来源复核工作分开。',
        fixedDocs: [
          { kind: '项目需求', label: '项目需求 · rev-1', ref: reqRev1 },
          { kind: '导入清单', label: '导入批次 2026-11-15', ref: importBatchRef }
        ]
      },
      {
        id: 'work-report-source',
        title: '补记来源责任',
        moduleId: 'module-report',
        primaryModuleId: 'module-report',
        goal: '按项目需求 rev-2 补记逐项登记来源的责任组与生效区间。',
        status: '待认领',
        basisState: '一致',
        basisNote: '工作按 rev-2 创建，与项目现行一致；这是 rev-2 新增的来源责任工作。',
        fixedRequirementRef: reqRev2,
        currentRequirementRef: reqRev2,
        fixedAt: '2026-11-18T06:00:00Z',
        participants: [
          {
            moduleId: 'module-report',
            role: '主责',
            deliveryItem: '逐项来源责任登记',
            state: '待认领',
            evidence: { state: 'unknown', reason: '尚未认领，也没有可引用的执行记录。' }
          }
        ],
        deliveryItems: [
          {
            id: 'di-source',
            title: '逐项补记登记来源责任',
            ownerModuleId: 'module-report',
            acceptance: '每份资料写清负责组、来源类型与生效区间；无来源时保留未知',
            state: '待认领',
            stateReason: '工作刚建立，主责组尚未认领。'
          }
        ],
        waitingOn: {
          label: '等资料复核组认领来源责任工作',
          moduleId: 'module-report',
          reason: '工作处于待认领，暂无指定负责人。',
          since: '2026-11-18T06:00:00Z'
        },
        nextStep: { owner: '资料复核组', label: '认领并逐项登记来源责任' },
        conversations: [],
        sources: [],
        outcomes: [],
        formalBinding: {
          state: '未建立',
          label: '未建立正式任务',
          note: '项目需求 rev-2 新增的普通工作，尚未进入正式执行。'
        },
        notes: 'rev-2 新增的工作；与 rev-1 的来源复核分开登记。',
        fixedDocs: [
          { kind: '项目需求', label: '项目需求 · rev-2', ref: reqRev2 }
        ]
      }
    ];

    // ---------- 2 个正式执行对象：覆盖候选/检查/采用/效果四层 ----------
    var executions = [
      {
        executionId: 'exec-review-01',
        workId: 'work-review',
        workTitle: '来源复核示例',
        mode: '正式执行',
        readAsOf: AS_OF,
        readAt: '2026-11-18T17:10:00Z',
        formalTask: {
          taskId: 'task-review',
          taskRef: pin(TASK, 'task-review', 'rev-3'),
          phase: 'verifying',
          phaseLabel: '核验中',
          frozenAt: '2026-11-18T03:10:00Z',
          frozenBy: '资料复核组 · 值班组长',
          scope: '两条策略对照样本 REF-07，分别登记执行产出与独立检查。'
        },
        batch: {
          id: 'batch-01',
          title: '来源复核任务',
          at: '2026-11-18T03:12:00Z',
          watermark: '43'
        },
        strategies: {
          A: {
            id: 'A',
            title: '登记来源',
            attempt: {
              id: 'A1',
              status: '已完成',
              fixedRequirementRef: reqRev1,
              fixedAsOf: '43',
              executedAt: '2026-11-18T03:30:00Z',
              candidate: {
                state: '候选已产出',
                at: '2026-11-18T03:40:00Z',
                ref: pin(CANDIDATE, 'cand-A1', 'rev-1'),
                artifacts: [
                  {
                    kind: '复核结果',
                    path: 'reports/ref07-a1.json',
                    digest: digestOf('artifact|reports/ref07-a1.json'),
                    state: '已登记'
                  }
                ]
              },
              check: {
                state: '通过',
                expected: 'UNKNOWN_SOURCE',
                observed: 'UNKNOWN_SOURCE',
                checker: 'v1.4',
                receiptRef: pin(RECEIPT, 'check-A1', 'rev-1'),
                checkedAt: '2026-11-18T03:55:00Z',
                evidenceRef: pin('execution_flow_check_root', 'root-A1', 'rev-1'),
                analystNote: '按要求保留未知，没有代入默认来源；期望与实际一致。'
              }
            },
            adoption: {
              state: '待评',
              sameRev: 'rev-1 同号（项目需求 rev-1；不是模块说明 rev-1）',
              note: 'A1 已通过独立检查，但尚未形成项目组合采用锁。'
            },
            retry: {
              id: 'A2',
              status: '候选已登记 · 独立检查未回',
              reason: '项目已同步到 rev-2 后另起复验；rev-3 仅收到通知，未成依据。',
              fixedRequirementRef: reqRev2,
              fixedAsOf: AS_OF,
              createdFrom: 'A1',
              dispatchedAt: '2026-11-18T04:40:00Z',
              candidate: {
                state: '候选已产出',
                at: '2026-11-18T05:05:00Z',
                ref: pin(CANDIDATE, 'cand-A2', 'rev-1'),
                artifacts: [
                  {
                    kind: '复核结果',
                    path: 'reports/ref07-a2.json',
                    digest: digestOf('artifact|reports/ref07-a2.json'),
                    state: '已登记'
                  }
                ]
              },
              check: {
                state: '未回',
                expected: 'UNKNOWN_SOURCE',
                observed: null,
                checker: null,
                receiptRef: null,
                note: '独立检查尚未回执；不得据此判定通过，也不得据此采用。'
              }
            }
          },
          B: {
            id: 'B',
            title: '采用默认来源',
            attempt: {
              id: 'B1',
              status: '已完成',
              fixedRequirementRef: reqRev1,
              fixedAsOf: '43',
              executedAt: '2026-11-18T03:32:00Z',
              candidate: {
                state: '候选已产出',
                at: '2026-11-18T03:42:00Z',
                ref: pin(CANDIDATE, 'cand-B1', 'rev-1'),
                artifacts: [
                  {
                    kind: '复核结果',
                    path: 'reports/ref07-b1.json',
                    digest: digestOf('artifact|reports/ref07-b1.json'),
                    state: '已登记'
                  }
                ]
              },
              check: {
                state: '失败',
                expected: 'UNKNOWN_SOURCE',
                observed: '默认来源',
                checker: 'v1.5',
                receiptRef: pin(RECEIPT, 'check-B1', 'rev-1'),
                checkedAt: '2026-11-18T03:58:00Z',
                evidenceRef: pin('execution_flow_check_root', 'root-B1', 'rev-1'),
                expectedSource: '项目需求 rev-1 · 来源缺失例外',
                observedSource: 'reports/ref07-b1.json · 来源未登记的记录',
                analystNote: '为来源缺失的记录填入了默认来源。检查器版本 v1.5 与 A1 的 v1.4 不同，两份观察暂不可比。'
              }
            },
            adoption: {
              state: '待评',
              sameRev: 'rev-1 同号（项目需求 rev-1；不是模块说明 rev-1）',
              note: 'B1 检查失败，不能进入采用准备。'
            }
          }
        },
        humanDecision: {
          state: '待人工决定',
          owner: '资料复核组 · 值班组长',
          at: '2026-11-18T05:50:00Z',
          note: 'A1 已通过独立检查但未采用；A2 候选已出、检查未回；B1 失败且检查器版本不同。'
        },
        effect: {
          state: 'unknown',
          reason: '尚未形成项目组合采用，也未请求部署；外部效果不可判定。'
        },
        comparison: {
          state: '不可比',
          reason: 'A1 与 B1 的检查器版本不同（v1.4 / v1.5）；仅可分别阅读观察，暂不能判定策略优劣。',
          differingFields: ['checker', 'observed'],
          sharedFields: ['expected', 'fixedRequirementRef', 'sample']
        },
        coverage: {
          state: 'partial',
          read: '已读批次、A1/A2/B1 尝试、候选与两份检查回执。',
          notRead: unknown('执行包、真实派发与宿主接收回执未在本样例提供。')
        }
      },
      {
        executionId: 'exec-archive-combo-01',
        workId: 'work-archive-ref07',
        workTitle: 'REF-07 复核（历史归档 › 资料复核）',
        mode: '正式执行',
        readAsOf: AS_OF,
        readAt: '2026-11-18T16:40:00Z',
        formalTask: {
          taskId: 'task-archive-combo',
          taskRef: pin(TASK, 'task-archive-combo', 'rev-2'),
          phase: 'delivery_ready',
          phaseLabel: '待交付',
          frozenAt: '2026-11-16T06:00:00Z',
          frozenBy: '历史归档组 · 组长',
          scope: '旧归档批次与新口径对照；采用组合已登记，外部效果未取得。'
        },
        batch: {
          id: 'batch-archive-01',
          title: '归档口径组合联验',
          at: '2026-11-16T06:05:00Z',
          watermark: '41'
        },
        strategies: {
          A: {
            id: 'A',
            title: '按默认来源归档',
            attempt: {
              id: 'C1',
              status: '已完成',
              fixedRequirementRef: reqRev1,
              fixedAsOf: '41',
              executedAt: '2026-11-16T06:40:00Z',
              candidate: {
                state: '候选已产出',
                at: '2026-11-16T06:50:00Z',
                ref: pin(CANDIDATE, 'cand-C1', 'rev-1'),
                artifacts: [
                  {
                    kind: '归档清单',
                    path: 'archive/c1.json',
                    digest: digestOf('artifact|archive/c1.json'),
                    state: '已登记'
                  }
                ]
              },
              check: {
                state: '通过',
                expected: '默认分组与归档清单一致',
                observed: '默认分组与归档清单一致',
                checker: 'v1.2',
                receiptRef: pin(RECEIPT, 'check-C1', 'rev-1'),
                checkedAt: '2026-11-16T07:00:00Z',
                evidenceRef: pin('execution_flow_check_root', 'root-C1', 'rev-1'),
                analystNote: '旧口径归档字段与清单一致。'
              }
            },
            adoption: {
              state: '已采用',
              sameRev: 'rev-1 同号（项目需求 rev-1；不是归档模块说明 rev-1）',
              decidedAt: '2026-11-16T09:30:00Z',
              decidedBy: '历史归档组 · 组长',
              combinationLockRef: pin(LOCK, 'combo-archive-01', 'rev-1'),
              note: '采用精确组合锁；决定与锁各自保留。'
            }
          },
          B: {
            id: 'B',
            title: '按登记来源归档',
            attempt: {
              id: 'D1',
              status: '已完成',
              fixedRequirementRef: reqRev1,
              fixedAsOf: '41',
              executedAt: '2026-11-16T06:42:00Z',
              candidate: {
                state: '候选已产出',
                at: '2026-11-16T06:52:00Z',
                ref: pin(CANDIDATE, 'cand-D1', 'rev-1'),
                artifacts: [
                  {
                    kind: '归档清单',
                    path: 'archive/d1.json',
                    digest: digestOf('artifact|archive/d1.json'),
                    state: '已登记'
                  }
                ]
              },
              check: {
                state: '失败',
                expected: '资料按已登记的来源归档',
                observed: '有 2 条记录使用了默认来源',
                checker: 'v1.2',
                receiptRef: pin(RECEIPT, 'check-D1', 'rev-1'),
                checkedAt: '2026-11-16T07:02:00Z',
                evidenceRef: pin('execution_flow_check_root', 'root-D1', 'rev-1'),
                analystNote: '对照批次未通过；旧口径 A 已采用，B 保留待评与复验。'
              }
            },
            adoption: {
              state: '待评',
              sameRev: 'rev-1 同号（项目需求 rev-1；不是归档模块说明 rev-1）',
              note: '未通过，不进入采用准备。'
            }
          }
        },
        humanDecision: {
          state: '已批准采用',
          owner: '历史归档组 · 组长',
          at: '2026-11-16T09:30:00Z',
          note: '采用 A 策略的归档组合；B 策略保留待评。决定记录与组合锁分别可查。'
        },
        effect: {
          state: 'unknown',
          reason: '采用锁已登记，但部署与合并操作尚未请求；外部效果没有回执，不能写成已生效。'
        },
        combinationLock: {
          state: '已采用',
          ref: pin(LOCK, 'combo-archive-01', 'rev-1'),
          adoptedAt: '2026-11-16T09:30:00Z',
          adoptedBy: '历史归档组 · 组长',
          previousRef: null
        },
        coverage: {
          state: 'partial',
          read: '已读批次、C1/D1 尝试、候选、两份检查与组合采用锁。',
          notRead: unknown('部署与合并回执未提供；外部效果保持未知。')
        }
      }
    ];

    // ---------- 版本：项目需求修订轨迹、条款对照、组合锁与同号异物 ----------
    var moduleVersions = businessModules.map(function (module) {
      return {
        moduleId: module.id,
        name: module.name,
        version: module.version,
        versionKind: module.versionKind,
        ref: pin(PRESENTATION, module.id, module.version),
        semanticRef: pin(MODULE, module.id, module.version),
        requirementRef: module.requirementRef,
        archived: module.archived,
        current: true
      };
    });

    var versions = {
      readAsOf: AS_OF,
      readAt: '2026-11-18T17:20:00Z',
      projectRequirement: {
        objectId: reqOverview,
        current: {
          revisionId: 'rev-2',
          title: '按已登记的来源分组',
          state: '项目现行',
          ref: reqRev2,
          publishedAt: '2026-11-17T08:40:00Z',
          asOf: AS_OF,
          summary: '沿用第 1 版口径，补记登记来源的负责组。'
        },
        received: {
          revisionId: 'rev-3',
          title: '补记生效区间',
          state: '已收到通知未同步',
          receivedAt: '2026-11-18T00:20:00Z',
          reason: 'rev-3 已到达 Store，但当前会话未同步；页首仍按 rev-2 / #47 读取。',
          ref: unknown('rev-3 的精确引用与正文尚未同步读取。')
        },
        history: [
          {
            revisionId: 'rev-1',
            title: '来源规则',
            state: '历史修订',
            ref: reqRev1,
            publishedAt: '2026-11-15T10:00:00Z',
            summary: '资料汇总按已登记的来源分组。缺少来源时标记为未知。'
          },
          {
            revisionId: 'rev-2',
            title: '补记来源责任',
            state: '项目现行',
            ref: reqRev2,
            publishedAt: '2026-11-17T08:40:00Z',
            summary: '沿用第 1 版口径，补记逐项登记来源的负责组。'
          },
          {
            revisionId: 'rev-3',
            title: '补记生效区间',
            state: '已收到通知未同步',
            ref: unknown('rev-3 的精确引用与正文尚未同步读取。'),
            publishedAt: '2026-11-18T00:20:00Z',
            summary: unknown('只收到 rev-3 的更新通知标题，条款正文尚不可读。')
          }
        ]
      },
      clauses: [
        {
          key: 'basis',
          label: '分组依据',
          rev1: '按已登记的来源分组。',
          rev2: '按已登记的来源分组。',
          rev3: unknown('rev-3 正文未同步，不能从通知标题推定条款内容。')
        },
        {
          key: 'missing-source',
          label: '缺少来源',
          rev1: '缺少来源时标记为未知，不套用默认来源。',
          rev2: '缺少来源时标记为未知，不套用默认来源。',
          rev3: unknown('rev-3 正文未同步，不能从通知标题推定条款内容。')
        },
        {
          key: 'source-owner',
          label: '来源责任',
          rev1: null,
          rev2: '记录待补来源及其负责组。',
          rev3: unknown('rev-3 正文未同步；rev-1 是否单列来源责任属于已知缺失。'),
          absence: {
            rev1: 'rev-1 未单列来源责任条款（已知缺失，不是未读取）。'
          }
        },
        {
          key: 'dst',
          label: '归档样本复验',
          rev1: null,
          rev2: null,
          rev3: unknown('rev-3 正文未同步；rev-2 的正文未包含归档样本条款，不能推定 rev-3 一定新增。'),
          absence: {
            rev1: 'rev-1 未包含归档样本条款（已知缺失）。',
            rev2: 'rev-2 未包含归档样本条款（已知缺失）。'
          }
        }
      ],
      affectedWorks: [
        {
          workId: 'work-review',
          reason: '工作固定 rev-1，项目现行 rev-2。',
          action: '继续按 rev-1 读取；另起尝试时可显式使用 rev-2。'
        },
        {
          workId: 'work-report-ref07',
          reason: '工作固定 rev-1，项目现行 rev-2。',
          action: '复核结论需写明本次依据版本。'
        },
        {
          workId: 'work-capture-tz',
          reason: '协作方沿用主责工作固定 rev-1；来源责任字段来自 rev-2。',
          action: '补记来源责任时注明属于 rev-2 要求。'
        },
        {
          workId: 'work-archive-ref07',
          reason: '归档模块固定项目需求 rev-1。',
          action: '旧口径继续可读；新口径另行复验。'
        }
      ],
      affectedAttempts: [
        {
          workId: 'work-review',
          attemptId: 'A1',
          fixedRevision: 'rev-1',
          asOf: '43',
          state: '可回读',
          note: '重放保持原输入；检查器 v1.4 回执可查。'
        },
        {
          workId: 'work-review',
          attemptId: 'A2',
          fixedRevision: 'rev-2',
          asOf: '47',
          state: '可回读',
          note: '新尝试使用 rev-2；候选已产出，独立检查未回。'
        },
        {
          workId: 'work-review',
          attemptId: 'B1',
          fixedRevision: 'rev-1',
          asOf: '43',
          state: '可回读',
          note: '检查器 v1.5；观察与 A1 不可直接比较。'
        },
        {
          workId: 'work-archive-ref07',
          attemptId: 'C1',
          fixedRevision: 'rev-1',
          asOf: '41',
          state: '可回读',
          note: '已采用组合的来源尝试。'
        }
      ],
      moduleVersions: moduleVersions,
      workRevisions: works.map(function (work) {
        return {
          workId: work.id,
          fixed: work.fixedRequirementRef,
          current: work.currentRequirementRef,
          state: work.basisState
        };
      }),
      combination: {
        candidate: {
          id: 'combo-daily-02',
          state: '资格待核',
          ref: pin(COMBO, 'combo-daily-02', 'rev-1'),
          proposedAt: '2026-11-18T05:30:00Z',
          proposedBy: '资料复核组 · 值班组长',
          included: [
            { moduleId: 'module-report', packageRef: pin(PACKAGE, 'pkg-report-a', 'rev-1'), version: '1.2.0' },
            { moduleId: 'module-capture', packageRef: pin(PACKAGE, 'pkg-capture-110', 'rev-1'), version: '1.1.0' }
          ],
          uncovered: ['历史归档', '历史归档 › 资料复核', '项目资料'],
          reason: '缺少整合包 C 的独立联验；A/B 旧检查不能替代组合联验。',
          evidence: unknown('组合候选的逐项独立联验回执尚未取得。')
        },
        adopted: {
          id: 'combo-archive-01',
          state: '已采用',
          ref: pin(LOCK, 'combo-archive-01', 'rev-1'),
          adoptedAt: '2026-11-16T09:30:00Z',
          adoptedBy: '历史归档组 · 组长',
          included: [
            { moduleId: 'module-archive-report', packageRef: pin(PACKAGE, 'pkg-archive-120', 'rev-1'), version: '1.2.0' },
            { moduleId: 'module-capture', packageRef: pin(PACKAGE, 'pkg-capture-110', 'rev-1'), version: '1.1.0' }
          ],
          previousRef: null,
          effect: unknown('采用锁已登记，但部署与合并操作尚未请求，外部效果无回执。')
        }
      },
      sameRev: {
        note: '版本号不是全局身份；rev-1、1.2.0 等标签会在不同资料类型或同类型不同内容之间重号，必须按对象类型 + 对象 ID + 修订号 + 摘要读取。',
        items: [
          {
            label: '项目需求 rev-1 ≠ 模块说明 rev-1',
            left: { label: '项目需求 rev-1', ref: reqRev1 },
            right: { label: '资料复核 · 模块说明 rev-1', ref: pin(PRESENTATION, 'module-report', 'rev-1') },
            note: '两个 rev-1 属于不同资料类型，同名修订号不能配对。'
          },
          {
            label: '模块包 1.2.0 内容不同',
            left: { label: '资料复核 策略 A 包 1.2.0', ref: pin(PACKAGE, 'pkg-report-a', 'rev-1') },
            right: { label: '资料复核 策略 B 包 1.2.0', ref: pin(PACKAGE, 'pkg-report-b', 'rev-1') },
            note: '同模块、同版本号、内容不同；需按包引用与摘要另取版本。'
          },
          {
            label: '同一项目需求 rev-1 被不同对象固定',
            left: { label: '工作 work-review 固定项目需求 rev-1', ref: reqRev1 },
            right: { label: '历史归档 › 资料复核 固定项目需求 rev-1', ref: reqRev1 },
            note: '两者指向同一项目需求修订，但固定它的对象不同；按工作或模块各自的依据字段读取，不能按修订号合并。'
          }
        ]
      }
    };

    // ---------- 学习：同名错误两次发生 + 技能观察（效果未知） ----------
    var learning = {
      exampleFailure: {
        sessionId: 'session-check',
        turn: 4,
        at: '2026-11-18T05:20:00Z',
        request: '按登记资料复核 REF-07，保留来源字段的缺失状态。',
        attemptId: 'B1',
        receiptRef: pin(RECEIPT, 'check-B1', 'rev-1'),
        diagnosis: { category: 'method', reason: '方案套用了默认来源，掩盖了实际的缺失值。' },
        repair: { summary: '先检查是否有登记来源。字段为空时保留未知。', ref: reqRev2 },
        recheck: { summary: 'REF-07 的独立检查返回未知来源，覆盖范围仅为这一条示例样本。', ref: pin(RECEIPT, 'check-A1', 'rev-1') }
      },
      errors: [
        {
          id: 'err-source-default-design-3',
          title: '用默认来源补齐来源字段',
          occurrence: {
            sessionId: 'session-design',
            turn: 3,
            at: '2026-11-17T09:40:00Z',
            sourceRange: '口径讨论 · 回合 3 · 单条消息'
          },
          scope: '口径讨论中的主张（回合 3，单条消息）',
          description: '讨论中曾把默认来源填给 REF-07，与例外条款冲突。',
          detection: {
            kind: '独立复验',
            state: '已登记',
            ref: pin(RECEIPT, 'check-B1', 'rev-1'),
            note: 'B1 检查回执记录了同类的采用默认来源观察。'
          },
          fix: {
            state: '已登记规则',
            label: '缺少来源只标未知',
            ref: reqRev2
          },
          independentCheck: {
            state: '已通过',
            attemptId: 'A1',
            ref: pin(RECEIPT, 'check-A1', 'rev-1'),
            note: 'A1 独立检查通过，但只覆盖 REF-07 单样本。'
          },
          recurrence: unknown('尚无跨回合重复的独立证据；本样例只有一次同类观察。')
        },
        {
          id: 'err-source-default-check-2',
          title: '用默认来源补齐来源字段',
          occurrence: {
            sessionId: 'session-check',
            turn: 2,
            at: '2026-11-18T03:55:00Z',
            sourceRange: 'REF-07 复验 · 回合 2 · 检查回执附注'
          },
          scope: 'REF-07 复验 · B1 检查（检查器 v1.5）',
          description: 'B1 的示例输出把默认来源填到了来源缺失的条目。',
          detection: {
            kind: '独立检查回执',
            state: '已登记',
            ref: pin(RECEIPT, 'check-B1', 'rev-1'),
            note: '回执记录预期 UNKNOWN_SOURCE、实得日期。'
          },
          fix: {
            state: '已提出待复验',
            label: '保留缺失来源，不得填空',
            ref: unknown('修复后的独立复验回执尚未取得，不能写成已修复。')
          },
          independentCheck: unknown('该次发生的独立复验尚未完成。'),
          recurrence: unknown('两次同名错误分属不同会话与回合；是否再次出现尚无可比记录。')
        }
      ],
      skills: [
        {
          id: 'skill-source-missing-check',
          name: '缺失来源样本检查法',
          version: '1.3.0',
          scope: 'project',
          versionRef: pin('skill', 'skill-source-missing-check', 'rev-3'),
          summary: '复核缺少来源的样本，保留未知值并登记独立检查。',
          assessment: {
            correctness: { score: 2, reason: '示例中的两次独立检查均保留了未知来源，符合预期。' },
            applicability: { score: 2, reason: '先核实样本确实缺少登记来源。',
              conditions: '原始记录可回读，来源字段为空。', exclusions: '原始记录不可回读的条目。' },
            reuse_benefit: { score: 2, reason: '两批样本分别复验，依据相同，使用检查法后耗时更短。',
              comparisons: [
                { id: 'control-daily', withoutSkill: 19, withSkill: 11, unit: '分钟' },
                { id: 'control-capture', withoutSkill: 16, withSkill: 10, unit: '分钟' }
              ] },
            maintainability: { score: 2, reason: '来源规则更新时，只需同步样本及验收期望。' }
          },
          publishedAt: '2026-11-10T09:00:00Z',
          triggers: ['样本可回读但缺少来源', '输出值与验收期望不一致'],
          usedIn: [
            {
              sessionId: 'session-check',
              turn: 1,
              attemptId: 'A1',
              at: '2026-11-17T15:10:00Z'
            },
            { sessionId: 'session-tz', turn: 2, at: '2026-11-18T06:00:00Z' }
          ],
          revisions: ['1.2.0', '1.3.0'],
          effect: { measured: true, note: '两组同条件对照分别测量了复验耗时。' }
        },
        {
          id: 'skill-handoff-cite',
          name: '原句交接与引用检查法',
          version: '2.0.0',
          scope: 'shared',
          versionRef: pin('skill', 'skill-handoff-cite', 'rev-2'),
          summary: '将原句、例外与未决异议交给接收对话，保留可核查的来源。',
          assessment: {
            correctness: { score: 1, reason: '原句与例外已核对；接收方是否已读仍待确认。' },
            applicability: { score: 2, reason: '适合需要精确引用的跨对话交接。',
              conditions: '双方都有来源记录的访问权限。', exclusions: '来源不可读或仅有二手摘要。' },
            reuse_benefit: { score: null, nullReasons: ['no_control'], reason: '已登记交接时间，仍需采集同条件下未使用 Skill 的记录。' },
            maintainability: { score: 1, reason: '来源版本变化时，要重新核对引用与例外。' }
          },
          publishedAt: '2026-11-12T10:00:00Z',
          triggers: ['把主张、例外或未决异议交给另一段对话', '需要核对接收方是否读到指定片段'],
          usedIn: [
            {
              sessionId: 'session-design',
              turn: 7,
              at: '2026-11-18T02:15:00Z'
            }
          ],
          revisions: ['1.0.0', '2.0.0'],
          effect: unknown('只登记一次交接；送达与回合消费回执未知，无法评估效果。')
        }
      ]
    };

    // ---------- 首页“待我处理”4 项：谁在等什么、影响版本、动作 ----------
    var attention = [
      {
        id: 'att-tz',
        title: '核对两份资料的来源',
        waiting: {
          who: '资料整理',
          what: '认领交付项 di-source，补充资料的来源登记'
        },
        waitingLabel: '等资料整理认领',
        affects: {
          workId: 'work-review',
          version: '项目需求 rev-2 / 工作固定 rev-1',
          asOf: AS_OF
        },
        action: { label: '查看来源交接', type: 'open-work', target: 'work-review' },
        reason: '交付项 di-source 已接手，但来源表尚未交付。',
        state: '待处理'
      },
      {
        id: 'att-decision',
        title: 'A1 候选待人工决定',
        waiting: {
          who: '资料复核组 · 值班组长',
          what: '决定是否采用 A1 候选（已通过 v1.4 独立检查）'
        },
        waitingLabel: '等人工采用决定',
        affects: {
          workId: 'work-review',
          executionId: 'exec-review-01',
          version: '工作固定 rev-1 / 检查器 v1.4',
          asOf: AS_OF
        },
        action: { label: '审阅候选', type: 'open-execution', target: 'exec-review-01' },
        reason: '已通过独立检查但未采用；B1 检查器版本不同，暂不可比。',
        state: '待处理'
      },
      {
        id: 'att-rev3',
        title: '项目需求 rev-3 已收到未同步',
        waiting: {
          who: '项目负责人',
          what: '确认是否同步 rev-3 并切换读取水位'
        },
        waitingLabel: '等版本同步确认',
        affects: {
          version: '项目需求 rev-2 → rev-3',
          asOf: AS_OF
        },
        action: { label: '对照版本', type: 'open-versions', target: 'versions' },
        reason: '只收到更新通知，正文未同步；页面仍按 #47 读取。',
        state: '待处理'
      },
      {
        id: 'att-empty',
        title: '归档组空会话缺少用途',
        waiting: {
          who: '历史归档 › 资料复核',
          what: '补齐空会话的用途与待复验内容'
        },
        waitingLabel: '等归档组补全会话',
        affects: {
          workId: 'work-archive-ref07',
          version: '模块说明 rev-1',
          asOf: AS_OF
        },
        action: { label: '打开空会话', type: 'open-conversation', target: 'session-archive-empty' },
        reason: '会话已绑定但尚无回合，选会话只能靠标题。',
        state: '待补充'
      }
    ];

    // ---------- 覆盖与未知：不伪造批准、送达、采用与效果 ----------
    var coverage = {
      state: 'partial',
      asOf: AS_OF,
      readAt: '2026-11-18T17:20:00Z',
      readScope: [
        '项目目标、完成条件与排除项',
        '9 个业务模块及其依赖、依据版本与负责人字段',
        '6 项工作、交付项、等待方与下一步',
        '7 条模块对话、14 个可见回合及引用片段',
        '2 个正式执行对象及其候选、检查、采用与效果字段',
        '项目需求 rev-1、rev-2 与 rev-3 通知',
        '错误两次发生、2 条技能观察',
        '4 项待我处理'
      ],
      truncated: [],
      notIncluded: [
        unknown('宿主真实消息正文：样例回合文本是业务化示例，不是宿主原始消息。'),
        unknown('交接的送达与回合消费：宿主 send 不可用，只登记了交接，未取得送达或消费回执。'),
        unknown('人工批准与外部部署效果：样例没有审批记录；部署未请求，外部效果无回执。'),
        unknown('模块绑定能力：project.capabilities.moduleBinding 为 unknown，未实机核对。'),
        unknown('跨项目对照：只读取了本项目 #47 水位，没有其他项目或 Store 的样本。')
      ]
    };

    var fixtureStats = {
      modules: businessModules.length,
      moduleRelations: businessModules.reduce(function (total, module) { return total + module.dependencies.length; }, 0),
      works: works.length,
      conversations: conversations.length,
      turns: conversations.reduce(function (total, conversation) { return total + conversation.turns.length; }, 0),
      executions: executions.length,
      strategies: executions.reduce(function (total, execution) { return total + Object.keys(execution.strategies).length; }, 0),
      attention: attention.length,
      errors: learning.errors.length,
      skills: learning.skills.length,
      requirements: versions.projectRequirement.history.length
    };

    var project = {
      projectId: PROJECT_ID,
      storeId: STORE_ID,
      name: '项目资料复核',
      asOf: AS_OF,
      goal: {
        title: '交付可追溯到登记来源的资料汇总',
        text: '项目资料组负责整理可追溯的资料汇总。每条记录都应能追溯到原文与使用的来源。缺少来源的条目标记为未知，交由责任组补充。',
        criteria: [
          '每条汇总可回溯到原始记录与登记来源。',
          '按已登记的来源分组，缺少来源的条目标记为未知。',
          '按资料登记来源和补记责任，可查到负责组及生效范围。',
          '规则变更后，旧尝试仍可回读当时的依据。'
        ],
        exclusions: [
          '不把默认值当作来源凭据。',
          '不改写已归档的原始材料。',
          '不在未取得独立检查回执时标记候选通过。'
        ]
      },
      requirement: {
        objectId: reqOverview,
        ref: reqRev2,
        title: '按已登记的来源分组',
        state: '项目现行',
        goal: '统一资料的来源登记规则，并明确缺少来源的条目由谁补充。',
        criteria: [
          '按已登记的来源分组。',
          '缺少来源时标记为未知，不套用默认来源。',
          '记录待补来源及其负责组。'
        ],
        exclusions: [
          '不用默认值替代已登记来源。',
          '不为缺少来源的记录自动补默认值。'
        ],
        revisionLabel: 'rev-2',
        receivedRevision: {
          revisionId: 'rev-3',
          state: '已收到通知未同步',
          receivedAt: '2026-11-18T00:20:00Z',
          reason: '通知已到，正文未同步；页首仍显示 rev-2 / #47。'
        }
      },
      documents: [
        {
          id: 'project-requirement',
          kind: '项目需求',
          title: '项目资料复核 · 项目需求',
          fixedRef: reqRev1,
          currentRef: reqRev2,
          currentAsOf: AS_OF
        },
        {
          id: 'project-architecture',
          kind: '项目架构',
          title: '项目资料复核 · 项目架构',
          ref: projectArchitectureRef,
          currentAsOf: AS_OF
        }
      ],
      host: {
        name: 'DSH Web 工作台（本地安装版）',
        directory: 'store-daily-report',
        projectId: PROJECT_ID,
        storeId: STORE_ID
      },
      capabilities: {
        send: 'unavailable',
        createConversation: 'available',
        openSession: 'available',
        readHostTurns: 'available',
        moduleBinding: 'unknown'
      },
      capabilityNotes: [
        { key: 'send', state: 'unavailable', reason: '当前宿主须由用户在原生会话发送；工作台只能登记交接。' },
        { key: 'createConversation', state: 'available', reason: '可在模块内新建并绑定宿主会话。' },
        { key: 'openSession', state: 'available', reason: '可打开已绑定的原生会话。' },
        { key: 'readHostTurns', state: 'available', reason: '可读已获准的原生回合片段。' },
        { key: 'moduleBinding', state: 'unknown', reason: '宿主未声明模块绑定能力；本样例未实机核对。' }
      ]
    };

    return {
      meta: {
        schema: 'module-ide-fixture/1',
        fixtureId: 'store-daily-report-v3',
        label: '示例数据 · 非真实项目',
        fixtureVersion: '3.0.0',
        generatedAt: '2026-11-18T17:20:00Z',
        deterministic: true,
        readOnly: true,
        note: '来源复核示例。字段到产品投影的映射见 fixtures.md。',
        sourceNote: '依据模块 IDE 界面规范构造的合成示例，各状态仅演示界面行为。',
        asOf: AS_OF
      },
      project: project,
      businessModules: businessModules,
      works: works,
      conversations: conversations,
      executions: executions,
      versions: versions,
      learning: learning,
      attention: attention,
      coverage: coverage,
      fixtureStats: fixtureStats
    };
  }

  function createIdeFixture() {
    // 每次返回全新纯数据对象：只用 JSON 深拷贝，避免调用方改动共享状态。
    return JSON.parse(JSON.stringify(build()));
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.createIdeFixture = createIdeFixture;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createIdeFixture: createIdeFixture };
  }
})();
