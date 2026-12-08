// An opt-in projection supplied by the trusted host. It is not a new Kernel RPC.
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,160}$/.test(value);
const text = value => typeof value === 'string' && value.length <= 12000;
const strings = value => Array.isArray(value) && value.length <= 500 && value.every(text);
const range = value => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite) && value[0] >= 0 && value[0] <= value[1] && value[1] <= 100;
const requireFields = (item, fields) => { if (!item || fields.some(key => !text(item[key]))) throw new TypeError('workspace text fields required'); };
const unique = values => new Set(values).size === values.length;
const exact = (ref, projectId, type) => ref?.project_id === projectId && ref.object_type === type &&
  id(ref.object_id) && id(ref.revision_id) && /^[a-f0-9]{64}$/.test(ref.digest);
const refPart = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(value);
const basisPin = (ref, projectId) => ref?.project_id === projectId &&
  [ref.object_type, ref.object_id, ref.revision_id].every(refPart) && /^[a-f0-9]{64}$/.test(ref.digest);

function activeDeliveryValid(value, projectId, taskId) {
  const { snapshotRef, approval, verification, operation, review } = value;
  const ref = (item, type) => exact(item, projectId, type);
  if (!ref(snapshotRef, 'delivery_snapshot') ||
      !ref(approval?.objectRef, 'approval') || approval.snapshotId !== snapshotRef.object_id ||
      !['pending', 'approved'].includes(approval.state) || !ref(verification?.attemptRef, 'attempt') ||
      !ref(verification.candidateRef, 'candidate_manifest') ||
      !Array.isArray(verification.verificationRefs) || verification.verificationRefs.length < 1 ||
      verification.verificationRefs.length > 60 || !verification.verificationRefs.every(item => ref(item, 'verification'))) return false;
  if (review !== undefined && (approval.state !== 'pending' || !review || !/^[a-f0-9]{64}$/.test(review.snapshotDigest) ||
      !['test', 'production'].includes(review.evidenceMode) || !ref(review.taskRef, 'task') || review.taskRef.object_id !== taskId ||
      typeof review.basisTruncated !== 'boolean' || !Array.isArray(review.basisRefs) || review.basisRefs.length > 12 ||
      !review.basisRefs.every(item => basisPin(item, projectId)) ||
      (review.expiresAt !== null && (!text(review.expiresAt) || !Number.isFinite(Date.parse(review.expiresAt)))))) return false;
  if (operation == null) return true;
  if (approval.state !== 'approved' || !ref(operation.objectRef, 'delivery') ||
      operation.operationId !== operation.objectRef.object_id ||
      !['prepared', 'claimed', 'applying', 'applied', 'failed', 'unknown'].includes(operation.state)) return false;
  return operation.effectStatus === undefined
    ? operation.observationStatus === undefined
    : (operation.state === 'applied' && operation.effectStatus === 'applied' && operation.observationStatus === 'confirmed_applied') ||
      (operation.state === 'failed' && operation.effectStatus === 'absent_final' && operation.observationStatus === 'confirmed_absent') ||
      (operation.state === 'unknown' && ['absent_pending', 'unknown'].includes(operation.effectStatus)
        && operation.observationStatus === 'unknown');
}

