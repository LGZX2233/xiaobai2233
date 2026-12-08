// Read-only wire validation. No actor, filesystem path or write capability crosses
// this boundary from the browser.
import { validateLifecycleRecordData } from './lifecycle.mjs';
const collections=['inputs','requirements','architecture','flows','errors','skills','hostEvents'];
const kinds={inputs:'input',requirements:'requirement',architecture:'architecture',flows:'flow',errors:'error',skills:'skill',hostEvents:'host_event'};
function validateRecord(item){
  if(item.scope!==undefined&&(!item.scope||!['project','session','unknown'].includes(item.scope.kind)||(item.scope.kind==='session'&&!/^[a-f0-9]{64}$/.test(item.scope.conversationRef??''))))throw new TypeError('invalid lifecycle record scope');
  if(item.relations!==undefined&&(!Array.isArray(item.relations)||item.relations.length>100||item.relations.some(ref=>!['corrects','supersedes'].includes(ref.type)||!Object.values(kinds).includes(ref.kind)||typeof ref.recordId!=='string'||!/^[1-9][0-9]*$/.test(ref.seq??'')||! /^[a-f0-9]{64}$/.test(ref.digest??'')||BigInt(ref.seq)>=BigInt(item.seq))))throw new TypeError('invalid lifecycle exact relation');
  validateLifecycleRecordData(item.kind,item.data);
}
export function validateLifecycleProjection(value,project){
  if(!value || typeof value!=='object' || Array.isArray(value) || value.projectId!==project.projectId || (project.storeId!=null && value.storeId!==project.storeId))throw new TypeError('lifecycle project scope mismatch');
  if(!/^(0|[1-9][0-9]*)$/.test(value.asOf??'') || !Number.isFinite(Date.parse(value.generatedAt)) || !['complete','partial'].includes(value.completeness) || !Array.isArray(value.gaps) || value.gaps.some(x=>!x || typeof x!=='object' || typeof x.reason!=='string') || !Array.isArray(value.pendingAnalysis) || value.pendingAnalysis.some(x=>typeof x!=='string') || (value.completeness==='complete'&&(value.gaps.length||value.pendingAnalysis.length)))throw new TypeError('invalid lifecycle source metadata');
  const copy=structuredClone(value);
  for(const key of collections){
    if(!Array.isArray(copy[key]) || copy[key].length>500)throw new TypeError('bounded lifecycle '+key+' required');
    const seen=new Set();
    for(const item of copy[key]){
      if(!item || typeof item.recordId!=='string' || seen.has(item.recordId) || item.kind!==kinds[key] || !/^(0|[1-9][0-9]*)$/.test(item.seq??'') || BigInt(item.seq)>BigInt(copy.asOf) || !Number.isFinite(Date.parse(item.recordedAt)) || !item.source || typeof item.source.ref!=='string' || !/^[a-f0-9]{64}$/.test(item.digest??'') || !item.data || typeof item.data!=='object' || Array.isArray(item.data))throw new TypeError('invalid lifecycle record');
      validateRecord(item);
      seen.add(item.recordId);
    }
  }
  const stats=copy.statistics?.errors;
  if(!stats || !Number.isSafeInteger(stats.uniqueIssues) || stats.uniqueIssues<0 || !Number.isSafeInteger(stats.occurrences) || stats.occurrences<stats.uniqueIssues || stats.denominator!==null || stats.failureRate!==null || typeof stats.sample!=='string' || stats.deduplicationKey!=='occurrenceId' || !copy.statistics.skills || !Number.isSafeInteger(copy.statistics.skills.observations) || copy.statistics.skills.observations<copy.skills.length || copy.statistics.skills.aggregateScore!==null)throw new TypeError('invalid lifecycle statistics');
  if(Buffer.byteLength(JSON.stringify(copy))>800000)throw new TypeError('lifecycle projection too large');
  return copy;
}

export function validateLifecycleHistory(value,project){
  if(!value||value.projectId!==project.projectId||(project.storeId!=null&&value.storeId!==project.storeId)||!Object.values(kinds).includes(value.kind)||typeof value.recordId!=='string'||!Array.isArray(value.records)||value.records.length>100||!/^(0|[1-9][0-9]*)$/.test(value.asOf??'')||!value.selection||!['all','project','session','unknown'].includes(value.selection.scope)||(value.selection.conversationRef!==undefined&&(!/^[a-f0-9]{64}$/.test(value.selection.conversationRef)||value.selection.scope!=='session'))||(value.nextBeforeSeq!==null&&!/^[1-9][0-9]*$/.test(value.nextBeforeSeq??'')))throw new TypeError('invalid lifecycle history');
  const copy=structuredClone(value);let previous=null;
  for(const item of copy.records){
    const selectedScope=copy.selection.scope==='all'||item.scope?.kind===copy.selection.scope;
    const selectedConversation=copy.selection.conversationRef===undefined||item.scope?.conversationRef===copy.selection.conversationRef;
    if(item.kind!==copy.kind||item.recordId!==copy.recordId||!/^[1-9][0-9]*$/.test(item.seq??'')||BigInt(item.seq)>BigInt(copy.asOf)||(previous!==null&&BigInt(item.seq)>=previous)||!selectedScope||!selectedConversation||!item.scope||!['project','session','unknown'].includes(item.scope.kind)||(item.scope.kind==='session'&&!/^[a-f0-9]{64}$/.test(item.scope.conversationRef??''))||!/^[a-f0-9]{64}$/.test(item.digest??'')||!Number.isFinite(Date.parse(item.recordedAt))||typeof item.source?.ref!=='string')throw new TypeError('invalid lifecycle history record');
    validateRecord(item);previous=BigInt(item.seq);
  }
  if(copy.nextBeforeSeq!==null&&(!copy.records.length||copy.nextBeforeSeq!==copy.records.at(-1)?.seq))throw new TypeError('invalid lifecycle history cursor');
  if(Buffer.byteLength(JSON.stringify(copy))>800000)throw new TypeError('lifecycle history too large');
  return copy;
}
