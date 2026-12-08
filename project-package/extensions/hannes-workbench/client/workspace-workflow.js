import { branchQualificationFacts, executionEvidence, qualifiedBranchTemplate } from './project-execution.js';
import { acceptanceRow } from './acceptance-rows.js';

const ACTIONS=['freeze','create','send','reconcile'];
const LABELS={freeze:'固定受信表单',create:'建立分发批次',send:'发送执行表单',reconcile:'观察原执行'};
const BRANCH_ACTIONS=['send','reconcile'];
const REF_KEYS=['project_id','object_type','object_id','revision_id','digest'];
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const sameRef=(left,right)=>object(left)&&object(right)&&REF_KEYS.every(key=>typeof left[key]==='string'&&left[key]===right[key]);
const branchKey=payload=>typeof payload?.batch_id==='string'&&typeof payload?.branch_id==='string'
  ?JSON.stringify([payload.batch_id,payload.branch_id]):null;
function freezeHeadKey(projection) {
  const draft = projection?.templates?.freeze;
  const formId = draft?.payload?.form_id;
  const guards = (draft?.expected_heads ?? projection?.expectedHeads ?? []).filter(head =>
    head.object_ref?.object_type === 'execution_flow_branch_task_form' &&
    head.object_ref.object_id === formId && head.pointer_name === 'current');
  if (!formId || guards.length !== 1) return null;
  const [head] = guards;
  return JSON.stringify([formId, head.object_ref.revision_id, head.expected_head_version]);
}
const text=value=>typeof value==='string'&&value.trim()?value:'未知';
const refText=ref=>object(ref)&&['project_id','object_type','object_id','revision_id'].every(key=>typeof ref[key]==='string'&&ref[key])?`${ref.project_id}/${ref.object_type}/${ref.object_id}@${ref.revision_id} · SHA-256 ${text(ref.digest)}`:'未知';
const sourceText=value=>({current:'当前',phase_progressed:'仅阶段推进',stale:'已旧',unknown:'未知'})[value]??text(value);
const statusText=value=>({not_started:'尚未发送',not_run:'未检查',pending:'待确认',sent:'已发送',planned:'已计划',acknowledged:'已确认接收',running:'执行中',collecting:'收集中',settled:'已收尾',rejected:'已拒绝',cancelled:'已取消',timeout:'超时',failed:'失败',succeeded:'成功',completed:'已完成',passed:'检查通过',incomplete:'检查未完成',unknown:'未知'})[value]??text(value);
const matchingAttempt=(attempt,branch)=>sameRef(attempt?.objectRef,branch?.binding?.attempt_ref)&&
  (attempt.branchId==null||attempt.branchId===branch.branch_id);
const integrationSource=attempt=>{
  const ref=attempt?.integrationInputsRef;
  return ref?.object_type==='execution_flow_integration_inputs'&&ref.project_id===attempt.objectRef?.project_id&&
    REF_KEYS.every(key=>typeof ref[key]==='string'&&ref[key])&&/^[a-f0-9]{64}$/.test(ref.digest)?ref:null;
};
const attemptEvidence=attempt=>{
  const source=integrationSource(attempt);
  return [
    ['独立检查',attempt.check==='not_run'?'未见检查记录':statusText(attempt.check)],
    ['原生子会话',text(attempt.childSessionId)],
    ...(source?[['整合输入依据',refText(source)]]:[]),
  ];
};
const branchFailure = new Set(['rejected','cancelled','timeout','failed']);
const actionForRead = (label, reason, waitingOn = 'system') => ({
  kind:'workflow_read_only', label, reason, waitingOn, channel:'observe', available:true,
});

