import { scopedWorkView } from './workspace-evidence.js';
import { acceptanceObservation } from './acceptance-rows.js';
import { selectWorkspace, workspaceCounts, taskFor, conversationFor, STATUS, restoreDiff } from './workspace-data.js';
import { libraryView, resourceView, versionView, recoveryView } from './workspace-library.js';
import { evidenceSummaryFor } from './workspace-evidence.js';
import { createBranchForm, updateBranchForm, branchFormSources } from './workspace-task-form.js';
import { createWorkspaceWorkflow, exactWorkflowTaskRef } from './workspace-workflow.js';
import { emptyReadState, projectionResult } from './refresh.js';
import { deriveNextAction, terminalStatus, waitingLabel } from './next-action.js';
import { renderTaskHead, renderUnknownCards, renderTimeline, renderEvidenceCard } from './inbox-board.js';
import { capabilityStatus, renderCollapsedCapability } from './capabilities.js';
import { experienceRequests, exactTaskRef, renderExperience } from './experience.js';
const e=value=>String(value??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const b=(label,action,cls='text-button',extra='')=>`<button type="button" class="${cls}" data-action="ws:${e(action)}" ${extra}>${label}</button>`;
const tag=value=>`<span class="status-dot status-${e(value)}">${e(STATUS[value]??value)}</span>`;
const requirementPriority=q=>q.requiredKnown===false?'待确认':q.required?'必需':'可选';
const section=(title,action='')=>`<div class="section-title"><h2>${title}</h2>${action}</div>`;
const empty=(title,detail='')=>`<div class="workspace-empty"><span class="empty-orbit" aria-hidden="true">○</span><h2>${title}</h2>${detail?`<p>${e(detail)}</p>`:''}</div>`;
const table=(heads,rows)=>`<div class="table-wrap"><table><thead><tr>${heads.map(x=>`<th>${x}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>`<tr>${row.map(x=>`<td>${x}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
const tabs=(items,selected,label='详情分区')=>`<div class="segmented nested-tabs" role="tablist" aria-label="${e(label)}">${items.map(([id,title])=>b(title,'tab:'+id,'',`role="tab" aria-selected="${id===selected}"`)).join('')}</div>`;
const head=(eyebrow,title,sub='',actions='')=>`<div class="page-head"><div><div class="eyebrow">${eyebrow}</div><h1>${e(title)}</h1>${sub?`<p>${e(sub)}</p>`:''}</div><div class="row">${actions}</div></div>`;
const detailRows=rows=>`<dl class="ws-facts">${rows.map(([k,v])=>`<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join('')}</dl>`;
export const wsHTML={e,b,tag,section,empty,table,tabs,head,detailRows};
const readableStatus=value=>({pending:'待决定',approved:'已批准',rejected:'已拒绝',superseded:'已替代',expired:'已过期',revoked:'已撤销',prepared:'已准备',claimed:'已认领',applying:'正在应用',applied:'已生效',failed:'失败',unknown:'未知',passed:'已通过',not_run:'未检查',completed:'执行完成',running:'执行中'})[value]??'未知';
const supported=new Set(['overview','conversations','requirements','dispatch','execution','versions','skills','knowledge','errors','recovery','compare','delivery','outputs','trace']);
const initialProjectData = () => ({
  route: null, filter: 'all', search: '', requirementFilter: 'all', libraryFilter: 'all', librarySearch: '',
  versionId: 'requirements', selectedRevision: null, restoreDrafts: [], planDrafts: {}, planReasons: {},
  planDecisions: {}, reviewDecisions: {}, candidates: {}, branchForms: {}, activeBranch: {}, formNotices: {},
  scopeTask: null, traceSelection: null, planFocus: null, restore: null, remote: null, library: null,
  error: null, history: [], experience: {},
  reads: { workspace: emptyReadState(), library: emptyReadState() },
});
export function createWorkspaceUI({state,render,dialog,closeDialog,toast,capability,gateBlock,selectActiveTask,inspect,options}) {
  const ui = { ...initialProjectData(), loading: false, request: 0 };
  let pending=null;
  let background = null;
  state.workspace=ui;
  const data=()=>selectWorkspace(state.preview,state.projectKey,ui.remote);
  const workflow=createWorkspaceWorkflow({state,render,options});
  function managedAcceptance(workspace, task) {
    const rows = workflow.checkRows(task, workspace);
    if (!rows.length && !task.attempts?.length) return '';
    return section('执行尝试与验收来源') + (rows.length
      ? table(['验收项', '尝试 / 检查回执', '记录结果', '观察'], rows.map(row => [
        e(row.itemId), e(row.attemptRef.object_id) + ' / ' + e(row.checkRef.object_id),
        e(({pass:'通过',fail:'失败',not_run:'未检查'})[row.status] ?? row.status), acceptanceObservation(row, e),
      ]))
      : '<p>本次读取未提供逐项检查回执。</p>');
  }
  function routedTask(d, route) {
    const item = taskFor(d, route.taskId);
    if (!route.linkedTask) return item;
    const ref = exactWorkflowTaskRef(item, state.projectId);
    return ref?.digest === route.linkedTask.task_ref.digest && ref.revision_id === route.revision ? item : route.linkedTask;
  }
  function push(route){closeDialog();state.route=null;state.view=route.type==='resource'?(({skill:'skills',error:'errors',knowledge:'knowledge'})[ui.library?.items.find(x=>x.id===route.id)?.kind]??'knowledge'):'conversations';if(route.taskId){ui.scopeTask=route.taskId;selectActiveTask?.(route.taskId);}ui.history.push(ui.route?structuredClone(ui.route):null);ui.route=route;ui.search='';ui.planFocus=null;render();state.shell.querySelector('.main').scrollTop=0;if(route.type==='task'){state.shell.querySelector('.task-head h1, [data-linked-task-title]')?.focus?.({preventScroll:true});const task=routedTask(data(),route);if(task)workflow.read(task,data());}}
  function openExactTask(taskRef, title, tab) {
    if (ui.reads.workspace.status === 'forbidden') return false;
    const linkedTask = { id: taskRef?.object_id, revision: taskRef?.revision_id, task_ref: taskRef, title };
    const ref = exactWorkflowTaskRef(linkedTask, state.projectId);
    if (!ref) return false;
    state.taskRef = ref;
    push({ type: 'task', id: linkedTask.id, taskId: linkedTask.id, revision: linkedTask.revision, linkedTask, tab });
    return true;
  }
  function crumbs(){if(!ui.route||ui.route.linkedTask)return '';const r=ui.route,d=data(),c=conversationFor(d,r.conversationId),t=taskFor(d,r.taskId),resource=ui.library?.items.find(x=>x.id===r.id),library=resource?{skill:['技能库','skills'],error:['错误库','errors'],knowledge:['知识与方法','knowledge']}[resource.kind]:null;return `<div class="object-breadcrumbs">${library?b(library[0],'navigate:'+library[1]):b('对话工作','list')}${c?`<span>/</span>${b(e(c.title),'conversation:'+c.id)}`:''}${t?`<span>/</span>${b(e(t.title),'task:'+t.id)}`:''}${r.type==='attempt'?`<span>/</span><strong>${e(r.id)}</strong>`:''}${b('← 返回','back','depth-back')}</div>`;}
  function conversationRows(list){return `<div class="conversation-list"><div class="conversation-columns"><span>对话 / 工作任务</span><span>当前阶段</span><span>任务进度</span><span>更新</span></div>${list.map(c=>{const ts=(data()?.tasks??[]).filter(t=>c.taskIds?.includes(t.id)),done=ts.filter(t=>t.status==='completed').length;return `<button class="conversation-row hover-surface" data-action="ws:conversation:${e(c.id)}"><span class="conversation-identity"><span class="conversation-avatar ${e(c.status)}">${e(c.title.slice(0,1))}</span><span><strong>${e(c.title)}</strong><small>${ts.length} 个任务 · ${e(c.next??'查看工作详情')}</small></span></span><span>${tag(c.status)}<small>${e(c.phase??'')}</small></span><span class="task-progress"><span class="tiny-track"><i style="width:${ts.length?done/ts.length*100:0}%"></i></span><small>${done} / ${ts.length}</small></span><span class="row-updated">${e(c.updated??'未知')} <i>↗</i></span></button>`}).join('')}</div>`;}
  function metrics(d){const n=workspaceCounts(d);return `<div class="metric-ribbon" aria-label="项目关键指标">${[['active','进行中对话',n.active,'active'],['running','正在执行',n.running,'running'],['human','等待审阅',n.human,'human'],['unknown','效果待确认',n.unknown,'unknown']].map(([key,label,count,filter])=>b(`<span>${label}</span><strong><span class="metric-value">${count}<small>项</small></span><i>↗</i></strong>`,'filter:'+filter,'metric-cell hover-surface '+key,`aria-pressed="${ui.filter===filter}"`)).join('')}</div>`;}
  function activity(d){const cs=d.conversations??[];if(!cs.some(c=>c.steps?.length))return '';return `<section class="activity-chart" aria-label="对话执行趋势"><div class="activity-heading"><div><span class="eyebrow">EXECUTION WINDOW</span><h2>对话执行窗口</h2><p>按相对时间查看各对话的执行阶段与当前状态</p></div><span class="activity-unit">单位 / 时间进度 %</span></div><div class="activity-legend" aria-label="状态图例"><span><i class="running"></i>执行中</span><span><i class="human"></i>等待审阅</span><span><i class="unknown"></i>效果待确认</span><span><i class="planning"></i>等待选择</span></div><div class="activity-axis"><span>对话 / 阶段</span>${(d.windowLabels??['开始','1/3','2/3','当前']).map(x=>`<span>${e(x)}</span>`).join('')}</div>${cs.filter(c=>c.status!=='completed').map(c=>`<div class="activity-lane">${b(e(c.title),'conversation:'+c.id,'lane-label')}<div class="activity-track">${(c.steps??[]).map(([label,start,end],i)=>b(`<span>${e(label)}</span>`,'conversation:'+c.id,'activity-segment '+c.status+((i===c.steps.length-1&&c.status==='running')?' live':''),`style="left:${start}%;width:${end-start}%" aria-label="${e(c.title+' / '+label+' / '+start+'% 至 '+end+'%')}" data-tooltip="${e(c.title+' · '+label+' · '+start+'%–'+end+'%')}"`)).join('')}</div></div>`).join('')}</section>`;}
  const filterConversation=c=>ui.filter==='all'||(ui.filter==='active'?c.status!=='completed':c.status===ui.filter);
  function dashboard(d){const cs=d?.conversations??[],list=cs.filter(filterConversation);return head('PROJECT / OVERVIEW','项目运行总览',state.projects.find(p=>p.key===state.projectKey)?.name??state.projectId??'选择项目',b('查看总需求','goal','btn')+b('全部对话 →','list','btn primary'))+metrics(d)+`<div class="dashboard-layout"><section>${activity(d)}${section('对话工作',`<div class="row">${ui.filter!=='all'?b('清除筛选','filter:all'):''}${b('全部 '+cs.length+' 个','list')}</div>`)}${cs.length?conversationRows(list):empty('还没有关联对话','宿主登记的项目对话会显示在这里。')+`<div class="row" style="margin-top:14px"><button type="button" class="btn" data-action="project-picker">连接项目</button><button type="button" class="btn" data-action="project-management">项目管理 / 新建</button><span class="muted">对话由宿主登记；预览不创建真实项目。</span></div>`}</section><aside class="attention-rail">${section('需要处理',`<span class="muted">${cs.filter(c=>['human','unknown','planning'].includes(c.status)).length} 项</span>`)}${cs.filter(c=>['human','unknown','planning'].includes(c.status)).map(c=>b(`<span class="attention-mark ${c.status}">${c.status==='human'?'◉':c.status==='unknown'?'?':'◇'}</span><span><strong>${e(c.next)}</strong><small>${e(c.title)}</small></span><span>→</span>`,'conversation:'+c.id,'attention-row hover-surface')).join('')||'<p class="muted">当前没有待处理事项</p>'}${section('项目目标')}${d?.goal?b(`<strong>${e(d.goal.title)}</strong><small>${e(d.goal.id)} · ${e(d.goal.revision)} · ${d.requirements?.length??0} 项需求</small><span>进入总需求 ↗</span>`,'goal','goal-link hover-surface'):'<p class="muted">尚无总需求投影</p>'}${section('常用入口')}<div class="quick-links">${b('技能库 →','navigate:skills')}${b('错误库 →','navigate:errors')}${b('版本恢复 →','navigate:versions')}</div></aside></div>`;}
  function listView(d){const cs=(d?.conversations??[]).filter(c=>filterConversation(c)&&(c.title+' '+c.id+' '+c.next).toLowerCase().includes(ui.search.toLowerCase()));return head('WORK / CONVERSATIONS','对话工作','按对话组织任务、方案与执行记录',b('项目总览','navigate:overview','btn'))+`<div class="work-toolbar"><div class="filter-group">${[['all','全部'],['active','进行中'],['running','执行中'],['human','待审阅'],['planning','待选择'],['unknown','待确认'],['completed','已完成']].map(([id,label])=>b(label,'filter:'+id,ui.filter===id?'selected':'',`aria-pressed="${ui.filter===id}"`)).join('')}</div><input data-ws-input="conversation-search" aria-label="筛选对话" placeholder="搜索对话或下一步" value="${e(ui.search)}"></div>${cs.length?conversationRows(cs):empty('没有匹配对话')}`;}
  function taskRows(ts){return ts.map(t=>`<button class="work-task-row hover-surface" data-action="ws:task:${e(t.id)}"><span class="task-outline">◇</span><span><strong>${e(t.title)}</strong><small>${e(t.id)} · ${e(t.revision)} · ${t.requirementIds.length} 项需求</small></span>${tag(t.status)}<span class="muted">${t.attempts.length} 次尝试</span><span>进入 →</span></button>`).join('')||empty('暂无任务');}
  function conversationView(d,r){const c=conversationFor(d,r.id);if(!c)return empty('对话详情不可用');const ts=(d.tasks??[]).filter(t=>c.taskIds.includes(t.id)),tab=r.tab??'tasks';return head('CONVERSATION',c.title,'',tag(c.status))+detailRows([['下一步',c.next],['任务绑定',c.binding==='verified'?'已核验 · 查看不会改变绑定':'待核验'],['更新时间',c.updated]])+tabs([['tasks','工作任务'],['requirements','关联需求'],['flow','执行路径'],['control','对话约束']],tab)+(tab==='tasks'?taskRows(ts):tab==='requirements'?requirementRows(d,(d.requirements??[]).filter(q=>ts.some(t=>t.requirementIds.includes(q.id)))):tab==='flow'?`<div class="vertical-flow">${ts.map(t=>`<div class="flow-work-row">${b(e(t.title),'task:'+t.id,'flow-work-title')}<div class="workflow-stations">${[['需求','requirements'],['方案','plans'],['执行','attempts'],['证据','evidence']].map(([label,key])=>b(label,'task-tab:'+t.id+':'+key,'flow-station '+(t.status==='running'&&key==='attempts'?'active':''))).join('<span>→</span>')}</div></div>`).join('')}</div>`:controlDetails(c,ts));}
  function controlDetails(c,ts){return `<div class="control-pipeline">${[['01','读取绑定','项目 / 对话 / 任务版本'],['02','装配上下文','固定需求、范围与待办'],['03','逐次授权','每次工具调用重新核验'],['04','核对结果','检查、审阅与效果分开']].map(([n,t,s])=>`<div><span>${n}</span><strong>${t}</strong><small>${s}</small></div>`).join('')}</div>${section('当前操作范围')}${detailRows([['只读查询','允许'],['普通写入',c.status==='running'?'仅限核验范围':'阻断'],['人工批准','独立可信审阅入口'],['结束回合',c.status==='running'?'可执行待办提醒一次':'允许交接，保留项目待办'],['绑定任务',ts.map(t=>t.id+'@'+t.revision).join(' / ')]] )}${b('查看门控演练 →','navigate:conversation')}`;}
  function requirementRows(d,qs){return `<div class="requirement-rows">${qs.map(q=>`<button class="requirement-row hover-surface" data-action="ws:requirement:${e(q.id)}"><span class="requirement-symbol ${e(q.status)}">${q.status==='passed'?'✓':q.status==='unknown'?'?':'○'}</span><span><strong>${e(q.title)}</strong><small>${e(q.id)} · ${e(q.revision)} · ${requirementPriority(q)}</small></span>${tag(q.status)}<span>↗</span></button>`).join('')||empty('没有匹配需求')}</div>`;}
  function stageFor(tab){return ({overview:'design',requirements:'design',plans:'design',design:'design',attempts:'execution',execution:'execution',evidence:'closeout',closeout:'closeout'})[tab]??'design';}
  function formsForTask(d,t,selected){
    let forms=ui.branchForms[t.id];
    if(!forms?.length){const plan=d.plans.find(item=>item.id===selected)??d.plans.find(item=>t.planIds.includes(item.id));if(!plan)return [];forms=[createBranchForm({task:t,plan,requirements:d.requirements,id:'branch-1'})];ui.branchForms[t.id]=forms;ui.activeBranch[t.id]=forms[0].id;}
    if(!forms.some(form=>form.id===ui.activeBranch[t.id]))ui.activeBranch[t.id]=forms[0].id;
    return forms;
  }
  function sourceStale(form,t,plan,d){return form.taskRevision!==t.revision||!plan||form.planRevision!==plan.revision||form.requirements.some(ref=>d.requirements.find(q=>q.id===ref.id)?.revision!==ref.revision);}
  function branchFormView(d,t,selected){
    const forms=formsForTask(d,t,selected),activeId=ui.activeBranch[t.id],form=forms.find(item=>item.id===activeId);if(!form)return empty('没有可编辑的分支表单','先确认任务来源和方案版本。');
    const plan=d.plans.find(item=>item.id===form.planId),stale=sourceStale(form,t,plan,d),sources=branchFormSources(form,t,plan,form.requirements);
    const field=(label,name,value,multiline=false)=>`<label class="branch-field"><span>${label}</span>${multiline?`<textarea data-branch-task="${e(t.id)}" data-branch-id="${e(form.id)}" data-branch-field="${e(name)}">${e(value)}</textarea>`:`<input data-branch-task="${e(t.id)}" data-branch-id="${e(form.id)}" data-branch-field="${e(name)}" value="${e(value)}">`}</label>`;
    const selector=`<label class="branch-field"><span>采用方案版本</span><select data-branch-task="${e(t.id)}" data-branch-id="${e(form.id)}" data-branch-field="planId">${d.plans.filter(item=>t.planIds.includes(item.id)).map(item=>`<option value="${e(item.id)}" ${item.id===form.planId?'selected':''}>${e(item.title)} · ${e(item.revision)}</option>`).join('')}</select></label>`;
    const formKey=`${t.id}:${form.id}`;
    return `<section class="branch-form-editor" aria-labelledby="branch-form-title"><div class="branch-form-heading"><div><span class="eyebrow">BRANCH TASK FORM</span><h2 id="branch-form-title">执行表单草稿</h2><p>设计基线通过此表单映射到独立分支；当前只保存在本页面内存。</p></div><div class="branch-form-revision" data-branch-meta="${e(formKey)}">本地 r${form.revision}${form.frozenRevision===form.revision?' · 已固定':form.frozenRevision!=null?' · 固定版本已过期':' · 草稿'}${stale?' · 来源已变化':''}</div></div><div class="branch-list" aria-label="本地分支草稿">${forms.map(item=>b(`<strong>${e(item.id)}</strong><small>${e(item.title)} · r${item.revision}</small>`,'branch-select:'+t.id+':'+item.id,'branch-choice '+(item.id===form.id?'selected':''),`aria-pressed="${item.id===form.id}"`)).join('')}${b('添加并行草稿','branch-add:'+t.id,'branch-add')}</div><div class="branch-form-grid">${field('分支任务名称','title',form.title)}${selector}${field('执行范围','scope',form.scope,true)}${field('预算与输出限制','budget',form.budget)}${field('预期输出','outputs',form.outputs)}${field('停止与未知规则','stopRule',form.stopRule,true)}</div><div class="branch-acceptance"><div class="section-title"><h3>验收映射</h3><span data-branch-count="${e(formKey)}">${form.requirementIds.length} / ${form.requirements.length} 项已纳入</span></div>${form.requirements.map(ref=>{const req=d.requirements.find(item=>item.id===ref.id);return `<label class="branch-requirement"><input type="checkbox" data-branch-task="${e(t.id)}" data-branch-id="${e(form.id)}" data-branch-requirement="${e(ref.id)}" ${form.requirementIds.includes(ref.id)?'checked':''}><span><strong>${e(ref.id)} · ${e(req?.title??'需求名称未知')}</strong><small>${e(ref.revision)} · ${e(ref.check??'验收方式未知')}${ref.required?' · 必需':''}</small></span></label>`}).join('')}</div><details class="branch-provenance" open><summary>来源与版本</summary>${detailRows([['任务基线',sources.task],['方案',`${form.planId}@${form.planRevision}`],['需求来源',sources.requirements.join(' · ')||'unknown'],['模块包',`${sources.module} · 版本 unknown`],['内容 digest','unknown']])}${stale?'<p class="branch-warning" role="status">来源版本已变化。请回到当前需求或方案，建立新的本地分支表单。</p>':''}</details><div class="branch-form-actions">${b(form.frozenRevision===form.revision?'本地预览版本已固定':'固定本地表单版本','branch-freeze:'+t.id+':'+form.id,'btn',stale?'disabled':'' )}<button type="button" class="btn primary" disabled title="dispatch.create/send 尚未接入宿主">发送给执行者</button></div><p class="branch-local-note">仅本地草稿：不创建 Kernel 表单、冻结基线、branch、dispatch、attempt、ACK 或 approval。</p></section>`;
  }
  function designStage(d,t,selected){const requirements=d.requirements.filter(q=>t.requirementIds.includes(q.id));return `<div class="task-stage-layout"><section>${section('设计依据')}<p class="task-stage-summary">确认需求、执行方案和验收映射，再将有来源的草稿交给执行阶段。</p>${requirementRows(d,requirements)}${section('方案与取舍')}${planView(d,t,selected)}${branchFormView(d,t,selected)}</section><aside class="attention-rail">${section('阶段关联')}${associationView('design',t,d,selected)}${section('技术依赖')}${detailRows([['模块',t.module],['模块包版本','unknown'],['表达方式','仅模块依赖图表达技术关系']])}${b('打开模块依赖图 →','module:'+t.module,'btn')}</aside></div>`;}
  const attemptPriority={unknown:0,interrupted:1,cancel_pending:2,running:3,starting:4,planned:5,failed:6,completed:7,cancelled:8};
  function orderedAttempts(t){return [...(t.attempts??[])].sort((a,b)=>(attemptPriority[a.status]??9)-(attemptPriority[b.status]??9));}
  function branchTimeline(d,t,selected){const forms=formsForTask(d,t,selected);return `<section class="branch-timeline"><div class="section-title"><h2>分支时间线</h2><span>事件顺序与执行窗口</span></div><p>此时间线只列本任务的本地表单草稿与执行尝试；模块依赖由项目模块视图单独表達。</p><div class="branch-lanes"><h3>分支表单草稿</h3>${forms.map(form=>`<div class="branch-timeline-row"><button type="button" class="branch-timeline-name" data-action="ws:branch-select:${e(t.id)}:${e(form.id)}"><strong>${e(form.id)} · ${e(form.title)}</strong><small>${e(form.planId)}@${e(form.planRevision)} · 本地 r${form.revision}</small></button><span class="branch-status">${form.frozenRevision===form.revision?'本地已固定':'未固定 · 未发送'}</span><button type="button" class="btn" data-action="ws:tab:design">返回设计表单</button></div>`).join('')}<h3>执行尝试</h3>${t.attempts.length?orderedAttempts(t).map(a=>`<div class="attempt-lane">${b(`<strong>${e(a.id)}</strong><small>${e(a.plan)} · 分支对应关系 unknown</small>`,'attempt:'+t.id+':'+a.id,'attempt-name')}<div class="attempt-track">${b(e(a.duration??'时间未知'),'attempt:'+t.id+':'+a.id,'attempt-window '+e(a.status),`style="left:${a.range[0]}%;width:${a.range[1]-a.range[0]}%"`)}</div><div>${tag(a.status)}<br>${tag(a.check)}</div></div>`).join(''):'<p class="muted">尚无已接线 attempt；固定本地表单不会启动执行。</p>'}</div><div class="branch-timeline-foot">${section('模块依赖')}</div><p>任务分支的先后与并行关系不代表模块依赖；模块依赖图只在模块视图中读取。</p>${b('查看模块依赖 →','module:'+t.module,'btn')}</section>`;}
  function conversationTree(d,t){const c=conversationFor(d,t.conversationId),forms=formsForTask(d,t,ui.planDrafts[t.id]??t.selectedPlan),attempts=t.attempts??[];return `<section class="causal-tree" aria-label="对话派发因果树"><div class="section-title"><h2>对话 → 派发 → 尝试 因果树</h2><span>发送意图与宿主 ACK 分离</span></div><div class="causal-nodes"><div class="causal-node hover-surface owner"><span class="causal-role">OWNER 主对话</span><strong>${e(c?.title??t.conversationId??'未绑定对话')}</strong><small>${e(c?.id??'unknown')} · 任务基线 ${e(t.id)}@${e(t.revision)}</small></div><div class="causal-arrow">→</div><div class="causal-node hover-surface dispatch"><span class="causal-role">DISPATCH 派发批次</span><strong>${e(t.dispatch?.id??(forms[0]?.id?forms[0].id+' (本地草稿)':'未建立批次'))}</strong><small>发送意图：${forms[0]?.frozenRevision===forms[0]?.revision?'本地已固定':'草稿未发送'} · 宿主 ACK：未提供</small></div><div class="causal-arrow">→</div><div class="causal-node hover-surface branches"><span class="causal-role">ATTEMPTS 执行分支 (${attempts.length})</span><div class="causal-branch-list">${attempts.length?attempts.map(a=>b(`<strong>${e(a.id)}</strong><small>${e(a.plan)} · 执行 ${e(STATUS[a.status]??a.status)} · 验收 ${e(STATUS[a.check]??a.check)}</small>`,'attempt:'+t.id+':'+a.id,'causal-branch '+e(a.status))).join(''):'<span class="muted">尚无已接线执行分支</span>'}</div></div></div></section>`;}
  function executionStage(d,t,selected){return `<div class="task-stage-layout"><section>${state.preview?`<div class="next-step-line"><span class="pulse-point"></span><strong>${e(t.next)}</strong></div>`:''}${t.attempts.some(a=>a.status==='unknown')?renderUnknownCards(t,{workflowAvailable:state.workflowConfigured===true&&options.workflowReadOnly!==true&&typeof options.workflow==='function'}):''}${state.preview?conversationTree(d,t)+branchTimeline(d,t,selected):workflow.executionView(t,d,wsHTML)}${Array.isArray(t.timeline)&&t.timeline.length?renderTimeline(t):''}</section><aside class="attention-rail">${section('阶段关联')}${associationView('execution',t,d,selected)}${section('来源状态')}${detailRows([['外部效果',readableStatus(t.delivery?.state)]])}</aside></div>`;}
  function closeoutEvidence(t,d){
    const delivery=t.delivery;
    if(!delivery?.archiveRef) return !state.preview && !t.evidence.length ? empty('暂无可核对的交付证据') : evidenceView(t,d);
    const refLabel=ref=>`${ref.object_id}@${ref.revision_id}`;
    const verification=t.closeoutVerification;
    const sources=[
      ['交付快照',refLabel(delivery.snapshotRef)],['交付操作',refLabel(delivery.objectRef)],['归档清单',refLabel(delivery.archiveRef)],
      ...(t.approval?.objectRef?[['审批记录',refLabel(t.approval.objectRef)]]:[]),
      ...(verification?[
        ['交付候选',refLabel(verification.candidateRef)],
        ...verification.verificationRefs.map(ref=>['验收报告',refLabel(ref)]),
      ]:[]),
    ];
    const artifacts=delivery.artifacts.map(item=>['制品',`${item.size_bytes} 字节 · SHA-256 ${item.sha256}`]);
    return `<details class="task-secondary-fold"><summary>查看交付依据 · ${e(delivery.artifactCount)} 件制品</summary>${detailRows([...sources,...artifacts])}${delivery.artifactCount>artifacts.length?`<p class="muted">此处列出前 ${artifacts.length} 件，完整清单见归档记录。</p>`:''}</details>`;
  }
  function closeoutStage(d,t,selected){
    const terminal=terminalStatus(t);
    const checks=t.closeoutVerification?'已通过':
      (t.attempts??[]).map(a=>`${a.id} · ${readableStatus(a.check)}`).join(' · ')||'未知';
    return `<div class="task-stage-layout"><section>${section('收尾状态')}${detailRows([
      ...(terminal?[['任务结局',terminal]]:[]),
      [t.delivery?.archiveRef?'交付尝试':'候选选择',t.selectedCandidate??'未知'],
      ['独立验收',checks],['人工审阅',readableStatus(t.approval?.state)],['外部效果',readableStatus(t.delivery?.state)],
    ])}${section('证据与输出')}${closeoutEvidence(t,d)}${section('需求覆盖')}${requirementRows(d,d.requirements.filter(q=>t.requirementIds.includes(q.id)))}${t.attempts.some(a=>a.status==='unknown')?`<div class="unknown-return"><strong>效果未知 · 保留原操作</strong><p>用原 attempt 与 operation ref 进入观察路径；不能用重新派发代替对账。</p>${t.attempts.filter(a=>a.status==='unknown').map(a=>b(`返回 ${e(a.id)} 查看原操作`,'unknown-return:'+t.id+':'+a.id,'btn')).join('')}</div>`:''}</section><aside class="attention-rail">${section('阶段关联')}${associationView('closeout',t,d,selected)}${section('任务模块')}${detailRows([['模块',t.module],['模块包版本','unknown'],['技术关系','请在模块依赖图查看']])}${b('打开模块依赖图 →','module:'+t.module,'btn')}</aside></div>`;
  }
  async function loadExperience(task){
    const current=ui.experience[task.id];
    if(current?.status==='loading'||ui.reads.workspace.status==='forbidden')return;
    if(typeof options.query!=='function'){ui.experience[task.id]={status:'unavailable',reason:'宿主未提供只读查询；经验记录保持未接入'};render();return;}
    const entry={status:'loading'};
    ui.experience[task.id]=entry;render();
    const projectKey=state.projectKey,requests=experienceRequests(task,state.projectId);
    const results=await Promise.all(requests.map(input=>Promise.resolve().then(()=>options.query({...input,...projectKey?{project_key:projectKey}:{}})).then(value=>({ok:true,data:value?.data})).catch(error=>({ok:false,error:String(error?.message??error)}))));
    if(state.disposed||projectKey!==state.projectKey||ui.experience[task.id]!==entry)return;
    ui.experience[task.id]={status:'ready',semantic:results[0],knowledge:results[1],taskRef:exactTaskRef(task,state.projectId),at:new Date().toISOString()};
    render();
  }
  function experienceView(t){const entry=ui.experience[t.id];if(!entry&&!state.preview&&typeof options.query==='function')Promise.resolve().then(()=>loadExperience(t));return renderExperience(t,entry,{preview:state.preview});}
  function basisOf(task){const reqs=(data()?.requirements??[]).filter(q=>task.requirementIds?.includes(q.id)),versions=[...new Set(reqs.map(q=>q.revision))],plan=(data()?.plans??[]).find(p=>p.id===(ui.planDrafts[task.id]??task.selectedPlan));return {requirement:versions.join('/')||'unknown',plan:plan?.revision??'unknown'};}
  function actionContext(d,extra={}){
    const workflowConfigured=!state.preview&&!state.asOf&&state.workflowConfigured===true&&typeof options.workflow==='function';
    return {
      projectId:state.projectId,preview:state.preview,asOf:d?.asOf,capability,stale:ui.reads.workspace.stale,
      workflow:{
        available:workflowConfigured&&options.workflowReadOnly!==true,
        readOnly:workflowConfigured&&options.workflowReadOnly===true,
        reason:state.preview?'预览不写入内核':options.workflowReadOnly?'此工作台只读':'受信 workflow 服务未注入',
      },
      basisOf:task=>basisOf(task),requirements:d?.requirements,plans:d?.plans,...extra,
    };
  }
  function taskLineage(t,d){
    const attempts=t.attempts??[], selected=t.selectedCandidate??'unknown';
    const planId=(state.preview?ui.planDrafts[t.id]:null)??t.selectedPlan??(state.preview?'待选':'单一方案未知');
    const approval=readableStatus(t.approval?.state??(state.preview?'pending':'unknown'));
    const delivery=readableStatus(t.delivery?.state??'unknown');
    const {form,dispatch,sent}=state.preview
      ? {form:'本地草稿',dispatch:t.dispatch?.id??'预览未派发'}
      : workflow.topologyFacts(t,d,{workspaceStale:ui.reads.workspace.stale});
    const nodes=[['1','需求',`${t.requirementIds?.length??0} 项`],['2','方案',planId],['3','表单',form],['4','派发',dispatch],['5','尝试',`${attempts.length} 次`],['6','候选',selected],['7','人审',approval],['8','效果',delivery]];const laneY=[64,140,216];return `<section class="task-lineage task-hero-canvas hover-surface" aria-label="任务交接全链路"><div class="hero-canvas-head"><div><h2>执行与交接记录</h2></div><span class="muted">选择节点查看来源与状态</span></div><svg class="task-topology-svg" viewBox="0 0 960 280" role="group" aria-label="任务全链路与分支拓扑图"><defs><marker id="topo-arrow" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="var(--kw-accent)"/></marker><marker id="topo-arrow-warn" markerWidth="8" markerHeight="8" refX="7" refY="4" orient="auto"><path d="M0,0 L8,4 L0,8 Z" fill="var(--kw-warn)"/></marker></defs><path class="topo-edge active" d="M162,140 L218,140" marker-end="url(#topo-arrow)"/><path class="topo-edge active" d="M366,140 L422,140" marker-end="url(#topo-arrow)"/>${attempts.length?attempts.slice(0,3).map((a,idx)=>{const y=laneY[idx]??122,isSelected=a.id===selected||(state.preview&&a.check==='passed'),isUnknown=a.status==='unknown';return `<path class="topo-edge ${isSelected?'active':isUnknown?'warn':'muted'}" d="M562,140 C588,140 588,${y} 614,${y}" marker-end="url(#${isUnknown?'topo-arrow-warn':'topo-arrow'})"/><path class="topo-edge ${isSelected?'active':'muted'}" d="M766,${y} C790,${y} 790,140 812,140" marker-end="url(#topo-arrow)"/>`;}).join(''):'<path class="topo-edge muted" d="M562,140 L812,140" marker-end="url(#topo-arrow)"/>'}<g class="topo-node" role="button" tabindex="0" aria-label="需求基线" data-route-focus data-action="ws:inspect:lineage:需求" transform="translate(24,99)"><rect width="138" height="82" rx="10"/><text x="14" y="24" class="topo-step">01 / REQUIREMENTS</text><text x="14" y="48" class="topo-title">需求基线 (${t.requirementIds?.length??0}项)</text><text x="14" y="68" class="topo-sub">${e((t.requirementIds??[]).join(' · ')||'未绑定')}</text></g><g class="topo-node" role="button" tabindex="0" aria-label="方案与固定表单" data-route-focus data-action="ws:inspect:lineage:方案" transform="translate(218,99)"><rect width="148" height="82" rx="10"/><text x="14" y="24" class="topo-step">02 / PLAN &amp; FORM</text><text x="14" y="48" class="topo-title">${e(planId)}</text><text x="14" y="68" class="topo-sub">${state.preview?'任务 '+e(t.id+'@'+t.revision):e(form)}</text></g><g class="topo-node" role="button" tabindex="0" aria-label="派发记录" data-route-focus data-action="ws:inspect:lineage:派发" transform="translate(422,99)"><rect width="140" height="82" rx="10"/><text x="14" y="24" class="topo-step">03 / DISPATCH</text><text x="14" y="48" class="topo-title">${e(dispatch)}</text><text x="14" y="68" class="topo-sub">${sent?e(sent):t.module?'模块 '+e(t.module):''}</text></g>${attempts.length?attempts.slice(0,3).map((a,idx)=>{const y=(laneY[idx]??122)-28,cls=a.check==='passed'?'good':a.status==='unknown'?'warn':a.check==='failed'||a.status==='failed'?'bad':'';return `<g class="topo-node topo-attempt ${cls}" role="button" tabindex="0" aria-label="${e(a.id)} · ${e(STATUS[a.status]??a.status)}" data-route-focus data-action="ws:attempt:${e(t.id)}:${e(a.id)}" transform="translate(614,${y})"><rect width="150" height="56" rx="9"/><text x="12" y="22" class="topo-title">${e(a.id)} · ${e(STATUS[a.status]??a.status)}</text><text x="12" y="42" class="topo-sub">验收:${e(STATUS[a.check]??a.check)}${a.status==='unknown'?' (禁盲目重发)':''}</text></g>`;}).join(''):'<g class="topo-node" transform="translate(614,110)"><rect width="150" height="60" rx="9"/><text x="12" y="34" class="topo-sub">当前未列出尝试</text></g>'}<g class="topo-node" role="button" tabindex="0" aria-label="审批与交付效果" data-route-focus data-action="ws:inspect:lineage:人审" transform="translate(812,99)"><rect width="124" height="82" rx="10"/><text x="12" y="24" class="topo-step">04 / DELIVERY</text><text x="12" y="48" class="topo-title">${e(approval)}</text><text x="12" y="68" class="topo-sub">效果:${e(delivery)}</text></g></svg><div class="lineage-pill-row">${nodes.map(([n,label,value],i)=>`<button type="button" class="lineage-step hover-surface ${i===nodes.length-1?'last':''}" data-route-focus data-action="ws:inspect:lineage:${e(label)}" aria-pressed="${state.inspector?.type==='lineage' && state.inspector.id===label}"><span class="lineage-index">${n}</span><strong>${e(label)}</strong><small>${e(value)}</small></button>`).join('')}</div></section>`;}
  function agentBridgeBar(d,t){const ref=`[kernel-ref: project=${state.projectId??'unknown'} task=${t.id}@${t.revision??'unknown'} plan=${ui.planDrafts[t.id]??t.selectedPlan??'unknown'} as_of=#${d?.asOf??'unknown'}]`;return `<section class="agent-bridge-bar hover-surface" aria-label="原生对话协同桥接"><div class="agent-ref-pill"><span class="eyebrow">CODEX / HANNES BRIDGE</span><code class="mono">${e(ref)}</code></div><div class="agent-bridge-actions">${b('复制精确引用','copy-ref:'+t.id,'btn')}${b('生成对话指令','agent-prompt:'+t.id,'btn primary')}</div></section>`;}
  function taskStatusStrip(t,action){const facts=[['执行',t.attempts?.some(a=>['running','starting'].includes(a.status))?'执行中':t.attempts?.length?'已有尝试':'未开始'],['检查',(t.attempts??[]).some(a=>a.check==='passed')?`${t.attempts.filter(a=>a.check==='passed').length} 次尝试通过`:'未知'],['审批',readableStatus(t.approval?.state??(state.preview?'pending':'unknown'))],['外部效果',readableStatus(t.delivery?.state??'unknown')]];return `<section class="task-status-strip"><div class="next-action-card hover-surface"><span class="eyebrow">NEXT ACTION</span><strong>${e(action?.label??t.next??'状态未识别')}</strong><small>${e(waitingLabel(action?.waitingOn))}</small></div><div class="status-capsules">${facts.map(([label,value])=>`<span><small>${label}</small><strong>${e(value)}</strong></span>`).join('')}</div><div class="basis-lock hover-surface"><span class="eyebrow">BASIS LOCK</span><strong>${e(t.revision??'unknown')}</strong><small>${e(t.module??'模块未知')}</small></div></section>`+agentBridgeBar(data(),t);}
  function candidateMatrix(d,t){const attempts=t.attempts??[];if(!attempts.length)return '';const reqs=(d.requirements??[]).filter(q=>t.requirementIds?.includes(q.id));return `<section class="candidate-matrix hover-surface"><div class="section-title"><h2>${state.preview?'同基线候选比较':'执行尝试与验收来源'}</h2><span>${attempts.length} ${state.preview?'个候选':'次尝试'}</span></div><div class="candidate-scroll"><table><thead><tr><th>验收项</th>${attempts.map(a=>`<th>${e(a.id)}<small>${e(a.status)}</small></th>`).join('')}</tr></thead><tbody>${reqs.map(q=>`<tr><th>${e(q.id)}<small>${e(requirementPriority(q))}</small></th>${attempts.map(a=>`<td><button type="button" class="matrix-mark" data-action="ws:inspect:requirement:${e(q.id)}">${state.preview?(a.check==='passed'?'✓':a.check==='failed'?'✗':a.check==='unknown'?'?':'○'):'未知'}</button></td>`).join('')}</tr>`).join('')}</tbody></table></div></section>`;}
  function closeoutCard(t){if(!state.preview)return `<section class="closeout-card"><h2>收尾对账与可信人审</h2>${detailRows([['审批',readableStatus(t.approval?.state)],['外部效果',readableStatus(t.delivery?.state)]])}<p>当前任务投影未提供可核验的 Skill 评估与偏差判定。</p></section>`;const hasEvidence=Array.isArray(t.evidence)&&t.evidence.length>0;const deviations=[['证据一致',hasEvidence,'passed'],['文档遗漏',false,'warn'],['实质偏差',t.status==='failed','failed'],['证据缺失',!hasEvidence,'unknown']];const skillDims=[['正确性','2'],['适用性','2'],['复用收益','1'],['可维护性','null']];return `<section class="closeout-card hover-surface"><div class="section-title"><h2>收尾对账与可信人审</h2><span class="mono">${e(t.approval?.snapshotId??t.approval?.snapshot_id??'snapshot unknown')}</span></div><div class="deviation-grid">${deviations.map(([label,ok,kind])=>`<span class="${kind}"><strong>${ok?'✓':kind==='failed'?'✗':'?'}</strong>${label}</span>`).join('')}</div><div class="skill-observation" aria-label="Skill 四维观察"><span class="eyebrow">SKILL 4D OBSERVATION (0/1/2/null · 不设总分)</span><div class="skill-dims">${skillDims.map(([k,v])=>`<span><small>${k}</small><strong class="mono">${v}</strong></span>`).join('')}</div></div><p class="muted">审批与外部效果保持独立；缺少证据时保留 unknown，不自动推断完成。</p></section>`;}
  function taskView(d,r){
    const t=routedTask(d,r);
    if(!t)return empty('任务详情不可用');
    if (t === r.linkedTask) {
      return `<div class="project-workbench-page"><header class="project-workbench-heading"><div>
        <h1 data-linked-task-title tabindex="-1">${e(t.title)}</h1><p>正式任务 ${e(t.id)} · ${e(t.revision)}</p>
        </div></header><p class="studio-caption">当前任务列表未提供此精确版本的完整详情，以下按原引用读取受信执行记录。</p>
        ${workflow.view(t,d,wsHTML)}</div>`;
    }
    if(r.revision!=null&&r.revision!==t.revision){
      return empty('这条待办的任务版本已变化','返回上一页，查看当前待办及对应版本。');
    }
    const selected=ui.planDrafts[t.id]??t.selectedPlan;
    const stage=stageFor(r.tab??'design');
    const stages=[['design','设计'],['execution','分发执行'],['closeout','收尾']];
    const prefix=`task-${t.id}`;
    const action=workflow.nextAction(t,d,{stage,workspaceStale:ui.reads.workspace.stale})??deriveNextAction(t,actionContext(d));
    const rail=`<div class="segmented nested-tabs task-stage-tabs" role="tablist" aria-label="任务阶段">${stages.map(([id,label])=>
      b(label,'tab:'+id,'',`id="${e(prefix+'-tab-'+id)}" role="tab" data-route-focus data-task-stage="${id}" aria-selected="${stage===id}" aria-controls="${e(prefix+'-panel-'+id)}" tabindex="${stage===id?'0':'-1'}"`)
    ).join('')}</div>`;
    const notice=ui.formNotices[t.id];
    const panels=stages.map(([id])=>{
      const active=stage===id;
      const body=active?({design:designStage,execution:executionStage,closeout:closeoutStage})[id](d,t,selected):'';
      return `<section id="${e(prefix+'-panel-'+id)}" role="tabpanel" aria-labelledby="${e(prefix+'-tab-'+id)}" ${active?'':'hidden'}>${body}</section>`;
    }).join('');
    const sourceResults=t.sourceResults?.length?`<section class="studio-panel task-source-results" aria-label="已关联的原生来源">
      <h2>已关联的原生来源</h2><ul class="studio-record-list">${t.sourceResults.map((result,index)=>`<li><div>
        <strong>${e(result.request?.text||'宿主回合')}</strong>
        <small>${e((result.artifacts??[]).map(file=>file.path).join(' · '))}</small>
      </div><button type="button" class="btn" data-action="open-task-source-session:${index}">打开原会话</button></li>`).join('')}</ul></section>`:'';
    const linkedDraft = r.linkedTask && t.phase === 'draft' && options.workflowReadOnly
      ? '<p class="studio-source-notice">正式草案已建立。可从原工作继续项目对话，核对正式需求、执行方案和验收映射。</p>' : '';
    return renderTaskHead(t,action,{asOf:d?.asOf,basisOf,stage})+linkedDraft+
      `<p class="branch-warning" role="status" data-form-notice="${e(t.id)}" ${notice?'':'hidden'}>${e(notice??'')}</p>`+
      rail+panels+taskStatusStrip(t,action)+sourceResults+taskLineage(t,d)+
      `<details class="task-secondary-fold" ${stage!=='design'?'open':''}><summary>${state.preview?'同基线候选验收矩阵 · 收尾对账与 Skill 四维观察':'尝试、验收与收尾记录'}</summary>${state.preview ? candidateMatrix(d,t) : managedAcceptance(d,t)}${closeoutCard(t)}</details>`+
      `<details class="task-secondary-fold"><summary>相关经验（Skills / Errors / Knowledge）与底层 Workflow 控制</summary>${experienceView(t)}${workflow.view(t,d,wsHTML,{showBranches:stage!=='execution'})}</details>`;
  }
  function goalView(d){const qs=(d?.requirements??[]).filter(r=>ui.requirementFilter==='all'||r.status===ui.requirementFilter);return head('PROJECT / REQUIREMENTS','总需求与约束','',b('需求关联图','requirement-map','btn'))+`<div class="goal-document"><span class="document-gutter">${e(d?.goal?.revision??'—')}</span><div><h2>${e(d?.goal?.title??'尚无总需求')}</h2><p>${e(d?.goal?.text??'由项目查询提供确认的总需求正文。')}</p><div class="goal-criteria">${(d?.goal?.criteria??[]).map(x=>`<span>✓ ${e(x)}</span>`).join('')}</div>${d?.goal?.exclusions?.length?`<details><summary>范围之外 · ${d.goal.exclusions.length} 项</summary><ul>${d.goal.exclusions.map(x=>`<li>${e(x)}</li>`).join('')}</ul></details>`:''}</div></div><div class="work-toolbar"><div class="filter-group">${[['all','全部 '+(d?.requirements?.length??0)],['passed','已通过'],['running','检查中'],['human','待审阅'],['planning','待确认'],['unknown','效果未知']].map(([id,label])=>b(label,'req-filter:'+id,ui.requirementFilter===id?'selected':'',`aria-pressed="${id===ui.requirementFilter}"`)).join('')}</div></div>${requirementRows(d,qs)}${section('按对话查看')}${(d?.conversations??[]).map(c=>b(`<span>${e(c.title)}</span><small>${c.taskIds.length} 个任务</small><span>→</span>`,'conversation:'+c.id,'related-object')).join('')}`;}
  function planView(d,t,selected){const ps=d.plans.filter(p=>t.planIds.includes(p.id)),focus=ui.planFocus??selected??ps[0]?.id,p=ps.find(p=>p.id===focus);return `<div class="plan-layout"><section><div class="plan-choices">${ps.map(p=>b(`<span class="plan-selector">${selected===p.id?'●':'○'}</span><span><strong>${e(p.title)}</strong><small>${e(p.kind)} · ${e(p.revision)}</small></span>${selected===p.id?'<span class="selection-label">'+(ui.planDrafts[t.id]?'预览选择':'已选基线')+'</span>':'<span>查看 →</span>'}`,'plan-focus:'+p.id,'plan-choice hover-surface '+(focus===p.id?'focused':''),`aria-pressed="${focus===p.id}"`)).join('')}</div>${section('方案对照')}${table(['比较项',...ps.map(x=>e(x.title))],[['执行范围',...ps.map(x=>e(x.scope))],['检查方式',...ps.map(x=>e(x.checks))],['外部依赖',...ps.map(x=>x.external?'需要外部服务':'无外部服务')],['输出预算',...ps.map(x=>e(x.budget))],['注意事项',...ps.map(x=>e(x.risk))]])}</section><aside class="plan-inspector">${p?`<span class="eyebrow">${e(p.id)} / ${e(p.revision)}</span><h2>${e(p.title)}</h2><ol class="plan-steps">${p.steps.map(x=>`<li>${e(x)}</li>`).join('')}</ol>${detailRows([['执行范围',p.scope],['检查',p.checks],['预算',p.budget]])}${b(selected===p.id?'查看选择依据':'选择此方案','plan-select:'+t.id+':'+p.id,'btn primary')}`:empty('没有可比较方案')}</aside></div>`;}
  function evidenceView(t,d){return t.evidence.length?`<div class="evidence-header"><span>用途、结论与来源</span><span>${t.evidence.length} 项</span></div>${t.evidence.map(x=>{const info=evidenceSummaryFor(x,t,d);return renderEvidenceCard({title:`${info.purpose} · ${x}`,conclusion:info.conclusion,source:`${info.taskRef} · attempt ${info.attemptRef} · digest ${info.digest}`,state:info.attemptRef==='unknown'?'unknown':'recorded',readAtSeq:d?.asOf,currentSeq:d?.asOf,next:'保持不变；原始字节由 evidence.read 提供',technical:`artifact ${x} · requirement ${info.requirementRefs.join(',')||'unknown'}`})+b('查看记录','evidence:'+t.id+':'+x,'text-button')}).join('')}<div class="review-inline"><div><strong>${t.status==='human'?'候选检查与人工审阅分别记录':'证据保留在来源尝试'}</strong><small>缺少 attempt、digest 或验收映射时保留 unknown。</small></div>${b('查看交付与审阅 →','navigate:delivery','btn')}</div>`:empty('尚无交付证据');}
  function attemptView(d,r){const t=taskFor(d,r.taskId),a=t?.attempts.find(a=>a.id===r.id);if(!a)return empty('尝试详情不可用');return head('ATTEMPT',a.id,t.title,tag(a.status))+tabs([['overview','执行详情'],['evidence','证据'],['checks','独立验收']],r.tab??'overview')+(r.tab==='evidence'?evidenceView(t,d):r.tab==='checks'?requirementRows(d,d.requirements.filter(q=>t.requirementIds.includes(q.id))):detailRows([['固定方案',a.plan],['任务版本',t.revision],['执行结果',STATUS[a.status]],['独立验收',STATUS[a.check]],['来源 branch','unknown'],['耗时',a.duration??'未知'],['费用','未知'],['后续',a.status==='unknown'?'读取原回执，不自动重试':t.next]]));}
  function associationView(stage,t,d,selected){
    const plan=d.plans.find(item=>item.id===selected),rows=[];
    if(stage==='design'||stage==='closeout')rows.push(['用户画像','来源 unknown；本轮偏好只在会话内生效，不写入画像','knowledge']);
    const exp=ui.experience[t.id],ready=exp?.status==='ready';
    const expCount=kind=>ready?`${(kind==='knowledge'?exp.knowledge?.data?.hits:exp.semantic?.data?.records)?.filter(item=>kind==='knowledge'||item.record_type===kind).length??0} 条（见相关经验）`:'见本页「相关经验」；未读取前 unknown';
    rows.push(['Skill',expCount('skill'),'skills']);
    rows.push(['Error',expCount('error'),'errors']);
    if(stage!=='execution')rows.push(['Knowledge',expCount('knowledge'),'knowledge']);
    rows.push(['Version',`${t.id}@${t.revision} · ${plan?`${plan.id}@${plan.revision}`:'方案来源 unknown'}`,'versions']);
    rows.push(['Module package',`${t.module??'unknown'} · package version unknown`,'module']);
    return `<dl class="task-associations">${rows.map(([label,value,target])=>`<div><dt>${e(label)}</dt><dd><span>${e(value)}</span>${target==='module'?b('查看技术关系 →','module:'+e(t.module),'association-link'):b('打开 →','navigate:'+target,'association-link')}</dd></div>`).join('')}</dl>`;
  }
  function workIndex(d,target){
    const isPlan=target==='plans';
    const titles=head('WORK / '+(isPlan?'PLANS':'EXECUTION'),isPlan?'方案与派发':'尝试与验收','按对话进入已关联任务',b('对话工作','list','btn'));
    const groups=(d.conversations??[]).map(c=>({ conversation:c,tasks:(d.tasks??[]).filter(t=>c.taskIds.includes(t.id)) }));
    const rows=groups.filter(g=>g.tasks.length).map(({conversation:c,tasks})=>`${section(e(c.title),b(e(STATUS[c.status]),'conversation:'+c.id))}${tasks.map(t=>b(`<span><strong>${e(t.title)}</strong><small>${e(t.id)} · ${e(t.revision)}</small></span><span>${isPlan?(t.selectedPlan?'已选方案':'等待选择'):t.attempts.length+' 次尝试'}</span>${tag(t.status)}<span>进入 →</span>`,'task-tab:'+t.id+':'+target,'work-task-row hover-surface')).join('')}`).join('');
    const links=options.hostResultPage ? '<div class="work-index-actions row"><button type="button" class="btn" data-action="navigate:host-results">查看成果与进度</button><button type="button" class="btn" data-action="navigate:errors">异常与待核对</button></div>' : '';
    return titles+(rows||empty('未见受管任务记录','宿主对话输出可在工作区成果查看。')+links);
  }
  function view(name){if(!supported.has(name)&&!ui.route)return null;if(state.asOf)return head('PROJECT / HISTORY','历史工作空间')+empty('此投影尚未支持历史水位','请使用事件、精确版本查询或回到当前。');const d=data();if(ui.route){const r=ui.route;return crumbs()+({conversation:()=>conversationView(d,r),task:()=>taskView(d,r),attempt:()=>attemptView(d,r),resource:()=>resourceView(ui,r,wsHTML)}[r.type]?.()??'');}if(['skills','errors','knowledge'].includes(name)){const label=name==='skills'?'技能库':name==='errors'?'历史错误库':'知识与方法';const status=capabilityStatus({...(state.catalog??{}),handshake:state.handshake??null},name);if(status.collapsed&&!state.preview&&!(name==='errors'&&options.errorLibraryOnly))return head('PROJECT / LIBRARY',label)+renderCollapsedCapability(status,{next:{label:'查看接线状态',action:'navigate:capabilities'}});if(!ui.library&&!state.preview)return head('PROJECT / LIBRARY',label)+empty(ui.loading?'正在读取资料':ui.reads.library.status==='failed'?'资料读取失败':'资料尚未接入',ui.reads.library.reason??'由可信宿主提供此项目的资料目录。');if(name==='errors'&&options.errorLibraryOnly)return libraryView(ui,'error',wsHTML)+(ui.library?.nextCursor?b('读取下一页错误记录','error-library-next','btn'):'');return libraryView(ui,name==='skills'?'skill':name==='errors'?'error':'knowledge',wsHTML);}if(!d)return head('PROJECT / WORKSPACE',({overview:'项目运行总览',conversations:'对话工作',requirements:'总需求与约束',versions:'资料与版本',recovery:'备份与恢复'})[name]??'执行工作')+empty(ui.loading?'正在读取工作空间':'等待项目工作空间接入',ui.error??'尚未提供对话、任务与需求索引。模块目录和已连接查询仍可使用。');return ({overview:()=>dashboard(d),conversations:()=>listView(d),requirements:()=>goalView(d),versions:()=>versionView(ui,d,wsHTML),recovery:()=>recoveryView(d,wsHTML),compare:()=>scopedWorkView(ui,d,'compare',wsHTML),delivery:()=>scopedWorkView(ui,d,'delivery',wsHTML),outputs:()=>scopedWorkView(ui,d,'outputs',wsHTML),trace:()=>scopedWorkView(ui,d,'trace',wsHTML),dispatch:()=>workIndex(d,'plans'),execution:()=>workIndex(d,'attempts')}[name]?.()??null);}
  function status({compact = false} = {}){
    if(state.preview)return '';
    const statusLabels = {available:'最近读取成功', failed:'刷新失败', unavailable:'未接入', forbidden:'访问不可用', idle:'尚未读取'};
    const rows = [['workspace','工作空间','水位','asOf'], ['library','资料库','生成时间','generatedAt']]
      .map(([key, label, sourceLabel, field]) => {
        const read = ui.reads[key];
        return `<div><strong>${label}</strong> · ${statusLabels[read.status] ?? statusLabels.idle}${read.stale ? ' · 保留上次数据，来源已旧' : ''}${ui.loading ? ' · 正在重读' : ''}<small style="display:block">最近成功：${e(read.lastSuccessAt ?? '暂无')} · 来源${sourceLabel}：${e(read.data?.[field] ?? '未知')}${read.reason ? ' · ' + e(read.reason) : ''}</small></div>`;
      }).join('');
    const details = `<div>工作空间与资料分别读取，不代表同一原子快照。${state.asOf ? '固定历史期间暂停当前投影读取。' : ''}</div>${rows}`;
    if (!compact) return `<div class="notice" role="status" style="display:block;margin-bottom:18px">${details}</div>`;

    const read = ui.reads.workspace;
    const alerts = { failed: '工作空间读取失败', unavailable: '工作空间暂不可读', forbidden: '工作空间访问不可用' };
    const affected = Object.hasOwn(alerts, read.status);
    const alert = affected ? `<div class="workspace-read-alert notice" role="alert"><strong>${alerts[read.status]}</strong>${read.stale ? ' · 正在显示上次读取的数据' : ''}${read.reason ? ' · ' + e(read.reason) : ''}</div>` : '';
    const summary = affected ? '读取详情' : ui.loading ? '正在读取工作空间' : read.status === 'available' ? '工作空间已读取 · 查看来源' : '工作空间读取详情';
    return `${alert}<details class="workspace-read-summary"><summary>${summary}</summary><div class="workspace-read-details">${details}</div></details>`;
  }
  function readSource(key, projectKey) {
    return Promise.resolve()
      .then(() => options[key]?.({project_key:projectKey}) ?? {status:'unavailable',data:null,reason:'宿主未配置此读取服务'})
      .then(value => ({status:'fulfilled',value}), reason => ({status:'rejected',reason}));
  }
  function applyForbidden(read) {
    const newlyForbidden = ui.reads.workspace.status !== 'forbidden';
    if (newlyForbidden) clearProjectData();
    ui.reads.workspace = read;
    ui.reads.library = { ...read };
    ui.error = read.reason;
    if (newlyForbidden) closeDialog();
  }
  function checkedBackground(result, previous) {
    if (result.status !== 'fulfilled' || result.value?.status !== 'available') return result;
    const data = result.value.data, projection = data?.projectContinuity;
    if (data?.projectId === previous.projectId && data.storeId === previous.storeId &&
        projection?.schema === 'project-continuity/1' && projection.projectId === data.projectId &&
        projection.storeId === data.storeId && projection.asOf === data.asOf &&
        /^(0|[1-9]\d{0,18})$/.test(data.asOf) && BigInt(data.asOf) >= BigInt(previous.asOf)) return result;
    return { status: 'rejected', reason: '工作区来源或水位无法核对。' };
  }
  function loadBackground(active) {
    if (!active() || state.disposed || state.preview || state.asOf || !state.open ||
        !state.projectKey || !ui.remote || ui.reads.workspace.status === 'forbidden') return Promise.resolve();
    if (pending) return pending.promise;
    if (background?.current()) return background.promise;
    const { projectKey, generation } = state;
    const request = ui.request;
    const current = () => active() && !state.disposed && !state.asOf && state.open &&
      state.projectKey === projectKey && state.generation === generation && ui.request === request;
    const basis = ui.remote;
    const entry = { current, result: readSource('workspace', projectKey).then(result => checkedBackground(result, basis)) };
    background = entry;
    entry.promise = entry.result.then(result => {
      if (!current()) return;
      const previous = ui.reads.workspace;
      const next = projectionResult(previous, result, 'workspace');
      if (next.status === 'forbidden') {
        applyForbidden(next);
        render();
        return;
      }
      if (next.status === 'available' && JSON.stringify(next.data) === JSON.stringify(previous.data)) {
        // Preserve identity for paginated host results and cached readers.
        next.data = previous.data;
      }
      ui.reads.workspace = next;
      ui.remote = next.data;
      if (next.data !== previous.data || next.status !== previous.status || next.reason !== previous.reason ||
          next.stale !== previous.stale) {
        ui.error = ['workspace','library'].map(key => ui.reads[key].reason).filter(Boolean).join('；') || null;
        render();
      }
    }).finally(() => { if (background === entry) background = null; });
    return entry.promise;
  }
  function load({fresh=false,active=()=>true}={}){
    const projectKey=state.projectKey,generation=state.generation;
    if(!projectKey||state.disposed||(!state.preview&&(state.asOf||!state.open)))return Promise.resolve();
    const currentLoad = pending?.projectKey === projectKey && pending.generation === generation ? pending : null;
    const retryWorkspace = currentLoad?.workspaceFinished && ['failed', 'unavailable'].includes(ui.reads.workspace.status);
    if (currentLoad && !retryWorkspace && (!fresh || currentLoad.waitingForWorkspace)) return currentLoad.promise;
    const sharedResult = background?.current() ? background.result : null;
    const backgroundBasis = sharedResult ? ui.remote : null;
    const id=++ui.request,entry={projectKey,generation};
    ui.loading=true;
    const current=()=>!state.disposed&&id===ui.request&&projectKey===state.projectKey&&generation===state.generation;
    entry.promise=(async()=>{
      if(state.preview){
        if(options.library&&!ui.library){try{const value=await options.library({});if(current())ui.library=value}catch(error){if(current())ui.error=String(error.message??error)}}
      }else{
        // A change received after a GET started needs a read ordered after that GET.
        // Calls arriving before the follow-up starts share that follow-up.
        const priorRead = fresh && (currentLoad && !currentLoad.workspaceFinished ? currentLoad.workspaceResult : sharedResult);
        entry.waitingForWorkspace = Boolean(priorRead);
        const workspaceResult = entry.workspaceResult = priorRead ? priorRead.then(() => {
          entry.waitingForWorkspace = false;
          if (!current() || !active() || !state.open || state.asOf) return null;
          const followUp = readSource('workspace', projectKey);
          return backgroundBasis ? followUp.then(result => checkedBackground(result, backgroundBasis)) : followUp;
        }) : sharedResult ?? readSource('workspace', projectKey);
        const libraryResult = entry.libraryResult = currentLoad?.libraryResult ?? readSource('library', projectKey);
        const result = await workspaceResult;
        if(!result||!current()||state.asOf||!state.open||(fresh&&!active()))return;
        const previous = ui.reads.workspace;
        const workspaceRead = projectionResult(previous,result,'workspace');
        entry.workspaceFinished = true;
        if (workspaceRead.status === 'forbidden') {
          applyForbidden(workspaceRead);
          return;
        }
        ui.reads.workspace = workspaceRead;
        ui.remote = workspaceRead.data;
        render();
        const library = await libraryResult;
        if(!current()||state.asOf||!state.open)return;
        const priorLibrary = previous.status === 'forbidden' ? emptyReadState() : ui.reads.library;
        ui.reads.library = projectionResult(priorLibrary,library,'library');
        ui.library=ui.reads.library.data;
        ui.error=['workspace','library'].map(key=>ui.reads[key]).filter(s=>s.status==='failed'||s.status==='unavailable'||s.status==='forbidden').map(s=>s.reason).join('；')||null;
        if (ui.route?.type === 'task' && ui.reads.workspace.status === 'available'
            && (previous.data?.asOf !== ui.remote?.asOf || previous.stale)) {
          const task = routedTask(data(), ui.route);
          if (task && (ui.route.revision == null || ui.route.revision === task.revision)) await workflow.read(task, data());
        }
      }
    })().finally(()=>{if(pending===entry)pending=null;if(current()){ui.loading=false;render()}});
    pending=entry;render();return entry.promise;
  }
  function invalidate(){ui.request++;ui.loading=false;pending=null;background=null;workflow.invalidate();}
  function hasQueuedRead(){
    return pending?.waitingForWorkspace && pending.projectKey === state.projectKey && pending.generation === state.generation;
  }
  async function refreshWorkspace(source){
    if(!state.projectKey||state.disposed||state.asOf||!state.open||state.preview||typeof options.workspace!=='function'){
      toast('当前没有可重新读取的'+source+'。');
      return;
    }
    const {projectKey,generation}=state;
    await load({fresh:true});
    if(state.disposed||!state.open||state.asOf||state.projectKey!==projectKey||state.generation!==generation)return;
    const read=ui.reads.workspace;
    if(read.status==='available'&&!read.stale)toast(source+'已读取，来源水位 #'+read.data.asOf);
    else toast(source+'读取失败：'+(read.reason??'未收到可用数据'));
  }
  function clearProjectData(){
    workflow.reset();
    selectActiveTask?.(null);
    Object.assign(ui,initialProjectData());
  }
  function reset(){invalidate();clearProjectData();}
  function branchForm(taskId,branchId){return ui.branchForms[taskId]?.find(item=>item.id===branchId);}
  function updateBranchMeta(taskId,branchId,form){const key=`${taskId}:${branchId}`,nodes=selector=>[...(state.shell?.querySelectorAll?.(selector)??[])];
    const node=nodes('[data-branch-meta]').find(item=>item.dataset.branchMeta===key);if(node)node.textContent=`本地 r${form.revision}${form.frozenRevision===form.revision?' · 已固定':form.frozenRevision!=null?' · 固定版本已过期':' · 草稿'}`;
    ui.formNotices[taskId]=form.frozenRevision===form.revision?'本地表单版本已固定；未创建 Kernel branch 或分发回执。':'本地草稿已修改；请重新核对验收映射后固定当前版本。';
    const notice=nodes('[data-form-notice]').find(item=>item.dataset.formNotice===taskId);if(notice){notice.hidden=false;notice.textContent=ui.formNotices[taskId];}
    const freeze=nodes('[data-action]').find(item=>item.dataset.action===`ws:branch-freeze:${taskId}:${branchId}`);if(freeze)freeze.textContent=form.frozenRevision===form.revision?'本地预览版本已固定':'固定本地表单版本';
    const count=nodes('[data-branch-count]').find(item=>item.dataset.branchCount===key);if(count)count.textContent=`${form.requirementIds.length} / ${form.requirements.length} 项已纳入`;
  }
  function setBranchField(taskId,branchId,field,value){const form=branchForm(taskId,branchId);if(!form)return false;let next;
    if(field==='planId'){const task=taskFor(data(),taskId),plan=data()?.plans.find(item=>item.id===value);if(!task||!plan||!task.planIds.includes(plan.id))return true;next=updateBranchForm(form,'planId',plan.id);next.planRevision=plan.revision;next.scope=plan.scope;next.budget=plan.budget;}
    else next=updateBranchForm(form,field,value);
    ui.branchForms[taskId]=ui.branchForms[taskId].map(item=>item.id===branchId?next:item);updateBranchMeta(taskId,branchId,next);return true;
  }
  function input(event){const target=event.target;if(target.dataset.branchTask&&target.dataset.branchField&&target.type!=='checkbox'&&target.tagName!=='SELECT')return setBranchField(target.dataset.branchTask,target.dataset.branchId,target.dataset.branchField,target.value);const field=target.dataset.wsInput;if(!field)return false;if(field==='scope-task'){ui.scopeTask=target.value;ui.traceSelection=null;render();return true;}const start=target.selectionStart;ui[field==='conversation-search'?'search':'librarySearch']=target.value;render();const next=state.shell.querySelector(`[data-ws-input="${field}"]`);next?.focus();next?.setSelectionRange(start,start);return true;}
  function change(event){const target=event.target;if(target.dataset.branchTask&&target.dataset.branchField==='planId'){const changed=setBranchField(target.dataset.branchTask,target.dataset.branchId,'planId',target.value);if(changed)render();return changed;}if(target.dataset.branchTask&&target.dataset.branchRequirement){const taskId=target.dataset.branchTask,branchId=target.dataset.branchId,form=branchForm(taskId,branchId);if(!form)return true;const ids=new Set(form.requirementIds);target.checked?ids.add(target.dataset.branchRequirement):ids.delete(target.dataset.branchRequirement);const next=updateBranchForm(form,'requirementIds',[...ids]);ui.branchForms[taskId]=ui.branchForms[taskId].map(item=>item.id===branchId?next:item);updateBranchMeta(taskId,branchId,next);return true;}return false;}
  async function action(value){
    if (value === 'error-library-next') {
      const previous = ui.library;
      const generation = state.generation;
      if (!previous?.nextCursor || !options.library || ui.reads.library.stale) return;
      try {
        const result = await options.library({project_key:state.projectKey, cursor:previous.nextCursor});
        if (ui.library !== previous || generation !== state.generation || state.disposed) return;
        if (result?.status !== 'available' || result.data.version !== previous.version ||
            result.data.projectId !== previous.projectId || result.data.storeId !== previous.storeId) {
          throw new Error('错误记录目录已变化，请重新读取。');
        }
        ui.library = result.data;
        ui.reads.library = {...ui.reads.library, data:result.data};
      } catch (error) {
        if (ui.library !== previous || generation !== state.generation || state.disposed) return;
        ui.reads.library = projectionResult(ui.reads.library,{status:'rejected',reason:error},'library');
        ui.library = ui.reads.library.data;
        toast('错误记录未能翻页，请重新读取。');
      }
      render();
      return;
    }
    if(value.startsWith('experience:')){const task=taskFor(data(),value.slice('experience:'.length));if(task)return loadExperience(task);return;}
    if(value.startsWith('workflow:')){
      const [,kind,taskId,branchPin]=value.split(':');
      let id,branchRef;
      try{
        id=decodeURIComponent(taskId);
        if(branchPin!==undefined)branchRef=JSON.parse(decodeURIComponent(branchPin));
      }catch{return;}
      const d=data();
      const task=ui.route?.linkedTask&&ui.route.taskId===id?routedTask(d,ui.route):taskFor(d,id);
      if(!task)return;
      if(kind==='read')return workflow.read(task,d);
      const result=await workflow.action(kind,task,d,branchRef);
      if(result?.submitted===false)toast('动作未提交：'+result.reason);
      return result;
    }
    return handleAction(value,{state,ui,data,push,render,dialog,closeDialog,toast,capability,gateBlock,inspect,options,refreshWorkspace,requirementRows,workflow});
  }
  function keydown(event){if(!event.target?.dataset?.taskStage||!['ArrowLeft','ArrowRight','Home','End'].includes(event.key))return false;const ids=['design','execution','closeout'],index=ids.indexOf(event.target.dataset.taskStage),next=event.key==='Home'?0:event.key==='End'?2:(index+(event.key==='ArrowRight'?1:-1)+ids.length)%ids.length;event.preventDefault();ui.route.tab=ids[next];render();state.shell.querySelector(`[data-task-stage="${ids[next]}"]`)?.focus();return true;}
  function snapshot() {
    const current = data();
    const read = ui.reads.workspace;
    const loading = !current && pending && !pending.workspaceFinished && read.status !== 'forbidden';
    const workspaceRead = state.preview
      ? { status: 'example', stale: false, lastSuccessAt: current?.observedAt ?? null, observedAt: current?.observedAt ?? null }
      : loading ? { ...read, status: 'loading' } : read;
    return { data: current, preview: state.preview, workspaceRead };
  }
  return {view,action,input,change,keydown,load,loadBackground,hasQueuedRead,reset,status,invalidate,snapshot,openExactTask,clearRoute(){ui.route=null;ui.history=[]},dispose:invalidate};
}
function handleAction(value,context){return workspaceAction(value,context,wsHTML);}
import { workspaceAction } from './workspace-actions.js';
