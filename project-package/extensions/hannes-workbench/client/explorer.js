import { selectWorkspace } from './workspace-data.js';
import { ROLES, SAMPLE, STATES } from './data.js';
const e = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const button = (label, action, cls = 'text-button') => `<button type="button" class="${cls}" data-action="${action}">${label}</button>`;
const rows = values => `<div class="detail-facts">${values.map(([label,value])=>`<div><span>${e(label)}</span><strong>${e(value)}</strong></div>`).join('')}</div>`;
export const PREVIEW_PROJECTS = [
  {key:'delivery-example',name:'交付演练',projectId:'preview-project',storeId:'preview-store',group:'示例工作区',access:'read',identity:'sample'},
  {key:'empty-example',name:'空白项目',projectId:'preview-empty',storeId:'preview-empty-store',group:'示例工作区',access:'read',identity:'sample'},
];
export function projectList(projects, selected, filter = '') {
  return `<div class="project-list">${projects.filter(p=>(p.name+' '+p.projectId+' '+p.group).toLowerCase().includes(filter.toLowerCase())).map(p=>`<button class="project-choice hover-surface ${p.key===selected?'selected':''}" data-action="project-select:${e(p.key)}"><span class="project-monogram">${e(p.name.slice(0,1))}</span><span><strong>${e(p.name)}</strong><small>${e(p.group)} · ${e(p.projectId)}</small></span><span class="choice-state">${p.key===selected?'正在查看':'进入 →'}</span></button>`).join('')||'<p class="empty">没有匹配项目</p>'}</div>`;
}
export function explorerBreadcrumbs(state) {
  const route=state.route;if(!route)return '';
  return `<div class="object-breadcrumbs">${button('模块关系','route-root')}<span>/</span>${button(e(ROLES[route.moduleId]?.[0]??route.moduleId),'enter-module:'+route.moduleId)}${route.taskId?`<span>/</span>${button(e(route.taskId),'enter-task:'+route.taskId)}`:''}${route.attemptId?`<span>/</span><strong>${e(route.attemptId)}</strong>`:''}</div>`;
}
import { renderModuleVersion } from './module-version.js';
export function explorerContent(state) {
  const route=state.route;if(!route)return '';
  const node=state.catalog?.nodes.find(n=>n.node_id===route.moduleId);const role=ROLES[route.moduleId]??[];
  const demo=state.preview && state.projectKey==='delivery-example';
  const task=route.taskId;const attempt=route.attemptId;
  const tabs=attempt?[['overview','执行详情'],['evidence','候选与证据']]:task?[['overview','任务概况'],['requirements','需求版本'],['attempts','执行尝试'],['evidence','交付证据']]:[['overview','职责概况'],['children','内部模块'],['tasks','关联任务'],['implementation','实现入口']];
  const tab=route.tab??'overview';
  let body='';
  if(attempt){
    const data=demo?SAMPLE.attempts.find(a=>a.attempt_id===attempt):state.data?.attempts?.find(a=>a.attempt_id===attempt);
    if(!data)body='<div class="empty">当前水位没有此尝试的详情投影。</div>';
    else if(tab==='evidence')body=demo?outputRows(attempt):'<div class="empty">证据索引尚未接入。</div>';
    else body=rows([['执行状态',STATES[data.status]??data.status],['独立验收',STATES[data.verification_result]??data.verification_result??'未检查'],['策略',data.strategy_id],['派发基线',data.packet_id],['效果确认',data.status==='unknown'?'等待观察，不自动重跑':'按原记录核对']])+`<div class="section-title"><h2>后续检查</h2></div><p class="muted">${e(data.reason??'查看精确候选与原始验收记录。')}</p>${button('查看候选与证据 →','route-tab:evidence','btn')}`;
  }else if(task){
    if(tab==='attempts')body=demo?attemptRows(SAMPLE.attempts):state.data?.attempts?attemptRows(state.data.attempts):'<div class="empty">此任务的尝试尚未读取。</div>';
    else if(tab==='requirements')body=demo?SAMPLE.requirements.map(r=>`<div class="object-row hover-surface"><div><strong>${e(r.title)}</strong><small>${e(r.id)} · ${e(r.revision)}</small></div><span>${r.required?'必需':'可选'}</span>${button('检查依据 ↗','requirement-detail:'+r.id)}</div>`).join(''):'<div class="empty">逐项需求正文尚未接入。</div>';
    else if(tab==='evidence')body=demo?outputRows(): '<div class="empty">交付与制品索引尚未接入。</div>';
    else body=rows([['任务',task],['精确版本',state.taskRef?.revision_id],['当前查看项目',state.projectId],['对话任务绑定','独立由宿主核验'],['任务阶段',demo?'等待人工审阅':'见项目账本']])+`<div class="section-title"><h2>执行路径</h2></div><div class="journey-links">${button('需求版本','route-tab:requirements','journey-node hover-surface')}${button('执行尝试 →','route-tab:attempts','journey-node hover-surface')}${button('交付证据 →','route-tab:evidence','journey-node hover-surface')}</div>`;
  }else{
    if(tab==='children'){
      const children=state.catalog?.nodes.filter(n=>n.navigation_parent===route.moduleId)??[];
      body=children.length?children.map(n=>`<button class="object-row hover-surface" data-action="enter-module:${n.node_id}"><div><strong>${e(ROLES[n.node_id]?.[0])}</strong><small>${e(n.node_id)}</small></div><span>进入 →</span></button>`).join(''):'<div class="empty">此节点没有下一级模块。</div>';
    }else if(tab==='tasks'){const workspace=selectWorkspace(state.preview,state.projectKey,state.workspace?.remote);const tasks=workspace?.tasks?.filter(t=>t.module===route.moduleId)??[];body=tasks.length?tasks.map(t=>`<button class='object-row hover-surface' data-action='ws:task:${e(t.id)}'><span class='project-monogram'>◇</span><div><strong>${e(t.title)}</strong><small>${e(t.id)} · ${e(t.revision)}</small></div><span>进入任务 →</span></button>`).join(''):'<div>当前索引没有此模块的关联任务。</div>'; }
    else if(tab==='implementation')body=rows([['源码入口',role[2]],['目录文档',node?.document],['节点类型',node?.node_kind]])+'<p class="muted">此处显示登记入口，浏览器不直接读取本地源码。</p>';
    else body=`<p class="module-intro">${e(role[1])}</p>${renderModuleVersion(route.moduleId,state.moduleVersion?.[route.moduleId],{preview:demo})}${rows([['节点',route.moduleId],['上级',node?.navigation_parent??'项目根'],['直接依赖',(node?.depends_on??[]).length],['关联节点',(node?.related_to??[]).length]])}<div class="section-title"><h2>依赖去向</h2></div><div class="dependency-list">${(node?.depends_on??[]).map(id=>button(`<span>${e(ROLES[id]?.[0])}</span><code>${e(id)}</code><span>→</span>`,'enter-module:'+id,'dependency-link hover-surface')).join('')||'<p class="muted">无直接依赖</p>'}</div>`;
  }
  const tabPrefix=`explorer-${route.moduleId}-${task??attempt??'module'}`.replace(/[^A-Za-z0-9_-]/g,'-');
  const tabMarkup=tabs.map(([id,label])=>`<button id="${tabPrefix}-${id}-tab" role="tab" aria-selected="${tab===id}" aria-controls="${tabPrefix}-${id}-panel" data-action="route-tab:${id}">${label}</button>`).join('');
  const panels=tabs.map(([id])=>id===tab
    ? `<section id="${tabPrefix}-${id}-panel" class="object-depth" role="tabpanel" aria-labelledby="${tabPrefix}-${id}-tab" tabindex="0">${body}</section>`
    : `<section id="${tabPrefix}-${id}-panel" class="object-depth" role="tabpanel" aria-labelledby="${tabPrefix}-${id}-tab" tabindex="0" hidden></section>`
  ).join('');
  return `<div class="detail-header"><div><div class="eyebrow">${attempt?'ATTEMPT':task?'TASK':'MODULE SPACE'}</div><h1>${e(attempt??(task?'报告交付包':role[0]))}</h1><p class="muted">${e(attempt??task??route.moduleId)}</p></div>${button('← 返回上一级','route-back','btn')}</div><div class="segmented nested-tabs" role="tablist">${tabMarkup}</div>${panels}`;
}
function attemptRows(attempts){return attempts.map(a=>`<button class="object-row hover-surface" data-action="enter-attempt:${e(a.attempt_id)}"><div><strong>${e(a.attempt_id)}</strong><small>${e(a.strategy_id)} · ${e(a.packet_id)}</small></div><span>${e(STATES[a.status]??a.status)}</span><span>${e(STATES[a.verification_result]??a.verification_result??'未检查')}</span><span>进入 →</span></button>`).join('')}
function outputRows(attempt){return SAMPLE.outputs.filter(o=>!attempt||o.attempt===attempt).map(o=>`<button class="object-row hover-surface" data-action="file:${o.path}"><div><strong>${e(o.path)}</strong><small>${e(o.attempt)} · ${o.digest}…</small></div><span>${e(o.bytes)} bytes</span><span>查看 ↗</span></button>`).join('')||'<div class="empty">暂无已确认的输出。</div>'}