function branchCards(projection,{e,detailRows},attempts=[],current=false,controls=()=> ''){
  if(!Array.isArray(projection?.branches)||!projection.branches.length)return '';
  const forms=Array.isArray(projection.forms)?projection.forms:[];
  return `<section class="workflow-branches" aria-label="受信分支记录"><h3>已记录的分支</h3>${projection.branches.map(item=>{
    const payload=object(item?.payload)?item.payload:{},binding=object(payload.binding)?payload.binding:{};
    const form=forms.find(form=>sameRef(form?.objectRef,payload.task_form_ref));
    const ack=Array.isArray(payload.events)?payload.events.find(event=>event?.event_type==='acknowledged'&&event.disposition==='applied'):null;
    const attempt=attempts.find(candidate=>matchingAttempt(candidate,payload));
    return `<article class="workflow-branch"><header><strong>${e(text(payload.branch_id))}</strong><small>分支修订 ${e(text(item?.objectRef?.revision_id))}</small></header><p>${e(text(form?.payload?.branch?.goal))}</p>${detailRows([
      ...(current?branchQualificationFacts(projection,item,form):[]),
      ['固定表单',refText(payload.task_form_ref)],
      ['来源状态',`分支 ${sourceText(item?.dispatchState??item?.sourceState)} · 表单 ${sourceText(form?.sourceState)}`],
      ['发送状态',statusText(payload.send_status)],
      ['ACK',ack?`已记录 · ${text(ack.event_id)}`:'未知'],
      ['业务状态',statusText(payload.status)],
      ['Attempt 意图',refText(payload.attempt_intent_ref)],
      ['Attempt 绑定',refText(binding.attempt_ref)],
      ['Attempt 结果',statusText(attempt?.status)],
      ...(attempt?attemptEvidence(attempt):[]),
      ['Host / Provider',`${text(binding.host_id)} / ${text(binding.provider_id)}`],
      ['Session',text(binding.session_id)],
    ])}${current?controls(item):''}<details><summary>分支原始记录</summary><pre>${e(JSON.stringify(item,null,2))}</pre></details></article>`;
  }).join('')}</section>`;
}
export function exactWorkflowTaskRef(task,projectId){const ref=task?.task_ref;return object(ref)&&Object.keys(ref).length===5&&REF_KEYS.every(key=>typeof ref[key]==='string'&&/^[a-zA-Z0-9_.:-]{1,200}$/.test(ref[key]))&&/^[a-f0-9]{64}$/.test(ref.digest)&&ref.project_id===projectId&&ref.object_type==='task'&&ref.object_id===task.id&&ref.revision_id===task.revision?structuredClone(ref):null;}
export function workflowActionGate(projection,task,workspace,projectId,action,branchRef){
  const ref=exactWorkflowTaskRef(task,projectId);
  if(!ref||!object(projection)||projection.schema!=='workbench-workflow/1'||projection.projectId!==projectId||!sameRef(projection.taskRef,ref))return {allow:false,reason:'缺少当前任务的精确受信投影'};
  if(projection.status!=='available'||projection.stale!==false||projection.asOf!==workspace?.asOf
    ||(projection.storeId!=null&&workspace?.storeId!=null&&workspace.storeId!==projection.storeId))return {allow:false,reason:'工作流来源未就绪或水位已旧'};
  if(!Array.isArray(projection.expectedHeads)||!object(projection.templates)||!object(projection.capabilities))return {allow:false,reason:'缺少固定版本与能力声明'};
  const forBranch=BRANCH_ACTIONS.includes(action)&&Object.hasOwn(projection,'branchTemplates');
  let template=projection.templates[action];
  if(forBranch){
    if(!sameRef(projection.liveTaskRef,ref)||!branchRef)return {allow:false,reason:'请从当前任务选择要办理的分支'};
    const matches=(projection.branches??[]).filter(branch=>sameRef(branch?.objectRef,branchRef));
    const branch=matches.length===1?matches[0]:null;
    const eligibility=projection.eligibility?.branches?.[branch?.payload?.branch_id]?.[action];
    if(!branch||eligibility?.available!==true)return {allow:false,reason:eligibility?.reason??'分支版本或资格已变化，请重新读取'};
    template=qualifiedBranchTemplate(projection.branchTemplates,branch,action);
  }else if(branchRef)return {allow:false,reason:'当前工作流未提供选定分支的固定模板'};
  if(!ACTIONS.includes(action)||projection.capabilities[action]?.available!==true||!object(template)||typeof template.schema!=='string'||!template.schema||!object(template.payload))return {allow:false,reason:projection.capabilities[action]?.reason??'该动作尚未接入'};
  if(template.expected_heads!==undefined&&!Array.isArray(template.expected_heads))return {allow:false,reason:'动作缺少有效的固定版本守卫'};
  return {allow:true,ref,template,target:forBranch?branchKey(template.payload):null};
}
export function createWorkspaceWorkflow({state,render,options}){
  const entries=new Map();let generation=0;
  const keyFor=task=>`${state.projectKey}:${task.id}@${task.revision}`;
  const isActive=task=>{
    const route=state.workspace?.route;
    return !state.workspace||(route?.type==='task'&&route.id===task.id&&
      (route.revision==null||route.revision===task.revision));
  };
  const enabled=()=>!state.preview&&state.workflowConfigured===true&&typeof options.workflow==='function'&&!state.asOf;
  function operationBlocks(entry,action,target){
    const operation=entry?.operation;
    const unsettled=operation&&['unknown','pending'].includes(operation.state);
    if(action==='reconcile')return Boolean(unsettled&&operation.target!==target);
    const previous=target?entry?.branchOperations?.get(target):operation;
    if (!unsettled && action === 'freeze' && previous?.action === 'freeze') {
      const guard = freezeHeadKey(entry.projection);
      if (guard && previous.freezeHead && guard !== previous.freezeHead) return false;
    }
    return Boolean(unsettled||previous?.action===action);
  }
  function read(task,workspace){
    if(!enabled()||!isActive(task))return Promise.resolve();const taskRef=exactWorkflowTaskRef(task,state.projectId);if(!taskRef)return Promise.resolve();
    const key=keyFor(task),prior=entries.get(key),ownGeneration=generation,projectKey=state.projectKey;
    if(prior?.loading){
      if(!options.workflowReadOnly||prior.requestedAsOf===workspace?.asOf)return prior.loading;
      return prior.loading.then(()=>{
        if(ownGeneration!==generation||projectKey!==state.projectKey)return;
        if(prior.projection?.asOf===workspace?.asOf&&!prior.projection?.stale)return;
        return read(task,workspace);
      });
    }
    const entry=prior??{projection:null,operation:null,branchOperations:new Map(),error:null};
    entry.requestedAsOf=workspace?.asOf;
    entries.set(key,entry);
    const asOf=options.workflowReadOnly?workspace?.asOf:undefined;
    const loading=Promise.resolve().then(()=>isActive(task)?options.workflow({project_key:projectKey,action:'read',task_ref:taskRef,...(asOf!=null?{as_of_seq:asOf}:{})}):null).then(value=>{
      if(ownGeneration!==generation||projectKey!==state.projectKey)return;
      if(value===null||!isActive(task)){if(entry.projection)entry.projection={...entry.projection,stale:true};return;}
      if(!object(value)||value.schema!=='workbench-workflow/1'||!sameRef(value.taskRef,taskRef)||value.projectId!==state.projectId)throw new Error('工作流投影与当前任务不一致');
      entry.projection=value;entry.error=null;
    }).catch(error=>{if(ownGeneration===generation){entry.error=String(error?.message??error);if(entry.projection)entry.projection={...entry.projection,stale:true};}}).finally(()=>{
      if(entry.loading===loading)entry.loading=null;
      if(ownGeneration===generation&&isActive(task))render();
    });
    entry.loading=loading;
    return loading;
  }
  async function action(action,task,workspace,branchRef){
    if(options.workflowReadOnly)return {submitted:false,reason:'当前工作台只读'};
    if(!enabled())return {submitted:false,reason:'受信 workflow 服务未注入'};
    if(!isActive(task))return {submitted:false,reason:'任务来源与当前投影不一致'};
    if(!ACTIONS.includes(action))return {submitted:false,reason:'不支持的动作'};
    const key=keyFor(task),entry=entries.get(key);
    const gate=workflowActionGate(entry?.projection,task,workspace,state.projectId,action,branchRef);
    if(!gate.allow)return {submitted:false,reason:gate.reason};
    if(entry?.busy)return {submitted:false,reason:'上一动作仍在进行'};
    if(operationBlocks(entry,action,gate.target))return {submitted:false,reason:'存在原操作，请核对所选分支的原回执'};
    const projectKey=state.projectKey,ownGeneration=generation;
    const newKey=()=>`workbench-${globalThis.crypto?.randomUUID?.()??`${Date.now()}-${Math.random().toString(36).slice(2)}`}`;
    const before=entry.operation;
    const previousOperation=gate.target?entry.branchOperations.get(gate.target):before;
    const priorObservation=entry.observation;
    const observingOriginal=action==='reconcile'&&priorObservation?.target===gate.target;
    const input=observingOriginal?structuredClone(priorObservation.input):{project_key:projectKey,action,task_ref:gate.ref,payload:structuredClone(gate.template.payload),expected_heads:structuredClone(gate.template.expected_heads??entry.projection.expectedHeads),idempotency_key:newKey()};
    const id=input.idempotency_key;
    const recordOperation=operation=>{
      entry.operation={...operation,target:gate.target};
      if(gate.target)entry.branchOperations.set(gate.target,entry.operation);
    };
    entry.busy=true;
    if(action==='reconcile'){
      entry.observation={input:structuredClone(input),target:gate.target,state:'pending'};
      recordOperation({key:previousOperation?.key??id,observationKey:id,action:previousOperation?.action??action,state:'pending',receipt:previousOperation?.receipt??null});
    }else{recordOperation({key:id,action,state:'pending',receipt:null,
      ...(action==='freeze'?{freezeHead:freezeHeadKey(entry.projection)}:{})});entry.observation=null;}
    render();
    if(!isActive(task)){
      entry.busy=false;entry.operation=before;entry.observation=priorObservation;
      if(gate.target){
        if(previousOperation)entry.branchOperations.set(gate.target,previousOperation);
        else entry.branchOperations.delete(gate.target);
      }
      return;
    }
    try{const result=await options.workflow(input);if(ownGeneration!==generation||projectKey!==state.projectKey)return;
      const outcome=result?.state??result?.status??'unknown';
      recordOperation({...entry.operation,state:outcome,receipt:result});
      if(action==='reconcile')entry.observation=['accepted','completed','failed','succeeded','rejected','cancelled'].includes(outcome)?null:{input:structuredClone(input),target:gate.target,state:outcome};
      entry.error=null;
      await read(task,workspace);
    }catch(error){if(ownGeneration===generation){entry.error=String(error?.message??error);recordOperation({...entry.operation,state:'unknown'});if(action==='reconcile')entry.observation={input:structuredClone(input),target:gate.target,state:'unknown'};}}
    finally{if(ownGeneration===generation){entry.busy=false;if(isActive(task))render();}}
    return {submitted:true,idempotencyKey:id};
  }
  function branchControls(task,workspace,{e,b}){
    return branch=>{
      if(options.workflowReadOnly||typeof b!=='function')return '';
      const entry=entries.get(keyFor(task));
      if(!entry?.projection?.branchTemplates)return '';
      const ref=branch.objectRef;
      const actions=BRANCH_ACTIONS.map(action=>{
        const gate=workflowActionGate(entry.projection,task,workspace,state.projectId,action,ref);
        if(!gate.allow)return '';
        const command=`workflow:${action}:${encodeURIComponent(task.id)}:${encodeURIComponent(JSON.stringify(ref))}`;
        const reason=operationBlocks(entry,action,gate.target)?'请先核对原操作':entry.busy?'上一动作仍在进行':'使用此分支的受信固定模板';
        const label=action==='send'?'确认发送此分支':'查证此分支的原操作';
        return b(label,command,'btn',`${entry.busy||operationBlocks(entry,action,gate.target)?'disabled':''} title="${e(reason)}"`);
      }).join('');
      const operation=entry.branchOperations.get(branchKey(branch.payload));
      const receipt=operation&&operation!==entry.operation
        ? `<p class="muted">原动作幂等键：<code>${e(operation.key)}</code></p>` : '';
      return receipt+(actions?`<div class="workflow-action-bar">${actions}</div>`:'');
    };
  }
  function executionView(task,workspace,h){
    const {e,detailRows}=h;
    const entry=entries.get(keyFor(task)),projection=entry?.projection;
    const current=projectionIsCurrent(projection,task,workspace);
    const branches=Array.isArray(projection?.branches)?projection.branches:[];
    const status=entry?.loading?'正在读取执行来源':entry?.error?'执行来源读取失败':
      !enabled()?'受信执行来源未接入':!projection?'尚未读到执行来源':!current?'执行来源已旧或与当前水位不同':
      branches.length?'已读取受信分支记录':'当前视图未返回分支记录';
    const attempts=Array.isArray(task.attempts)?task.attempts:[];
    const candidates=current?taskAttempts(task):[];
    const matched=new Set(candidates.filter(attempt=>branches.some(branch=>matchingAttempt(attempt,branch?.payload))));
    const standalone=attempts.filter(attempt=>!matched.has(attempt));
    return `<section class="workflow-connection" aria-label="执行与会话"><h2>执行与会话</h2>
      <p role="status">${e(status)}${projection?.asOf!=null?' · 水位 #'+e(projection.asOf):''}</p>
      ${branchCards(projection,h,candidates,current,branchControls(task,workspace,h))}
      ${standalone.length?`<section aria-label="执行尝试"><h3>独立列出的执行尝试</h3>${standalone.map(attempt=>`<article class="workflow-branch"><h4>${e(text(attempt.id))}</h4>
        ${detailRows([['尝试来源',refText(attempt.objectRef)],['记录给出的分支标识',text(attempt.branchId)],['尝试结果',statusText(attempt.status)],...attemptEvidence(attempt)])}</article>`).join('')}</section>`:''}
    </section>`;
  }
  function projectionIsCurrent(projection,task,workspace){
    return projection?.status==='available'&&projection.stale===false&&typeof workspace?.asOf==='string'&&projection.asOf===workspace.asOf&&
      (projection.storeId==null||workspace.storeId==null||projection.storeId===workspace.storeId)&&
      sameRef(projection.taskRef,exactWorkflowTaskRef(task,state.projectId));
  }
  function checkRows(task, workspace) {
    const projection = entries.get(keyFor(task))?.projection;
    if (!projectionIsCurrent(projection, task, workspace)) return [];
    const evidence = executionEvidence(projection, projection.taskRef);
    return evidence.checks.flatMap(check => (check.results ?? []).map(result =>
      acceptanceRow(projection.asOf, check, result)));
  }
  function taskAttempts(task){
    return (Array.isArray(task.attempts)?task.attempts:[]).filter(attempt=>attempt.objectRef?.project_id===state.projectId&&
      attempt.objectRef.object_type==='attempt'&&attempt.objectRef.object_id===attempt.id);
  }
  function nextAction(task,workspace,{workspaceStale=false,stage}={}){
    if(workspaceStale||!enabled()||!isActive(task)||!exactWorkflowTaskRef(task,state.projectId))return null;
    if(!['dispatch_ready','executing','verifying'].includes(task.phase))return null;
    const entry=entries.get(keyFor(task)),projection=entry?.projection;
    const branches=Array.isArray(projection?.branches)?projection.branches:null;
    if(task.phase==='dispatch_ready'&&!branches?.length)return null;
    if(!projectionIsCurrent(projection,task,workspace)){
      if(projection&&projection.asOf!==workspace?.asOf)return {
        ...actionForRead('任务与执行记录的水位不同','重新读取当前任务及分支，再确定下一步。'),kind:'projection_stale',
      };
      const label=entry?.error?'执行记录读取失败':projection?'执行记录已旧':entry?.loading?'正在读取执行记录':'读取当前任务的执行记录';
      return {...actionForRead(label,'需要当前任务的分支和尝试记录来确定下一步。'),withoutControl:Boolean(entry?.loading)};
    }
    if(!branches||projection.coverage?.branchesTruncated===true)return actionForRead('分支记录不完整','需要查看完整的分支记录。');
    if(!branches.length)return null;

    if(branches.some(branch=>!object(branch?.payload)||branch.dispatchState!=='current')){
      return actionForRead('分发依据需要复核','查看原分支和当前版本，确认哪些结果仍适用。','me');
    }
    const attempts=taskAttempts(task);
    const linked=branches.map(branch=>({
      branch:branch.payload, attempt:attempts.find(attempt=>matchingAttempt(attempt,branch.payload)),
    }));
    if(linked.some(({branch,attempt})=>['unknown','pending'].includes(branch.send_status)||
      branch.status==='unknown'||['unknown','interrupted','cancel_pending'].includes(attempt?.status))){
      return actionForRead('查看原分支的回执','发送或执行效果尚未确认，请按原操作核对。','me');
    }
    if(projection.coverage?.branchesTruncated!==false||projection.coverage?.formsTruncated!==false||
      linked.some(({branch,attempt})=>branch.status==='settled'&&!attempt)){
      return actionForRead('分支结果待补齐','需要完整分支列表和精确绑定的尝试记录。');
    }

    const completed=linked.filter(({branch,attempt})=>branch.send_status==='sent'&&branch.status==='settled'&&attempt?.status==='completed').length;
    if(linked.some(({branch,attempt})=>branchFailure.has(branch.status)||branchFailure.has(attempt?.status))){
      return actionForRead('查看未完成分支',`${completed} / ${branches.length} 条分支执行完成。先核对未完成分支的原因。`,'me');
    }
    if(completed!==branches.length){
      return actionForRead('等待分支结果',`${completed} / ${branches.length} 条分支执行完成。`,'execution');
    }
    if(branches.length<2||task.selectedCandidate||task.approval||task.delivery)return null;

    const integration=attempts.find(attempt=>integrationSource(attempt));
    const label=integration?.status==='completed'?'核对整合候选的独立验收':
      integration?'查看整合尝试':'整合分支结果并独立验收';
    return {
      kind:'workflow_closeout', label, waitingOn:integration?.status==='running'?'execution':'me', channel:'observe', available:true,
      reason:`${completed} 条分支执行完成。交付需要一个覆盖当前任务必需项的已验收候选。`,
      ...(stage==='closeout'?{withoutControl:true}:{}),
    };
  }
  function topologyFacts(task,workspace,{workspaceStale=false}={}){
    const entry=entries.get(keyFor(task)),projection=entry?.projection;
    if(workspaceStale||!projectionIsCurrent(projection,task,workspace)){
      const unavailable=workspaceStale?'来源已旧':entry?.loading?'正在读取':entry?.error?'读取失败':
        projection?'来源已旧':enabled()?'尚未读取':'来源未知';
      return {form:unavailable,dispatch:unavailable,sent:''};
    }
    function label(records,truncated,unit){
      if(!Array.isArray(records))return '未知';
      if(!records.length)return truncated?'记录未完整':'未见记录';
      return `${truncated?'至少 ':''}${records.length} ${unit}`;
    }
    const sent=Array.isArray(projection.branches)
      ? projection.branches.filter(branch=>branch?.payload?.send_status==='sent').length
      : 0;
    return {
      form:label(projection.forms,projection.coverage?.formsTruncated,'份表单'),
      dispatch:label(projection.branches,projection.coverage?.branchesTruncated,'条分支记录'),
      sent:sent?`已发送 ${projection.coverage?.branchesTruncated?'至少 ':''}${sent} 条`:'',
    };
  }
  function view(task,workspace,h,{showBranches=true}={}){
    if(state.preview)return '';
    const {e,b,detailRows}=h,entry=entries.get(keyFor(task));
    if(!enabled())return `<section class="workflow-connection"><strong>执行写入未接入</strong><p>当前工作台保留只读；由受信宿主配置工作流通道后才能固定、分发或观察回执。</p></section>`;
    const projection=entry?.projection,operation=entry?.operation;
    const current=projectionIsCurrent(projection,task,workspace);
    const actions=projection?.branchTemplates?ACTIONS.filter(action=>!BRANCH_ACTIONS.includes(action)):ACTIONS;
    return `<section class="workflow-connection" aria-label="受信工作流">${options.workflowReadOnly?'<h2>受信执行记录</h2>':'<h2>受信执行通道</h2><p>下列动作仅使用宿主提供的固定模板；上方本地草稿编辑不会自动进入该模板。</p>'}${detailRows([['来源水位',projection?.asOf??'未知'],['投影状态',entry?.loading?'读取中':projection&&!current?'已旧或水位未对齐':current?'可读取':'未就绪'],['任务来源',sourceText(projection?.taskSourceState)],['表单数量',projection?.forms?.length??'未知'],['分支数量',projection?.branches?.length??'未知']])}${entry?.error?`<p class="branch-warning" role="status">${e(entry.error)}</p>`:''}<div class="workflow-action-bar">${b('重新读取依据','workflow:read:'+encodeURIComponent(task.id),'btn')}${options.workflowReadOnly?'':actions.map(action=>{const gate=workflowActionGate(projection,task,workspace,state.projectId,action),blocked=!gate.allow||entry?.busy||operationBlocks(entry,action,null);return b(LABELS[action],'workflow:'+action+':'+encodeURIComponent(task.id),'btn',`${blocked?'disabled':''} title="${e(gate.allow?'使用受信固定模板':gate.reason)}"`)}).join('')}</div>${operation?`<div class="workflow-receipt" role="status"><strong>动作回执 · ${e(({pending:'等待回执',unknown:'结果未知',accepted:'请求已接收',completed:'已记录',failed:'失败',succeeded:'已记录'})[operation.state]??'请核对原始回执')}</strong><small>原动作幂等键：${e(operation.key)}</small>${operation.observationKey?`<small>本次观察幂等键：${e(operation.observationKey)}</small>`:""}<p>原动作回执按原键恢复；显式观察使用独立键，不重新发送执行表单。</p><details><summary>原始回执</summary><pre>${e(JSON.stringify(operation.receipt,null,2)??'尚未收到')}</pre></details></div>`:''}${showBranches?branchCards(projection,h,current?taskAttempts(task):[],current,branchControls(task,workspace,h)):''}${projection?.forms?.length?`<details><summary>固定表单与来源</summary><pre>${e(JSON.stringify(projection.forms,null,2))}</pre></details>`:''}${projection?.templates?`<details><summary>本次动作的固定模板</summary><pre>${e(JSON.stringify(projection.templates,null,2))}</pre></details>`:''}</section>`;
  }
  return {read,action,view,executionView,nextAction,topologyFacts,checkRows,reset(){generation++;entries.clear();},invalidate(){generation++;for(const entry of entries.values()){entry.loading=null;if(entry.busy&&entry.operation)entry.operation={...entry.operation,state:'unknown'};if(entry.observation)entry.observation={...entry.observation,state:'unknown'};entry.busy=false;if(entry.projection)entry.projection={...entry.projection,stale:true};}}};
}
