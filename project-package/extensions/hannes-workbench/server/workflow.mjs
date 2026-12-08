export const WORKFLOW_ACTIONS=Object.freeze(['read','freeze','create','send','reconcile']);
export const WORKFLOW_SCHEMA='workbench-workflow/1';
const writes=new Set(WORKFLOW_ACTIONS.filter(action=>action!=='read'));
const branchActions=new Set(['send','reconcile']);
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const identifier=value=>typeof value==='string'&&/^[a-zA-Z0-9_.:-]{1,200}$/.test(value);
const seq=value=>typeof value==='string'&&/^(0|[1-9][0-9]*)$/.test(value);
const canonical=value=>Array.isArray(value)?value.map(canonical):plain(value)?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
const sameJson=(left,right)=>JSON.stringify(canonical(left))===JSON.stringify(canonical(right));
const refKeys=['project_id','object_type','object_id','revision_id'];
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export const workflowInputSchema={type:'object',additionalProperties:false,properties:{
  project_key:{type:'string',pattern:'^[a-zA-Z0-9_-]{1,80}$'},action:{type:'string',enum:WORKFLOW_ACTIONS},
  task_ref:{type:'object',additionalProperties:false,properties:{...Object.fromEntries(refKeys.map(key=>[key,{type:'string',minLength:1,maxLength:200}])) ,digest:{type:'string',pattern:'^[a-f0-9]{64}$'}},required:[...refKeys,'digest']},
  as_of_seq:{type:'string',pattern:'^(0|[1-9][0-9]{0,18})$'},
  payload:{type:'object',additionalProperties:true},expected_heads:{type:'array',maxItems:100,items:{type:'object'}},
  idempotency_key:{type:'string',minLength:1,maxLength:200},
},required:['action','task_ref']};

