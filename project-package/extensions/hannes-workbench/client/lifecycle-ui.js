import { emptyReadState, projectionResult } from './refresh.js';

const dimensions=['correctness','applicability','reuse_benefit','maintainability'];
const labels={correctness:'正确性',applicability:'适用性',reuse_benefit:'复用收益',maintainability:'维护性'};
const statuses={not_started:'未开始',running:'运行中',blocked:'阻塞',failed:'失败',unknown:'未知',cancelled:'已取消',completed:'已完成'};
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const strings=x=>Array.isArray(x)&&x.every(v=>typeof v==='string');
const historyScopeMatches=(item,selection)=>selection.scope==='all'||(item.scope?.kind===selection.scope&&(selection.conversationRef===undefined||item.scope.conversationRef===selection.conversationRef));
function validateDisplay(value,projectId){
  if(value?.status!=='available')return value;
  const d=value.data;
  if(!object(d)||d.projectId!==projectId||!/^(0|[1-9][0-9]*)$/.test(d.asOf??'')||typeof d.generatedAt!=='string'||!['complete','partial'].includes(d.completeness)||!Array.isArray(d.pendingAnalysis)||!strings(d.pendingAnalysis)||!Array.isArray(d.gaps)||d.gaps.some(x=>!object(x)||typeof x.reason!=='string'))throw new TypeError('生命周期投影身份或来源无效');
  for(const key of ['inputs','requirements','architecture','flows','errors','skills','hostEvents']){
    if(!Array.isArray(d[key])||d[key].length>500||d[key].some(x=>!object(x)||typeof x.recordId!=='string'||!object(x.data)||!object(x.source)||typeof x.source.ref!=='string'||typeof x.digest!=='string'))throw new TypeError('生命周期投影记录无效');
  }
  if(d.inputs.some(x=>typeof x.data.text!=='string')||d.requirements.some(x=>typeof x.data.title!=='string')||d.architecture.some(x=>typeof x.data.diagramSource!=='string'||(x.data.modules!==undefined&&!strings(x.data.modules)))||d.flows.some(x=>!Array.isArray(x.data.nodes)||x.data.nodes.some(n=>!object(n)||typeof n.id!=='string'||!strings(n.dependsOn)||(n.references!==undefined&&!strings(n.references)))))throw new TypeError('生命周期结构化内容无效');
  if(d.errors.some(x=>!strings(x.data.evidence))||d.skills.some(x=>!object(x.data.scores)||!object(x.data.evidence)||dimensions.some(k=>![null,0,1,2].includes(x.data.scores[k])||!strings(x.data.evidence[k])||(x.data.scores[k]!==null&&!x.data.evidence[k].length))))throw new TypeError('生命周期统计或评分证据无效');
  const s=d.statistics?.errors;
  if(!s||!Number.isSafeInteger(s.uniqueIssues)||s.uniqueIssues<0||!Number.isSafeInteger(s.occurrences)||s.occurrences<s.uniqueIssues||s.denominator!==null||s.failureRate!==null)throw new TypeError('生命周期统计范围无效');
  return value;
}
export function createLifecycleUI({state,options,render,html}){
  const {e,head,empty,table}=html;
  let read=emptyReadState(),request=0,pending=null;
  let scope='all',conversationRef='',asOf='',history=null,historyRequest=0;
  const semanticLabels={intent:'目标',context:'背景',reason:'取舍理由',action:'实际行动',result:'结果',limitations:'限制',evidence:'依据',applicability:'适用判断',intervention:'人工补救',unknowns:'未知'};
  const semantics=value=>value&&Object.keys(value).length?`<dl>${Object.entries(value).map(([key,value])=>`<dt>${e(semanticLabels[key]??key)}</dt><dd>${e(value===null?'未知':Array.isArray(value)?value.join(' / '):value)}</dd>`).join('')}</dl>`:'';
  const source=item=>`<div>${semantics(item.data.semantics)}<small class="lifecycle-source">${e(item.scope?.kind==='project'?'项目整体观察':item.scope?.kind==='session'?'对话记录 · '+item.scope.conversationRef.slice(0,12):'范围未知')} · 来源 ${e(item.source.ref)} · 版本 ${e(item.source.revision??item.seq)} · ${e(item.recordedAt)}<br>SHA-256 ${e(item.digest)}${(item.relations??[]).map(ref=>`<br>${ref.type==='corrects'?'纠正':'替代'} ${e(ref.kind)} / ${e(ref.recordId)} @ ${e(ref.seq)} · ${e(ref.digest)}`).join('')}</small>${item.kind?`<button type="button" data-action="lc:history:${e(item.kind)}:${e(item.recordId)}">版本历史</button>`:''}</div>`;
  const details=(title,body)=>`<section class="lifecycle-section"><h2>${e(title)}</h2>${body}</section>`;
  function view(){
    if(state.asOf)return head('PROJECT / LIFECYCLE','生命周期记录')+empty('固定历史期间暂停当前投影读取','生命周期 journal 水位独立于内核历史水位。');
    const d=read.data;
    const controls=`<div class="graph-tools"><label>范围 <select data-lifecycle="scope">${[['all','全部'],['project','项目整体'],['session','对话'],['unknown','未知']].map(([value,label])=>`<option value="${value}" ${scope===value?'selected':''}>${label}</option>`).join('')}</select></label>${scope==='session'?`<label>对话 <select data-lifecycle="conversation"><option value="">全部对话</option>${(d?.conversations??[]).map(item=>`<option value="${e(item.ref)}" ${conversationRef===item.ref?'selected':''}>${e(item.ref.slice(0,12))}</option>`).join('')}</select></label>`:''}<label>journal 水位 <input data-lifecycle="asOf" inputmode="numeric" value="${e(asOf)}" placeholder="当前" size="8"></label><button type="button" data-action="lc:apply">读取</button><button type="button" data-action="lc:current">返回当前</button></div>`;
    const banner=`<div class="notice" role="status" style="display:block"><strong>${read.status==='available'?'记录已读取':read.status==='failed'?'记录读取失败':read.status==='unavailable'?'生命周期尚未接入':'尚未读取'}${read.stale?' · 保留上次数据，来源已旧':''}</strong><div>最近成功 ${e(read.lastSuccessAt??'未知')} · 独立水位 ${e(d?.asOf??'未知')} · ${e(d?.completeness??'未知')}</div>${read.reason?`<div>${e(read.reason)}</div>`:''}</div>`;
    if(!d)return head('PROJECT / LIFECYCLE','生命周期记录','需求、设计、执行及方法观察')+controls+banner+empty('等待可信宿主记录','宿主自动保存原始输入；分析与设计由实际使用者显式保存。');
    const historyView=history?details('版本历史',history.error?`<p role="alert">${e(history.error)}</p>`:history.loading?'<p>读取中</p>':`${history.records.map(item=>`<article class="lifecycle-record"><h3>${e(item.kind)} / ${e(item.recordId)} @ ${e(item.seq)}</h3><pre>${e(JSON.stringify(item.data,null,2))}</pre>${source(item)}</article>`).join('')||'<p>无历史记录</p>'}${history.nextBeforeSeq?'<button type="button" data-action="lc:older">更早版本</button>':''}`):'';
    const gaps=d.gaps.map(x=>`<li${x.escalated?' data-escalated="true"':''}>${x.escalated?'<strong>[超时升级]</strong> ':''}${e(x.status)} · ${e(x.reason)}${x.recordId?' · '+e(x.recordId):''}${x.since?' · 自 '+e(x.since):''}</li>`).join('');
    const inputs=d.inputs.map(x=>{const analysis=d.requirements.filter(r=>r.data.inputId===x.recordId);return `<article class="lifecycle-record"><h3>${e(x.recordId)}</h3><blockquote>${e(x.data.text)}</blockquote>${analysis.length?analysis.map(a=>`<div><strong>${e(a.data.title)}</strong><pre>${e(JSON.stringify(a.data.analysis,null,2))}</pre>${source(a)}</div>`).join(''):`<p class="notice">${d.pendingAnalysis?.includes(x.recordId)?'待保存需求分析':'分析已保存，当前投影未包含详情'}</p>`}${source(x)}</article>`}).join('');
    const unlinked=d.requirements.filter(x=>!x.data.inputId||!d.inputs.some(i=>i.recordId===x.data.inputId)).map(x=>`<article class="lifecycle-record"><h3>${e(x.data.title)}</h3>${x.data.inputId?`<p>关联输入 ${e(x.data.inputId)} · 原始输入不在当前展示窗口</p>`:''}<p>${e(x.data.text)}</p>${x.data.analysis?`<pre>${e(JSON.stringify(x.data.analysis,null,2))}</pre>`:''}${source(x)}</article>`).join('');
    const architecture=d.architecture.map(x=>`<article class="lifecycle-record"><h3>${e(x.data.title)}</h3><p>${e(x.data.status)} · ${e((x.data.modules??[]).join(' / '))}</p><pre>${e(x.data.diagramSource)}</pre>${source(x)}</article>`).join('');
    const flows=d.flows.map(x=>`<article class="lifecycle-record"><h3>${e(x.data.title??x.recordId)}</h3>${table(['节点','状态','依赖','证据'],x.data.nodes.map(n=>[e(n.title??n.id),e(statuses[n.status]??n.status),e(n.dependsOn.join(' / ')||'无'),e((n.references??[]).join(' / ')||'未知')]))}${x.data.nodes.filter(n=>n.semantics).map(n=>`<div><strong>${e(n.title??n.id)}</strong>${semantics(n.semantics)}</div>`).join('')}${source(x)}</article>`).join('');
    const stats=d.statistics.errors;
    const errors=`<p>${e(stats.sample)} · 观察分组 ${stats.uniqueIssues} · 实际发生 ${stats.occurrences} · 分母 ${e(stats.denominator??'未知')} · 失败率 ${e(stats.failureRate??'未知')}</p>`+d.errors.map(x=>`<article class="lifecycle-record"><h3>${e(x.data.issueId)} / ${e(x.data.occurrenceId)}</h3><p>${e(x.data.summary)} · ${e(x.data.status)}</p><p>原因：${e(x.data.cause===null?'未知':typeof x.data.cause==='string'?x.data.cause:JSON.stringify(x.data.cause))}</p><p>证据：${e(x.data.evidence.join(' / '))}</p>${source(x)}</article>`).join('');
    const skills=d.skills.map(x=>`<article class="lifecycle-record"><h3>${e(x.data.skillId)} ${e(x.data.version)}</h3><p>${e(x.data.requestId)} · ${e(x.data.stage)} · ${e(x.data.provenance??'可信部署记录')}</p>${table(['维度','评分','证据'],dimensions.map(k=>[labels[k],e(x.data.scores[k]===null?'未知':x.data.scores[k]),e(x.data.evidence[k].join(' / ')||'待观察')]))}${source(x)}</article>`).join('');
    return head('PROJECT / LIFECYCLE','生命周期记录','原始输入、独立观察与来源版本；项目整体观察不等于已确认需求或人工批准')+controls+banner+historyView+(gaps?`<div class="notice" role="alert"><ul>${gaps}</ul></div>`:'')+details('需求与分析',inputs+unlinked||empty('尚无输入记录'))+details('架构与图源',architecture||empty('尚无架构记录'))+details('实际执行流程',flows||empty('尚无流程记录'))+details('错误与统计',errors)+details('Skill 四维观察',skills||empty('尚无方法观察'))+details('宿主事件',`<p>${d.hostEvents.length} 条事件；终止一轮不代表任务完成。</p>`);
  }
  function load(){
    if(state.preview||state.disposed||!state.open||state.asOf||!state.projectKey)return Promise.resolve();
    const key=state.projectKey,generation=state.generation;
    if(pending?.key===key&&pending.generation===generation)return pending.promise;
    const id=++request,entry={key,generation};
    const selection={project_key:key,...scope!=='all'?{scope}:{},...conversationRef?{conversation_ref:conversationRef}:{},...asOf?{as_of_seq:asOf}:{}};
    entry.promise=Promise.resolve().then(()=>options.lifecycle?.(selection)??{status:'unavailable',reason:'宿主未配置生命周期 reader',data:null}).then(value=>validateDisplay(value,state.projectId)).then(value=>({status:'fulfilled',value}),reason=>({status:'rejected',reason})).then(result=>{
      if(state.disposed||!state.open||state.asOf||id!==request||key!==state.projectKey||generation!==state.generation)return;
      read=projectionResult(read,result,'lifecycle');render();
    }).finally(()=>{if(pending===entry)pending=null});pending=entry;return entry.promise;
  }
  async function loadHistory(selection,append=false){
    const id=++historyRequest,key=state.projectKey,generation=state.generation,prior=append?history.records:[];
    history={...selection,records:prior,loading:true};render();
    try{
      const result=await options.lifecycle({project_key:key,history:selection});
      if(id!==historyRequest||state.disposed||!state.open||key!==state.projectKey||generation!==state.generation)return;
      const d=result?.data;
      if(result.status!=='available'||d?.projectId!==state.projectId||d.kind!==selection.kind||d.recordId!==selection.recordId||d.selection?.scope!==selection.scope||d.selection?.conversationRef!==selection.conversationRef||!/^(0|[1-9][0-9]*)$/.test(String(d.asOf??''))||String(d.asOf)!==String(selection.asOf??d.asOf)||!Array.isArray(d.records)||d.records.length>100||d.records.some((item,index)=>item.kind!==d.kind||item.recordId!==d.recordId||!/^[1-9][0-9]*$/.test(item.seq??'')||BigInt(item.seq)>BigInt(d.asOf)||(index>0&&BigInt(item.seq)>=BigInt(d.records[index-1].seq))||!historyScopeMatches(item,selection)||!object(item.data)||!object(item.source)||typeof item.source.ref!=='string'||!/^[a-f0-9]{64}$/.test(item.digest??'')||!Number.isFinite(Date.parse(item.recordedAt))))throw new TypeError('版本历史来源无效');
      if(d.nextBeforeSeq!==null&&(!d.records.length||d.nextBeforeSeq!==d.records.at(-1).seq))throw new TypeError('版本历史来源无效');
      if(prior.length&&d.records.length&&BigInt(d.records[0].seq)>=BigInt(prior.at(-1).seq))throw new TypeError('版本历史游标无效');
      history={...selection,...d,records:[...prior,...d.records],loading:false};
    }catch(error){if(id!==historyRequest||key!==state.projectKey||generation!==state.generation||state.disposed)return;history={...selection,records:prior,error:String(error.message??error),loading:false};}
    render();
  }
  return {view,load,action(value){const [action,kind,...id]=value.split(':');const filter={scope,...scope==='session'&&conversationRef?{conversationRef}:{},...asOf?{asOf}:{} };if(action==='history')return loadHistory({kind,recordId:id.join(':'),...filter,limit:20});if(action==='older'&&history?.nextBeforeSeq)return loadHistory({kind:history.kind,recordId:history.recordId,...filter,beforeSeq:history.nextBeforeSeq,limit:20},true);if(action==='current'){scope='all';conversationRef='';asOf='';history=null;}if(['apply','current'].includes(action)){request++;pending=null;historyRequest++;history=null;read={...emptyReadState(),...(state.preview?{reason:'预览模式不读取宿主记录；连接真实项目后可读取。'}:{})};render();return load();}},change(event){const field=event.target.dataset.lifecycle;if(!field)return false;if(field==='scope'){scope=event.target.value;conversationRef='';history=null;}if(field==='conversation'){conversationRef=event.target.value;history=null;}if(field==='asOf'){asOf=event.target.value;history=null;}return true;},invalidate(){request++;historyRequest++;pending=null},reset(){request++;historyRequest++;pending=null;read=emptyReadState();scope='all';conversationRef='';asOf='';history=null},snapshot:()=>structuredClone(read), currentGaps(projectId){return !asOf && read.status==='available' && !read.stale && read.data?.projectId===projectId ? {gaps:read.data.gaps} : null}};
}
