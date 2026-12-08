import { validateWorkflowInput, validateWorkflowProjection } from './workflow.mjs';

const commands=Object.freeze({freeze:'execution_flow.task_form.freeze',create:'execution_flow.dispatch.create',send:'execution_flow.dispatch.send',reconcile:'execution_flow.dispatch.reconcile'});
const refFields = ['project_id', 'object_type', 'object_id', 'revision_id'];
const plainRef = ref => Object.fromEntries(refFields.map(key => [key, ref[key]]));
const sameRef = (left, right) => left && right && refFields.every(key => left[key] === right[key]);
const samePin = (left, right) => sameRef(left, right) && left.digest === right.digest;

// Confirming a packet advances the task head. Its form must keep the task
// revision the packet actually approved, even when opened from the newer head.
async function matchesDraftTask(connection, project, page, draft) {
  const basis = draft.payload?.task_ref;
  if (samePin(basis, page.taskRef)) return true;
  const packet = draft.payload?.design_packet_ref;
  const live = page.liveTaskRef;
  if (!samePin(live, page.taskRef) || basis?.object_type !== 'task' ||
      basis.project_id !== live.project_id || basis.object_id !== live.object_id ||
      basis.revision_id === live.revision_id || packet?.object_type !== 'execution_packet' ||
      packet.project_id !== live.project_id || typeof connection.query !== 'function') return false;
  const response = await connection.workflowRead(basis, page.asOf);
  const previous = validateWorkflowProjection(response?.data, project, basis);
  if (previous.asOf !== page.asOf || response.as_of_seq !== page.asOf ||
      response.completeness !== 'complete' || response.gaps?.length !== 0 ||
      previous.stale || previous.taskSourceState !== 'phase_progressed' || !samePin(previous.liveTaskRef, live)) return false;
  const records = await connection.query({query:'context.sync', as_of_seq:page.asOf, payload:{
    purpose:'verify the live task and the confirmed packet for a workbench form',
    watermark:{commit_seq:page.asOf,event_index:0}, object_types:['task','execution_packet'], max_rows:2,
    mandatory_refs:[plainRef(live), plainRef(packet)], inline:'mandatory', max_body_bytes:1048576,
  }});
  if (records.as_of_seq !== page.asOf || records.data?.as_of_seq !== page.asOf ||
      records.required_missing?.length !== 0) return false;
  const body = ref => records.data.bodies?.find(row => sameRef(row.ref, ref) && row.digest === ref.digest)?.body;
  const approved = body(packet);
  return sameRef(body(live)?.packet_ref, packet) && approved?.revoked !== true && sameRef(approved?.task_ref, basis);
}

// The deployment supplies both functions. Neither a browser project key nor a
// model-provided actor chooses credentials, a provider, or a machine session.
export function createKernelWorkflowCallbacks({resolveConnection,authorize,resolveDesignDraft}={}) {
  if(typeof resolveConnection!=='function'||typeof authorize!=='function')throw new TypeError('trusted workflow connection resolver and authorizer required');
  if(resolveDesignDraft!==undefined&&typeof resolveDesignDraft!=='function')throw new TypeError('trusted design draft resolver must be a function');
  const connectionFor=async(project,invocation)=>{
    const value=await resolveConnection(project,invocation);
    if(!value||value.config?.projectId!==project.projectId||!['workflowRead','workflowCommand','workflowReceipt'].every(key=>typeof value[key]==='function'))throw new Error('trusted workflow connection does not match the selected project');
    return value;
  };
  return {
    authorize,
    async read(project,invocation,input) {
      const valid=validateWorkflowInput({...input,action:'read'},project);
      const connection=await connectionFor(project,invocation);
      const response=await connection.workflowRead(valid.task_ref, valid.as_of_seq);
      const data=validateWorkflowProjection(response?.data,project,valid.task_ref);
      if(valid.as_of_seq!==undefined){
        if(response?.as_of_seq!==valid.as_of_seq||data.asOf!==valid.as_of_seq)throw new Error('Kernel workflow watermark mismatch');
        data.templates={};data.designDraftCapability=false;
        if(data.branchTemplates)data.branchTemplates={send:[],reconcile:[]};
        for(const action of Object.keys(data.capabilities))data.capabilities[action]={available:false,reason:'A current workflow read is required'};
        return data;
      }
      // Partial queries or a cursor gap may be displayed, but cannot authorize
      // a write through a cached capability or action template.
      const fresh=response?.freshness?.state==='fresh'&&response?.completeness==='complete'&&
        Array.isArray(response.gaps)&&response.gaps.length===0&&response.as_of_seq===data.asOf&&
        response.freshness.store_head_seq===data.asOf;
      if(!fresh){data.stale=true;if(data.branchTemplates)data.branchTemplates={send:[],reconcile:[]};for(const action of Object.keys(data.capabilities))data.capabilities[action]={available:false,reason:'Kernel source projection is incomplete or stale'};}
      if(fresh&&!data.stale&&data.designDraftCapability===true&&resolveDesignDraft){
        const draft=await resolveDesignDraft(project,invocation,valid.task_ref);
        if(draft!==null&&draft!==undefined){
          if(!Array.isArray(draft.expected_heads)||!await matchesDraftTask(connection,project,data,draft))throw new Error('trusted design draft differs from the exact workflow task');
          data.templates.freeze={schema:'branch_task_form.v1.0.0',payload:draft.payload,expected_heads:draft.expected_heads};
          data.capabilities.freeze={available:true,reason:'Trusted design owner supplied this exact draft; Kernel freeze validates capability and sources.'};
          return validateWorkflowProjection(data,project,valid.task_ref);
        }
      }
      return data;
    },
    async execute(project,invocation,input) {
      const valid=validateWorkflowInput(input,project),command=commands[valid.action];
      if(!command)throw new TypeError('unsupported workflow write');
      const connection=await connectionFor(project,invocation);
      try {
        const response=await connection.workflowCommand({command,payload:valid.payload??{},expected_heads:valid.expected_heads,idempotency_key:valid.idempotency_key});
        return {...response,status:response?.receipt?.status??response?.status??'unknown',action:valid.action,idempotency_key:valid.idempotency_key};
      } catch {
        // A timeout can follow a committed command. Query the original key;
        // never resend the command or substitute a new idempotency key here.
        let receipt=null;
        try{receipt=await connection.workflowReceipt(valid.idempotency_key);}catch{/* outcome remains unknown */}
        return {status:receipt?.status??'unknown',action:valid.action,idempotency_key:valid.idempotency_key,
          recovered:receipt!==null,receipt,reason:receipt===null?'Original command receipt is unavailable; observe or reconcile the original operation.':'Recovered the original durable command receipt.'};
      }
    },
  };
}