export function validateWorkflowConfig(workflow){
  if(workflow===undefined)return null;
  if(!plain(workflow)||Object.keys(workflow).some(key=>!['read','execute','authorize'].includes(key))||!['read','execute','authorize'].every(key=>typeof workflow[key]==='function'))throw new TypeError('workflow requires trusted read, execute and authorize callbacks');
  return workflow;
}
function exactRef(ref,projectId,task=false){
  const allowed=task?[...refKeys,'digest']:refKeys;
  if(!plain(ref)||Object.keys(ref).length!==allowed.length||refKeys.some(key=>!identifier(ref[key]))||Object.keys(ref).some(key=>!allowed.includes(key))||ref.project_id!==projectId||(task&&(ref.object_type!=='task'||!digest(ref.digest))))throw new TypeError('exact in-project workflow reference required');
  return ref;
}
function expectedHead(head,projectId){if(!plain(head)||Object.keys(head).some(key=>!['object_ref','pointer_name','expected_head_version'].includes(key))||!['object_ref','pointer_name','expected_head_version'].every(key=>Object.hasOwn(head,key))||!identifier(head.pointer_name)||!seq(head.expected_head_version))throw new TypeError('invalid workflow expected head');exactRef(head.object_ref,projectId);}
function safeJson(value,depth=0,rejectIdentity=false){
  if(depth>16)throw new TypeError('workflow payload depth exceeded');
  if(value===null||typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value)))return;
  if(typeof value==='string'){if(value.length>16000)throw new TypeError('workflow payload string too long');return;}
  if(Array.isArray(value)){if(value.length>500)throw new TypeError('workflow payload array too long');for(const item of value)safeJson(item,depth+1,rejectIdentity);return;}
  if(!plain(value))throw new TypeError('workflow payload must be JSON');
  if(Object.keys(value).length>100)throw new TypeError('workflow payload object too large');
  for(const [key,item]of Object.entries(value)){if(['__proto__','prototype','constructor'].includes(key)||(rejectIdentity&&['actor','principal','session_key','invocation_context_id','is_human'].includes(key)))throw new TypeError('workflow identity or unsafe field forbidden');safeJson(item,depth+1,rejectIdentity);}
}
export function validateWorkflowInput(input,project){
  if(!plain(input)||Object.keys(input).some(key=>!['project_key','action','task_ref','as_of_seq','payload','expected_heads','idempotency_key'].includes(key))||!WORKFLOW_ACTIONS.includes(input.action))throw new TypeError('invalid workflow input');
  if(input.project_key!==undefined&&(typeof input.project_key!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(input.project_key)))throw new TypeError('invalid workflow project key');
  exactRef(input.task_ref,project.projectId,true);
  if(input.as_of_seq!==undefined&&(input.action!=='read'||!seq(input.as_of_seq)||input.as_of_seq.length>19))throw new TypeError('invalid workflow read watermark');
  if(input.payload!==undefined&&!plain(input.payload))throw new TypeError('workflow payload object required');
  safeJson(input.payload??{},0,true);
  if(input.expected_heads!==undefined&&(!Array.isArray(input.expected_heads)||input.expected_heads.length>100))throw new TypeError('bounded workflow expected heads required');
  for(const ref of input.expected_heads??[])expectedHead(ref,project.projectId);
  if(input.idempotency_key!==undefined&&(typeof input.idempotency_key!=='string'||!input.idempotency_key.trim()||input.idempotency_key.length>200))throw new TypeError('invalid workflow idempotency key');
  if(writes.has(input.action)&&(!input.idempotency_key||!Array.isArray(input.expected_heads)))throw new TypeError('workflow write requires idempotency key and expected heads');
  if(Buffer.byteLength(JSON.stringify(input))>200000)throw new TypeError('workflow input too large');
  return structuredClone(input);
}
function validateTemplate(action,template,project){
  if(!writes.has(action)||!plain(template)||typeof template.schema!=='string'||!template.schema.trim()||template.schema.length>160||!plain(template.payload)||Object.keys(template).some(key=>!['schema','payload','expected_heads'].includes(key)))throw new TypeError('invalid workflow action template');
  safeJson(template.payload);
  if(template.expected_heads!==undefined){
    if(!Array.isArray(template.expected_heads)||template.expected_heads.length>100)throw new TypeError('bounded workflow template expected heads required');
    template.expected_heads.forEach(head=>expectedHead(head,project.projectId));
  }
}
function validateBranchTemplates(value,project){
  if(!plain(value.branchTemplates)||Object.keys(value.branchTemplates).some(action=>!branchActions.has(action)))throw new TypeError('invalid workflow branch template map');
  for(const [action,templates] of Object.entries(value.branchTemplates)){
    if(!Array.isArray(templates)||templates.length>100)throw new TypeError('bounded workflow branch templates required');
    const seen=new Set();
    for(const template of templates){
      validateTemplate(action,template,project);
      const {batch_id,branch_id}=template.payload;
      const selector=JSON.stringify([batch_id,branch_id]);
      const branch=value.branches.find(item=>item?.payload?.batch_id===batch_id&&item.payload.branch_id===branch_id);
      const head=template.expected_heads?.[0];
      if(template.schema!=='protocol-1.1/execution_flow.dispatch.'+action||!identifier(batch_id)||!identifier(branch_id)
        ||seen.has(selector)||!branch||template.expected_heads?.length!==1||head.pointer_name!=='current'
        ||head.object_ref.object_type!=='execution_flow_dispatch_branch'
        ||branch.pinnedTaskRef?.project_id!==project.projectId||branch.pinnedTaskRef.object_type!=='task'
        ||branch.pinnedTaskRef.object_id!==value.taskRef.object_id
        ||value.eligibility?.branches?.[branch_id]?.[action]?.available!==true
        ||!refKeys.every(key=>head.object_ref[key]===branch.objectRef?.[key])||!sameJson(template.expected_heads,branch.expectedHeads)){
        throw new TypeError('workflow branch template must pin a distinct projected branch');
      }
      seen.add(selector);
    }
  }
}
export function validateWorkflowProjection(value,project,taskRef){
  if(!plain(value)||value.schema!==WORKFLOW_SCHEMA||!['available','unavailable'].includes(value.status)||typeof value.stale!=='boolean'||value.projectId!==project.projectId)throw new TypeError('invalid workflow projection');
  exactRef(value.taskRef,project.projectId,true);
  if([...refKeys,'digest'].some(key=>value.taskRef[key]!==taskRef[key])||!seq(value.asOf))throw new TypeError('workflow projection task or watermark mismatch');
  if(!Array.isArray(value.expectedHeads)||value.expectedHeads.length>100)throw new TypeError('workflow projection expected heads required');
  value.expectedHeads.forEach(ref=>expectedHead(ref,project.projectId));
  if(!plain(value.capabilities)||!plain(value.templates))throw new TypeError('workflow capability map and templates required');
  for(const [action,capability]of Object.entries(value.capabilities)){if(!writes.has(action)||!plain(capability)||typeof capability.available!=='boolean'||Object.keys(capability).some(key=>!['available','reason'].includes(key)))throw new TypeError('invalid workflow capability');}
  for(const [action,template]of Object.entries(value.templates))validateTemplate(action,template,project);
  for(const name of ['forms','branches','receipts'])if(!Array.isArray(value[name])||value[name].length>500)throw new TypeError('bounded workflow projection list required');
  if(value.branchTemplates!==undefined)validateBranchTemplates(value,project);
  safeJson(value);
  if(Buffer.byteLength(JSON.stringify(value))>800000)throw new TypeError('workflow projection too large');
  return structuredClone(value);
}
function matchesWorkflowTemplate(projection,input){
  const {action}=input;
  const branchAction=branchActions.has(action)&&projection.branchTemplates!==undefined;
  if(branchAction&&!sameJson(projection.liveTaskRef,input.task_ref))return false;
  const candidates=branchAction?projection.branchTemplates[action]??[]:[projection.templates[action]];
  return candidates.filter(template=>template&&sameJson(input.payload??{},template.payload)
    &&sameJson(input.expected_heads,template.expected_heads??projection.expectedHeads)).length===1;
}
export function createWorkflowService({workflow,directory,authorizeProject,isDisposed=()=>false}){
  return {name:'kernel.workbench.workflow',kind:'command',timeoutMs:30000,maxResultBytes:1048576,inputSchema:workflowInputSchema,outputSchema:{type:'object',additionalProperties:true},handler:async(input,invocation)=>{
    if(isDisposed())throw new Error('workbench disposed');
    if(!invocation?.actor||typeof invocation.actor.id!=='string'||!invocation.actor.id.trim())throw new Error('trusted invocation actor required for workflow');
    const project=directory.get(input?.project_key),valid=validateWorkflowInput(input,project);
    await authorizeProject?.(project,'kernel.workbench.workflow',invocation);
    let allowed;try{allowed=await workflow.authorize({project,invocation,action:valid.action,input:structuredClone(valid)});}catch{throw new Error('workflow authorization is unknown');}
    if(allowed!==true)throw new Error('workflow is not authorized');
    if(isDisposed())throw new Error('workbench disposed');
    const projection=validateWorkflowProjection(await workflow.read(project,invocation,{...valid,action:'read'}),project,valid.task_ref);
    if(valid.as_of_seq!==undefined&&projection.asOf!==valid.as_of_seq)throw new Error('workflow read watermark mismatch');
    if(valid.action!=='read'&&(projection.status!=='available'||projection.stale||projection.capabilities[valid.action]?.available!==true||!matchesWorkflowTemplate(projection,valid)))throw new Error('workflow action template is unavailable, stale or changed');
    const value=valid.action==='read'?projection:await workflow.execute(project,invocation,valid);
    if(isDisposed())throw new Error('workbench disposed');
    if(valid.action!=='read'){safeJson(value);if(!plain(value)||Buffer.byteLength(JSON.stringify(value))>800000)throw new TypeError('invalid workflow action result');}
    return value;
  }};
}
