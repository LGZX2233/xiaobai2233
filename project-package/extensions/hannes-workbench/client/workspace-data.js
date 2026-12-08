// Deliberately synthetic records. These never backfill a connected project.
export const DEMO_WORKSPACE = {
  source: 'preview', asOf: '48', windowLabels:['09:00','09:30','10:00','10:30'], observedAt: '2026-10-17T10:30:00+08:00',
  goal: { id:'GOAL-01', revision:'r3', title:'交付可复核的项目报告', text:'整理原始数据，完成报告和图表，保留可复核的检查证据，在人工审阅后交付固定文件清单。', criteria:['报告与图表来源可追溯','三个必需检查全部通过','交付内容与批准快照一致'], exclusions:['不覆盖原始数据','未批准前不写入交付目标'] },
  conversations: [
    {id:'conversation-report',title:'报告交付与复核',status:'human',phase:'人工审阅',taskIds:['report-bundle','figure-pack'],updated:'10:28',range:[12,88],steps:[['需求',12,20],['方案',20,27],['执行',27,65],['检查',65,78],['审阅',78,88]],next:'审阅固定交付快照',binding:'verified'},
    {id:'conversation-data',title:'数据清洗与验证',status:'running',phase:'独立检查',taskIds:['data-clean','source-map'],updated:'10:30',range:[24,98],steps:[['需求',24,33],['方案',33,40],['执行',40,82],['检查',82,98]],next:'核对缺失值处理结果',binding:'verified'},
    {id:'conversation-export',title:'外部归档效果确认',status:'unknown',phase:'等待观察',taskIds:['archive-check'],updated:'10:21',range:[6,76],steps:[['需求',6,15],['执行',15,47],['交付',47,65],['待确认',65,76]],next:'读取原操作回执',binding:'verified'},
    {id:'conversation-plan',title:'可视化方案探索',status:'planning',phase:'方案选择',taskIds:['visual-design'],updated:'10:16',range:[47,80],steps:[['需求',47,58],['方案',58,80]],next:'选择图表生成路径',binding:'verified'},
    {id:'conversation-done',title:'来源索引整理',status:'completed',phase:'已收尾',taskIds:['provenance-index'],updated:'09:58',range:[0,42],steps:[['需求',0,9],['执行',9,29],['检查',29,36],['完成',36,42]],next:'全部记录已归档',binding:'verified'},
  ],
  tasks: [
    {id:'report-bundle',conversationId:'conversation-report',title:'报告交付包',revision:'r3',status:'human',module:'K-DELIVERY',requirementIds:['REQ-01','REQ-02','REQ-03'],planIds:['plan-safe','plan-fast','plan-external'],selectedPlan:'plan-safe',selectedCandidate:'attempt-b',approval:{state:'pending',snapshotId:'snapshot-9ab4c0e7'},delivery:{state:'prepared'},attempts:[{id:'attempt-a',status:'failed',check:'failed',duration:'42 s',plan:'plan-fast',range:[8,43]},{id:'attempt-b',status:'completed',check:'passed',duration:'57 s',plan:'plan-safe',range:[30,80]},{id:'attempt-c',status:'unknown',check:'not_run',duration:null,plan:'plan-external',range:[42,94]}],evidence:['report.md','figures.svg','verification.json'],next:'确认人工审阅结果'},
    {id:'figure-pack',conversationId:'conversation-report',title:'报告图表附件',revision:'r2',status:'completed',module:'K-EVIDENCE',requirementIds:['REQ-02'],planIds:['plan-safe'],selectedPlan:'plan-safe',attempts:[{id:'figure-1',status:'completed',check:'passed',duration:'18 s',plan:'plan-safe',range:[15,70]}],evidence:['figures.svg'],next:'等待报告统一交付'},
    {id:'data-clean',conversationId:'conversation-data',title:'清洗输入数据',revision:'r2',status:'running',module:'K-EXECUTION',requirementIds:['REQ-04','REQ-05'],planIds:['plan-safe','plan-fast'],selectedPlan:'plan-safe',attempts:[{id:'clean-1',status:'running',check:'not_run',duration:null,plan:'plan-safe',range:[20,89]}],evidence:['clean-summary.json'],next:'完成独立数据检查'},
    {id:'source-map',conversationId:'conversation-data',title:'建立来源映射',revision:'r1',status:'planning',module:'K-EVIDENCE',requirementIds:['REQ-05'],planIds:['plan-safe'],selectedPlan:null,attempts:[],evidence:[],next:'确认来源映射方案'},
    {id:'archive-check',conversationId:'conversation-export',title:'归档操作对账',revision:'r1',status:'unknown',module:'K-RECOVERY',requirementIds:['REQ-06'],planIds:['plan-observe'],selectedPlan:'plan-observe',delivery:{state:'unknown',operationId:'archive-operation-1'},attempts:[{id:'archive-1',status:'unknown',check:'not_run',duration:null,plan:'plan-observe',range:[10,78]}],evidence:['operation-receipt.json'],next:'仅观察原操作，禁止自动重试'},
    {id:'visual-design',conversationId:'conversation-plan',title:'选择图表实现路径',revision:'r1',status:'planning',module:'K-DESIGN',requirementIds:['REQ-07'],planIds:['plan-safe','plan-fast','plan-external'],selectedPlan:null,attempts:[],evidence:[],next:'比较约束后选择方案'},
    {id:'provenance-index',conversationId:'conversation-done',title:'整理来源索引',revision:'r1',status:'completed',module:'K-QUERIES',requirementIds:['REQ-05'],planIds:['plan-observe'],selectedPlan:'plan-observe',attempts:[{id:'index-1',status:'completed',check:'passed',duration:'24 s',plan:'plan-observe',range:[5,65]}],evidence:['sources.json'],next:'已完成'},
  ],
  requirements:[
    {id:'REQ-01',title:'报告正文完整',text:'交付报告包含输入说明、处理方法、结果与限制；引用原始数据来源。',required:true,status:'passed',revision:'r3',check:'结构检查与引用核对',evidence:'verification.json'},
    {id:'REQ-02',title:'图表与正文一致',text:'图表使用相同数据版本，坐标单位、图例和正文解释一致。',required:true,status:'passed',revision:'r3',check:'图表与数值交叉检查',evidence:'figures.svg'},
    {id:'REQ-03',title:'人工批准后交付',text:'只交付固定快照内的文件；批准的需求、候选、目标和规则摘要必须一致。',required:true,status:'human',revision:'r3',check:'独立人工决定',evidence:'snapshot-9ab4c0e7'},
    {id:'REQ-04',title:'原始数据保持只读',text:'清洗在独立尝试目录中进行，不覆盖输入，输出记录处理前后数量。',required:true,status:'running',revision:'r2',check:'输入摘要与输出清单核对',evidence:'clean-summary.json'},
    {id:'REQ-05',title:'来源映射可追溯',text:'每个输出关联输入版本、任务、方案、尝试和检查记录，缺口显式保留。',required:true,status:'passed',revision:'r1',check:'来源图完整性检查',evidence:'sources.json'},
    {id:'REQ-06',title:'未知效果先观察',text:'保存原操作标识和幂等键，只查询原回执或显式对账，不重新派发效果。',required:true,status:'unknown',revision:'r1',check:'原操作回执',evidence:'operation-receipt.json'},
    {id:'REQ-07',title:'图表路径可复核',text:'比较生成方式、执行范围、外部依赖与检查方法，确认后冻结派发基线。',required:true,status:'planning',revision:'r1',check:'方案与派发版本核对',evidence:null},
  ],
  plans:[
    {id:'plan-safe',title:'分阶段生成与独立复核',revision:'r2',kind:'本地执行',steps:['读取固定输入','生成候选','检查清单与数值','提交人工审阅'],scope:'独立尝试目录',checks:'结构、数值、清单分别检查',risk:'步骤较多，证据完整',external:false,budget:'6 文件 / 64 KiB',skills:['kernel-maintain-records']},
    {id:'plan-fast',title:'一次生成后集中检查',revision:'r1',kind:'本地执行',steps:['读取输入','生成全部输出','集中检查'],scope:'独立尝试目录',checks:'集中检查，失败另开尝试',risk:'检查失败时返工范围较大',external:false,budget:'6 文件 / 64 KiB',skills:[]},
    {id:'plan-external',title:'外部渲染并导入候选',revision:'r1',kind:'外部服务',steps:['准备内容','请求外部渲染','观察原操作','导入并复核'],scope:'独立目录 + 外部目标',checks:'摘要、来源、外部回执',risk:'外部效果可能需要观察与对账',external:true,budget:'费用尚未知',skills:[]},
    {id:'plan-observe',title:'读取原操作并建立对账依据',revision:'r1',kind:'只读观察',steps:['固定原操作标识','读取原回执','检查来源','记录可确认结果'],scope:'原操作只读查询',checks:'回执与来源交叉核对',risk:'可能仍无法确认外部效果',external:false,budget:'只读',skills:[]},
  ],
  versions:[
    {id:'requirements',title:'项目总需求',current:'r3',draft:'r4',module:'K-DESIGN',revisions:[{id:'r3',time:'10:10',summary:'加入交付快照与未知效果约束',state:'current',lines:['报告与图表来源可追溯','三个必需检查全部通过','交付内容与批准快照一致']},{id:'r2',time:'09:42',summary:'补充图表检查与输出预算',state:'history',lines:['报告与图表来源可追溯','输出文件不超过 6 个']},{id:'r1',time:'09:15',summary:'建立报告交付目标',state:'history',lines:['完成项目报告与图表']}]},
    {id:'design',title:'报告执行方案',current:'r2',draft:null,module:'K-DESIGN',revisions:[{id:'r2',time:'10:12',summary:'生成与检查分离',state:'current',lines:['分阶段生成候选','独立复核后人工审阅']},{id:'r1',time:'09:31',summary:'一次生成集中检查',state:'history',lines:['一次生成报告和图表','统一检查输出']}]},
    {id:'rules',title:'执行规则',current:'r2',draft:null,module:'K-RULES',revisions:[{id:'r2',time:'10:08',summary:'保留 unknown 并限制外部交付',state:'current',lines:['只写独立尝试目录','unknown 先观察','交付必须独立批准']},{id:'r1',time:'09:20',summary:'设置执行目录',state:'history',lines:['只写独立尝试目录']}]},
  ],
  backups:[{id:'backup-48',title:'当前检查点',seq:'48',time:'10:30',digest:'ad4b6c51',state:'ready'},{id:'backup-24',title:'方案确认后',seq:'24',time:'09:48',digest:'b61e4a8c',state:'ready'}],
};
export const STATUS = {running:'执行中',human:'待审阅',unknown:'待确认',planning:'待选择',completed:'已完成',passed:'通过',failed:'失败',not_run:'未检查',current:'当前',history:'历史',ready:'可核验'};
const PREVIEW_ARTIFACTS={
  'report-bundle':[{name:'report.md',purpose:'报告正文（示例）'},{name:'figures.svg',purpose:'报告图表（示例）'},{name:'verification.json',purpose:'结构化检查记录（示例）'}],
  'figure-pack':[{name:'figures.svg',purpose:'报告图表附件（示例）'}],
  'archive-check':[{name:'operation-receipt.json',purpose:'原操作回执（示例）'}],
};
export function selectWorkspace(preview,projectKey,remote){if(!preview)return remote??null;if(projectKey!=='delivery-example')return {source:'preview',conversations:[],tasks:[],requirements:[],plans:[],versions:[],backups:[]};const copy=structuredClone(DEMO_WORKSPACE);for(const task of copy.tasks)task.artifacts=structuredClone(PREVIEW_ARTIFACTS[task.id]??[]);return copy;}
export function workspaceCounts(data){const list=data?.conversations??[];return {all:list.length,running:list.filter(x=>x.status==='running').length,human:list.filter(x=>x.status==='human').length,unknown:list.filter(x=>x.status==='unknown').length,planning:list.filter(x=>x.status==='planning').length,completed:list.filter(x=>x.status==='completed').length,active:list.filter(x=>x.status!=='completed').length}}
export function taskFor(data,id){return data?.tasks?.find(x=>x.id===id)}
export function conversationFor(data,id){return data?.conversations?.find(x=>x.id===id)}
export function restoreDiff(object,sourceId){const source=object.revisions.find(r=>r.id===sourceId),current=object.revisions.find(r=>r.id===object.current);if(!source||!current)throw new Error('版本不存在');return {added:source.lines.filter(x=>!current.lines.includes(x)),removed:current.lines.filter(x=>!source.lines.includes(x)),unchanged:source.lines.filter(x=>current.lines.includes(x))}}
