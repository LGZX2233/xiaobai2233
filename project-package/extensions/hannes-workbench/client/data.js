export const GROUPS = [
  { id:'board', label:'工作台', items:[['pulse','工作台总览'],['board','看板 / 待我决定'],['tasks','任务列表']] },
  { id:'project', label:'项目空间', items:[['overview','项目总览'],['records','项目记录（L0/L1）'],['modules','模块关系'],['requirements','总需求与约束'],['versions','资料与版本']] },
  { id:'insight', label:'依据与证据', items:[['current-basis','当前依据 / 架构影响'],['execution-evidence','执行证据 / 方案差异']] },
  { id:'work', label:'执行工作', items:[['conversations','对话工作'],['dispatch','方案与派发'],['execution','尝试与验收'],['compare','候选比较'],['delivery','交付与审阅']] },
  { id:'facts', label:'事实与追溯', items:[['lifecycle','生命周期记录'],['outputs','制品与归档'],['trace','证据追溯'],['events','事件与来源'],['recovery','备份与恢复']] },
  { id:'experience', label:'经验与上下文', items:[['context','上下文装配'],['skills','技能库'],['knowledge','知识与方法'],['errors','错误库']] },
  { id:'governance', label:'接入与治理', items:[['conversation','对话控制'],['capabilities','能力与环境']] },
];
export const LABELS = Object.fromEntries(GROUPS.flatMap(g=>g.items));
export const STATES = { completed:'执行完成',failed:'失败',unknown:'待确认',passed:'通过',incomplete:'未齐备',not_run:'未检查',pending:'待审阅',approved:'已批准',rejected:'已拒绝',superseded:'已失效',applied:'已生效',running:'执行中',ready:'就绪',unavailable:'未接入',current:'当前',stale:'已过期',planned:'待执行',cancelled:'已取消',cancel_pending:'取消待确认',directory_only:'目录隔离',production:'生产',test:'测试' };
export const ROLES = {
  'K-ROOT':['项目交付治理','运行流程与事实账本的共同边界','bootstrap.py'],
  'K-CORE':['用例与接口','需求到交付的受控流程','application/'],
  'K-ORCHESTRATION':['跨阶段执行编排','派发、任务、尝试与交付间的精确引用','application/execution_flow/'],
  'K-DATA':['项目事实','版本、来源、制品、查询与恢复','data/'],
  'K-EXTENSIONS':['可选能力','上下文、语料与记录工作流','knowledge/'],
  'K-BOOTSTRAP':['显式组合','装配服务、可信入口和已配置 provider','bootstrap.py'],
  'K-CONTRACTS':['协议与版本','冻结输入、对象引用、摘要及错误码','contracts/'],
  'K-RPC':['可信调用','按项目、身份与能力校验命令和查询','interfaces/rpc/'],
  'K-BRIDGE':['宿主连接','分帧、响应匹配、超时与原键回执','bridge/protocol/client.mjs'],
  'K-DESIGN':['需求与派发','草稿与确认分离，冻结执行依据','application/design/service.py'],
  'K-RULES':['约束规则','预览影响，显式发布规则版本','domain/design/rules.py'],
  'K-ENVIRONMENT':['环境事实','保存实测、缺失与未知环境事实','application/environment_service.py'],
  'K-EXECUTION':['执行尝试','先记录意图，再启动并结算真实结果','application/attempt/service.py'],
  'K-DELIVERY':['验收与交付','固定候选、人工审阅与效果观察','application/delivery/service.py'],
  'K-STORAGE':['项目存储','SQLite 身份、迁移与协作维护','data/store/store.py'],
  'K-LEDGER':['不可变账本','revision、head、事务、审计及幂等回执','data/store/uow.py'],
  'K-IDENTITY':['身份与绑定','独立身份库和跨库对账','data/identity/registry.py'],
  'K-EVIDENCE':['证据与输出','真实字节、来源、清单及归档回执','application/output_records.py'],
  'K-RECOVERY':['备份与恢复','一致备份、校验与隔离恢复','evidence/recovery.py'],
  'K-QUERIES':['查询与追溯','固定水位、完整性、覆盖及关系追溯','data/queries/service.py'],
  'K-LEGACY':['旧数据导入','只允许测试模式的可信快照迁移','migration/legacy/'],
  'K-KNOWLEDGE':['上下文与知识','来源预算、使用反馈与人工提升','knowledge/service.py'],
  'K-CORPUS':['样本与导出','默认关闭，逐样本审核与独立授权','corpus/service.py'],
  'K-RECORDS':['项目记录','文档与技能方法的显式维护','kernel-management/'],
};
export const STAGES = ['需求','方案','派发','尝试','验收','选择','审阅','交付'];
export const SAMPLE = {
  project:{name:'交付演练',id:'preview-project',store:'preview-store',seq:'48'},
  taskRef:{project_id:'preview-project',object_type:'task',object_id:'report-bundle',revision_id:'r3'},
  attempts:[
    {attempt_id:'attempt-a',strategy_id:'strategy-a',status:'completed',verification_result:'failed',packet_id:'packet-3',mode:'test',cost:'0.12',elapsed:72,range:[0,40],reason:'缺少输出清单校验'},
    {attempt_id:'attempt-b',strategy_id:'strategy-b',status:'completed',verification_result:'passed',packet_id:'packet-3',mode:'test',cost:'0.18',elapsed:96,range:[12,68],reason:'通过全部必需检查'},
    {attempt_id:'attempt-c',strategy_id:'strategy-c',status:'unknown',verification_result:'not_run',packet_id:'packet-3',mode:'test',cost:null,elapsed:null,range:[25,82],reason:'连接中断，执行效果待确认'},
  ],
  requirements:[
    {id:'REQ-01',title:'固定交付内容',revision:'r3',checks:['pass','pass','unknown'],required:true},
    {id:'REQ-02',title:'输出清单可核对',revision:'r2',checks:['fail','pass','unknown'],required:true},
    {id:'REQ-03',title:'保留失败与未知',revision:'r1',checks:['pass','pass','unknown'],required:true},
    {id:'REQ-04',title:'补充使用说明',revision:'r1',checks:['na','pass','unknown'],required:false},
  ],
  outputs:[
    {path:'report.md',kind:'报告',bytes:14280,disposition:'adopted',status:'ready',digest:'6b52c50d',attempt:'attempt-b'},
    {path:'manifest.json',kind:'清单',bytes:2480,disposition:'adopted',status:'ready',digest:'a92f4a61',attempt:'attempt-b'},
    {path:'check.log',kind:'日志',bytes:8192,disposition:'unadopted',status:'ready',digest:'8e4f239c',attempt:'attempt-b'},
    {path:'failed-check.log',kind:'日志',bytes:4096,disposition:'failed',status:'ready',digest:'fe9e45b0',attempt:'attempt-a'},
    {path:'scratch.txt',kind:'临时',bytes:512,disposition:'temporary',status:'ready',digest:'3b6c550a',attempt:'attempt-b'},
    {path:'undeclared.bin',kind:'未声明',bytes:2048,disposition:'unowned',status:'quarantine',digest:'b6135ab8',attempt:'attempt-b'},
  ],
  events:[['48','approval.pending','固定交付快照'],['47','attempt.selected','选择 attempt-b'],['44','verification.passed','全部必需项通过'],['40','attempt.unknown','attempt-c 等待观察'],['36','verification.failed','attempt-a 清单检查失败'],['30','output.capture.settled','输出清单已记录'],['18','attempt.started','记录意图并启动'],['12','dispatch.confirmed','派发依据已冻结'],['6','requirement.confirmed','确认需求 r3']],
  context:[['身份与约束',520,true],['需求与验收',1840,true],['方案',980,true],['环境与错误',720,false],['项目资料',1480,false],['共享经验',920,false]],
};
export const QUERY_BY_VIEW = {overview:'project.overview',requirements:'requirements.coverage',versions:'project.timeline',compare:'attempts.compare',execution:'attempts.compare',delivery:'approvals.queue',events:'events.read',capabilities:'environment.report'};