export function validateWorkspace(raw, project, { trustedRuntime = false } = {}) {
  if (raw == null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.projectId !== project.projectId || (project.storeId != null && raw.storeId !== project.storeId)) throw new TypeError('workspace project scope mismatch');
  if (!/^(0|[1-9][0-9]*)$/.test(raw.asOf??'')) throw new TypeError('workspace watermark required');
  if (raw.windowLabels !== undefined && (!Array.isArray(raw.windowLabels) || raw.windowLabels.length > 24 || !raw.windowLabels.every(value => text(value) && value.length <= 120))) throw new TypeError('invalid workspace window labels');
  const copy=structuredClone(raw);
  for(const name of ['conversations','tasks','requirements','plans','versions','backups']) {
    if(!Array.isArray(copy[name]) || copy[name].length>500) throw new TypeError('bounded workspace '+name+' required');
    const ids=copy[name].map(item=>item?.id);
    if(!ids.every(id) || new Set(ids).size!==ids.length) throw new TypeError('unique workspace IDs required');
  }
  const tasks=new Map(copy.tasks.map(t=>[t.id,t])), conversations=new Map(copy.conversations.map(c=>[c.id,c]));
  const requirements=new Set(copy.requirements.map(x=>x.id)),plans=new Set(copy.plans.map(x=>x.id));
  for(const c of copy.conversations){
    requireFields(c,['title','status']);
    if(!['running','human','unknown','planning','completed'].includes(c.status) || !unique(c.taskIds??[]))throw new TypeError('invalid conversation state');
    if(c.steps!==undefined && (!Array.isArray(c.steps)||c.steps.length>100||!c.steps.every(step=>Array.isArray(step)&&step.length===3&&text(step[0])&&range(step.slice(1)))))throw new TypeError('invalid conversation steps');
    if(!Array.isArray(c.taskIds)||!c.taskIds.every(key=>tasks.has(key)&&tasks.get(key).conversationId===c.id))throw new TypeError('conversation task association mismatch');
    if (c.requirementIds !== undefined && (!Array.isArray(c.requirementIds) || !unique(c.requirementIds)
        || !c.requirementIds.every(key => requirements.has(key)))) throw new TypeError('conversation requirement association mismatch');
    if (c.bindingCoverage !== undefined && !['verified','unknown'].includes(c.bindingCoverage)) throw new TypeError('invalid session binding coverage');
  }
  for(const t of copy.tasks){
    requireFields(t,['title','revision','status','module']);
    if(!conversations.has(t.conversationId)||!conversations.get(t.conversationId).taskIds.includes(t.id))throw new TypeError('task conversation association mismatch');
    if(!Array.isArray(t.requirementIds)||!t.requirementIds.every(key=>requirements.has(key))||!Array.isArray(t.planIds)||!t.planIds.every(key=>plans.has(key)))throw new TypeError('task reference missing');
    if(t.selectedPlan!=null&&!t.planIds.includes(t.selectedPlan))throw new TypeError('selected plan outside task');
    if(!Array.isArray(t.attempts)||!Array.isArray(t.evidence))throw new TypeError('attempt and evidence indexes required');
    if(t.attempts.length>500||!strings(t.evidence)||!unique(t.attempts.map(a=>a?.id))||!unique(t.requirementIds)||!unique(t.planIds))throw new TypeError('invalid task index');
    for(const a of t.attempts){requireFields(a,['id','status','check','plan']);if(!id(a.id)||!t.planIds.includes(a.plan)||!range(a.range)||(!['passed','failed','not_run'].includes(a.check)&&!(trustedRuntime&&a.check==='unknown')))throw new TypeError('invalid attempt');}
    if(t.selectedCandidate!=null&&(!id(t.selectedCandidate)||!t.attempts.some(a=>a.id===t.selectedCandidate)))throw new TypeError('selected candidate outside task');
    if (t.activeDelivery !== undefined) {
      if (!trustedRuntime) delete t.activeDelivery;
      else if (!t.activeDelivery || !activeDeliveryValid(t.activeDelivery, copy.projectId, t.id)) throw new TypeError('invalid active delivery fact');
    }
    for(const [name,states,reference] of [['approval',['pending','approved','rejected','superseded','expired','revoked'],'snapshotId'],['delivery',['prepared','claimed','applying','applied','failed','unknown'],'operationId']]){
      const fact=t[name];if(fact==null)continue;
      const allowedKeys=name==='approval'?['state',reference,'review']:['state',reference];
      if (trustedRuntime) allowedKeys.push(...(name === 'approval' ? ['objectRef']
        : ['objectRef', 'snapshotRef', 'archiveRef', 'artifactCount', 'artifacts']));
      if(typeof fact!=='object'||Array.isArray(fact)||!states.includes(fact.state)||Object.keys(fact).some(key=>!allowedKeys.includes(key))||(fact[reference]!=null&&!id(fact[reference])))throw new TypeError('invalid '+name+' fact');
      // Phase 1 (20261027-phase1-evidence-review): approval carries the E2 review
      // context from approvals.queue — evidence labels, risks, waiters, TTL.
      if(name==='approval'&&fact.review!==undefined){
        const rv=fact.review;
        if(typeof rv!=='object'||Array.isArray(rv)||Object.keys(rv).some(key=>!['evidence','risks','requirementRefs','waiters','ttl'].includes(key)))throw new TypeError('invalid approval review context');
        for(const listKey of ['evidence','risks','requirementRefs']){
          if(rv[listKey]!==undefined&&(!Array.isArray(rv[listKey])||rv[listKey].length>50||!rv[listKey].every(x=>text(x)&&x.length<=300)))throw new TypeError('invalid approval review '+listKey);
        }
        if(rv.waiters!==undefined){
          const w=rv.waiters;
          if(typeof w!=='object'||Array.isArray(w)||Object.keys(w).some(key=>!['requestedBy','requestedSeq','taskTitle'].includes(key)))throw new TypeError('invalid approval review waiters');
          if(w.requestedBy!==undefined&&!text(w.requestedBy,240))throw new TypeError('invalid approval review waiters');
          if(w.requestedSeq!==undefined&&!/^(0|[1-9][0-9]*)$/.test(w.requestedSeq))throw new TypeError('invalid approval review waiters');
          if(w.taskTitle!==undefined&&!text(w.taskTitle,240))throw new TypeError('invalid approval review waiters');
        }
        if(rv.ttl!==undefined){
          const ttl=rv.ttl;
          if(typeof ttl!=='object'||Array.isArray(ttl)||!['never','unknown','elapsed','active'].includes(ttl.state)||Object.keys(ttl).some(key=>!['state','expiresAt','remainingSeconds'].includes(key)))throw new TypeError('invalid approval review ttl');
          if(ttl.expiresAt!==undefined&&!text(ttl.expiresAt,40))throw new TypeError('invalid approval review ttl');
          if(ttl.remainingSeconds!==undefined&&(!Number.isInteger(ttl.remainingSeconds)||ttl.remainingSeconds<0||ttl.remainingSeconds>31536000))throw new TypeError('invalid approval review ttl');
        }
      }
    }
  }
  for (const q of copy.requirements) {
    requireFields(q, ['title','text','status','revision','check']);
    if (typeof q.required !== 'boolean') throw new TypeError('invalid requirement');
    if (q.acceptanceItems !== undefined && (!Array.isArray(q.acceptanceItems) || q.acceptanceItems.length > 32
        || !q.acceptanceItems.every(item => typeof item?.item_id === 'string'
          && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item.item_id)
          && text(item.criterion) && typeof item.required === 'boolean')
        || !unique(q.acceptanceItems.map(item => item.item_id)))) throw new TypeError('invalid acceptance item projection');
    if (q.acceptanceItemsTruncated !== undefined && typeof q.acceptanceItemsTruncated !== 'boolean')
      throw new TypeError('invalid acceptance item coverage');
  }
  for(const p of copy.plans){requireFields(p,['title','revision','kind','scope','checks','risk','budget']);if(!strings(p.steps)||!strings(p.skills)||typeof p.external!=='boolean')throw new TypeError('invalid plan');}
  for(const v of copy.versions){requireFields(v,['title','current']);if(!Array.isArray(v.revisions)||!v.revisions.length||v.revisions.length>500||!unique(v.revisions.map(r=>r?.id))||!v.revisions.some(r=>r.id===v.current))throw new TypeError('invalid version head');for(const r of v.revisions){requireFields(r,['id','time','summary']);if(!id(r.id)||!strings(r.lines))throw new TypeError('invalid revision');}}
  for(const b of copy.backups){requireFields(b,['title','seq','time','digest','state']);if(!/^(0|[1-9][0-9]*)$/.test(b.seq))throw new TypeError('invalid backup watermark');}
  if(copy.goal){requireFields(copy.goal,['id','revision','title','text']);if(!strings(copy.goal.criteria)||!strings(copy.goal.exclusions))throw new TypeError('invalid project goal');}
  if(Buffer.byteLength(JSON.stringify(copy))>800000)throw new TypeError('workspace projection too large');
  return copy;
}
export function validateLibrary(raw,project){
  if(!raw||raw.projectId!==project.projectId||(project.storeId!=null&&raw.storeId!==project.storeId)||!Array.isArray(raw.items)||raw.items.length>300||!text(raw.generatedAt)||Buffer.byteLength(JSON.stringify(raw))>800000)throw new TypeError('invalid project library');
  const copy=structuredClone(raw);if(!unique(copy.items.map(x=>x?.id)))throw new TypeError('duplicate library IDs');
  for(const item of copy.items){requireFields(item,['id','title','category','source','digest','body']);if(!id(item.id)||!['skill','error','knowledge'].includes(item.kind)||!strings(item.tags)||!/^[a-f0-9]{64}$/.test(item.digest))throw new TypeError('invalid library item');if(item.currentUpdate){requireFields(item.currentUpdate,['date','status','summary','source','digest']);if(!/^[a-f0-9]{64}$/.test(item.currentUpdate.digest))throw new TypeError('invalid current library source');}}
  return copy;
}
export function projectSelection(input) {
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>k!=='project_key') || (input.project_key!==undefined && (typeof input.project_key!=='string'||!/^[a-zA-Z0-9_-]{1,80}$/.test(input.project_key))))throw new TypeError('invalid workspace selection');
  return input.project_key;
}
