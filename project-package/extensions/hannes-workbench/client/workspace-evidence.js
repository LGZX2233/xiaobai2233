import { STATUS } from './workspace-data.js';
const APPROVAL_LABELS={pending:'待决定',approved:'已批准',rejected:'已拒绝',superseded:'已替代',expired:'已到期',revoked:'已撤销'};
const DELIVERY_LABELS={prepared:'已准备',claimed:'已认领',applying:'正在应用',applied:'已生效',failed:'失败',unknown:'待确认'};
// local HTML helpers kept identical to wsHTML (workspace-ui.js) so these
// panels render inside the same shadow styles without a circular import.
const e=s=>String(s??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const b=(label,action,cls='text-button',extra='')=>`<button type="button" class="${cls}" data-action="ws:${e(action)}" ${extra}>${label}</button>`;
const section=(title,action='')=>`<div class="section-title"><h2>${title}</h2>${action}</div>`;
const detailRows=rows=>`<dl class="ws-facts">${rows.map(([k,v])=>`<div><dt>${e(k)}</dt><dd>${e(v)}</dd></div>`).join('')}</dl>`;
// Phase 1 (20261027-phase1-evidence-review): preview-only rehearsal bodies for
// the three acceptance evidence kinds. They are *only* shown when the caller is
// in preview mode and says so; a connected project never falls back to them —
// the real path is the kernel `evidence.read` v1.1 query through the host.
const DEMO_EVIDENCE_BODIES={
 'report.md':{mediaType:'text/markdown',kind:'markdown',body:'# 项目报告（预览演示正文）\n\n输入说明：清洗自独立尝试目录，未覆盖原始数据。\n\n处理方法：按 plan-safe 分阶段生成，检查清单与数值分别核对。\n\n结果：必需项 REQ-01 / REQ-02 检查通过；REQ-03 等待独立人工决定。\n\n限制：attempt-c 效果未知，保留观察不自动重试。\n\n来源：attempt-b · 任务 report-bundle@r3'},
 'figures.svg':{mediaType:'image/svg+xml',kind:'svg',body:'<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120" viewBox="0 0 320 120"><rect width="320" height="120" fill="#f6f8fb"/><rect x="30" y="60" width="40" height="40" fill="#4a6fa5"/><rect x="90" y="40" width="40" height="60" fill="#6d8fbf"/><rect x="150" y="25" width="40" height="75" fill="#4a6fa5"/><rect x="210" y="50" width="40" height="50" fill="#9db4d0"/><text x="30" y="20" font-size="13" fill="#233">数据清洗对比（预览演示图形）</text></svg>'},
 'verification.json':{mediaType:'application/json',kind:'json',body:'{\n  "task": "report-bundle",\n  "revision": "r3",\n  "checks": [\n    {"requirement": "REQ-01", "result": "pass", "evidence": "verification.json"},\n    {"requirement": "REQ-02", "result": "pass", "evidence": "figures.svg"},\n    {"requirement": "REQ-03", "result": "pending", "note": "等待独立人工决定"}\n  ],\n  "attempt": "attempt-b",\n  "conclusion": "incomplete: human review outstanding (REQ-03)"\n}'}
};
export function evidenceSummaryFor(name,task,workspace){
  const taskRequirements=new Set(task?.requirementIds??[]);
  const requirements=(workspace?.requirements??[]).filter(item=>taskRequirements.has(item.id)&&item.evidence===name);
  const metadata=Array.isArray(task?.artifacts)?task.artifacts.find(item=>item?.name===name):null;
  const described=value=>typeof value==='string'&&value.trim().length>0?value:null;
  const statusLabel={passed:'已通过',failed:'未通过',running:'检查中',human:'等待人工决定',unknown:'未知',planning:'待确认',not_run:'未检查'};
  const conclusion=requirements.length
    ? requirements.map(item=>`${item.id} ${statusLabel[item.status]??'未知'}`).join('；')
    : '关联验收结论未知';
  return {
    purpose:described(metadata?.purpose)??'用途未知',
    conclusion,
    requirementRefs:requirements.map(item=>`${item.id}@${item.revision}`),
    taskRef:task?.id&&task?.revision?`${task.id}@${task.revision}`:'unknown',
    attemptRef:described(metadata?.attemptRef)??'unknown',
    digest:typeof metadata?.digest==='string'&&/^[a-f0-9]{64}$/.test(metadata.digest)?metadata.digest:'unknown',
  };
}
const b64encode=text=>{const bytes=new TextEncoder().encode(text);let bin='';for(const b of bytes)bin+=String.fromCharCode(b);return btoa(bin);};
const ttlLine=ttl=>{
 if(!ttl)return '过期设置未知';
 if(ttl.state==='never')return '未设置过期时间（不自动到期）';
 if(ttl.state==='elapsed')return '已过期 · 队列扫描会话将其标记为已到期（D2 sweep 触发）';
 const rest=ttl.remainingSeconds!=null?` · 剩余约 ${ttl.remainingSeconds} 秒`:'';
 return `${ttl.state==='active'?'生效中':'状态未知'}${ttl.expiresAt?` · 到期 ${ttl.expiresAt}`:''}${rest}`;
};
export function reviewContextFor(t,d){
 // Real projects: the host projection may carry the E2 context verbatim
 // (approval.review mirrors approvals.queue). Preview: derive demo context.
 if(t.approval?.review)return t.approval.review;
 if(t.approval?.state!=='pending')return null;
 const openReqs=(d?.requirements??[]).filter(q=>t.requirementIds.includes(q.id)&&['human','unknown','running'].includes(q.status));
 const unknownAttempts=t.attempts.filter(a=>a.status==='unknown'||a.check==='not_run');
 return {
  evidence:t.evidence.slice(),
  risks:[
   ...openReqs.map(q=>`${q.id} ${q.title}：${STATUS[q.status]??q.status}`),
   ...unknownAttempts.map(a=>`${a.id} 效果未知：保留原操作观察，不自动重试`),
  ],
  requirementRefs:t.requirementIds.slice(),
  waiters:{requestedBy:'host-agent-1',requestedSeq:'5',taskTitle:t.title},
  ttl:{state:'never'},
 };
}
export function evidencePreviewBody({name,t,cap,availability,preview=false}){
 const demo=DEMO_EVIDENCE_BODIES[name];
 const meta=[['所属任务',t?.title??'—'],['任务版本',t?.revision??'—'],['证据文件',name]];
 let bodyHtml='',actions='',gap='';
 if(availability){
  const paths={
   not_configured:`存储提供方未配置（宿主未接入 evidence provider）。替代路径：在宿主配置中接入存储后用 evidence.read 重试；或经归档导出 archive.export 获取文件。`,
   unavailable:`存储核验失败（摘要或大小与账本记录不一致）。替代路径：先执行存储核验或重建索引，再用 evidence.read 重试；原始账本记录保持完整。`,
   too_large:`正文超过内联上限（${availability.limitLabel??'1 MiB'}）。替代路径：使用归档导出 archive.export 获取完整文件；内核不会静默截断。`,
  };
  gap=`<div class="gate-reason" style="display:block;margin-top:12px"><strong>当前不可读</strong> · ${e(paths[availability.state]??availability.detail??'读取通道未提供原因。')}</div>`;
 }else if(demo&&preview){
  const code=`<pre class="code-detail" style="max-height:280px;overflow:auto">${e(demo.body)}</pre>`;
  const image=demo.kind==='svg'?`<img alt="${e(name)} 图像预览" style="max-width:100%;border:1px solid var(--line,#d8dee9);border-radius:8px;margin:10px 0" src="data:image/svg+xml;base64,${b64encode(demo.body)}">`:'';
  const dl=`<a class="btn" download="${e(name)}" href="data:${demo.mediaType};base64,${b64encode(demo.body)}">下载原文</a>`;
  bodyHtml=`${image}${code}`;
  actions=`<div class="modal-actions">${dl}${b('在外部打开 ↗','evidence-external:'+name,'btn')}</div><p class="scope-caption">预览 · 不写入：正文为演示数据（真实项目由内核 evidence.read 按需加载，超过内联上限自动转下载）。</p>`;
 }else{
  const why=preview
   ?'此文件未提供演示正文。预览演示覆盖三类验收证据（markdown / svg / json）；'
   :'工作区投影只提供文件名索引，未提供此文件的 artifact 引用映射；宿主投影接入映射后由内核 evidence.read 按需加载正文（超过内联上限自动转下载，不静默截断）。';
  gap=`<div class="gate-reason" style="display:block;margin-top:12px"><strong>当前不可读</strong> · ${e(why)}下一步：${e(cap.remediation)}</div>`;
 }
 return `<div class="evidence-preview">${section('来源与完整性',`<span class="muted">预览演示</span>`)}${detailRows([...meta,['能力状态',cap.state==='preview'?'演练通道（演示正文）':cap.state==='available'?'已接入':'未接入']])}${gap}${bodyHtml}${actions}</div>`;
}
export function reviewPanelBody({t,d,chosen,reviewCap,decision}){
 const ctx=reviewContextFor(t,d);
 const waiters=ctx?.waiters;
 const waiterLine=waiters?`${e(waiters.taskTitle??t.title)} · 等待方 ${e(waiters.requestedBy??'未知')}${waiters.requestedSeq?`（自 #${e(waiters.requestedSeq)} 起）`:''}`:'未提供等待方记录';
 const riskList=ctx?.risks?.length?`<ul class="review-risks">${ctx.risks.map(r=>`<li>${e(r)}</li>`).join('')}</ul>`:'<p class="muted">未提供风险摘要</p>';
 const recorded=decision?detailRows([['决定',decision.decision==='approved'?'批准交付':'驳回（退回执行）'],['审阅人',decision.reviewer],['决定时间',decision.at],['理由',decision.reason||'（未填写）'],['范围','预览演练 · 不写入内核']]):'';
 const form=decision?'':`<div class="review-form"><fieldset><legend>决定</legend><label><input type="radio" name="review-decision" value="approved" checked>批准：交付固定快照内的文件</label><label><input type="radio" name="review-decision" value="rejected">驳回：退回执行并说明原因</label></fieldset><label class="confirmation-field">审阅人<input data-review-reviewer aria-label="审阅人" placeholder="做出此决定的人"></label><label class="confirmation-field">决定理由<textarea data-review-reason aria-label="决定理由" placeholder="批准或驳回的依据；将进入审阅记录"></textarea></label></div>`;
 const gate=reviewCap.state==='unavailable'?`<div class="gate-reason" style="display:block;margin-top:12px"><strong>未接入</strong> · ${e(reviewCap.reason)}。下一步：${e(reviewCap.remediation)}</div>`:'';
 const submitRow=decision?'':`<div class="modal-actions">${b('返回交付与审阅','modal-close','btn')}${reviewCap.state==='unavailable'?'':b('记录预览决定 · 不写入','review-submit:'+t.id,'btn primary')}</div><p class="scope-caption">${reviewCap.state==='preview'?'预览 · 不写入：决定仅记录到本地界面，真实决定经可信宿主人工通道（审阅包导出 + 离线决定登记）提交。':''}</p>`;
 return `${section('决策上下文（来自审批队列）')}${detailRows([['任务',t.title+' · '+t.revision],['候选',chosen.label],['固定快照',t.approval?.snapshotId??'未提供快照记录'],['谁在等这个决定',waiterLine],['过期策略',ttlLine(ctx?.ttl)],['证据索引',t.evidence.join(' / ')||'尚无'],['需求关联',ctx?.requirementRefs?.join(' / ')||t.requirementIds.join(' / ')]])}${section('风险与影响')}${riskList}${gate}${recorded}${form}${submitRow}`;
}
export function candidateSelection(ui,task){
 const preview=ui.candidates?.[task.id],id=preview??task.selectedCandidate??null;
 return {id,preview:Boolean(preview),label:id?(preview?'预览选择 · ':'已记录选择 · ')+id:'未提供选择记录',attempt:task.attempts.find(a=>a.id===id)};
}
export function scopedWorkView(ui,d,name,h){
 const {e,b,head,section,table,tag,detailRows,empty}=h,ts=d?.tasks??[],t=ts.find(t=>t.id===ui.scopeTask)??ts[0];
 const title=({compare:'候选比较',delivery:'交付与审阅',outputs:'制品与归档',trace:'证据追溯'})[name];
 if(!t)return head('WORK / '+name.toUpperCase(),title)+empty('暂无任务记录','进入对话工作选择任务，或连接项目后查看。');
 const scope=`<div class="work-scope"><label>当前任务 <select data-ws-input="scope-task" aria-label="当前任务">${ts.map(x=>`<option value="${e(x.id)}" ${x.id===t.id?'selected':''}>${e(x.title)} · ${e(x.revision)}</option>`).join('')}</select></label>${b('进入所属对话 →','conversation:'+t.conversationId)}</div>`;
 const chosen=candidateSelection(ui,t);
 let body='';
 if(name==='compare'){const as=t.attempts;body=as.length?table(['比较项',...as.map(a=>e(a.id))],[['执行结果',...as.map(a=>tag(a.status))],['独立验收',...as.map(a=>tag(a.check))],['采用方案',...as.map(a=>e(a.plan))],['耗时',...as.map(a=>e(a.duration??'未知'))],['费用',...as.map(()=>'<span class="muted">未知</span>')],['任务版本',...as.map(()=>e(t.revision))],['查看依据',...as.map(a=>b('进入尝试 →','attempt:'+t.id+':'+a.id))]])+section('候选选择',e(chosen.label))+`<div class="candidate-options">${as.map(a=>b(`<span class="plan-selector">${chosen.id===a.id?'●':'○'}</span><span><strong>${e(a.id)}</strong><small>${e(STATUS[a.status])} · 验收${e(STATUS[a.check])}</small></span><span>${a.check==='passed'?'比较并选择 →':a.status==='unknown'?'读取原操作 →':'查看未通过依据 →'}</span>`,'candidate:'+t.id+':'+a.id,'plan-choice',`aria-pressed="${chosen.id===a.id}"`)).join('')}</div>`:empty('此任务尚无候选', '进入方案选择，确认派发依据后再创建尝试。');}
 if(name==='delivery'){const approval=t.approval?APPROVAL_LABELS[t.approval.state]:'未提供审阅记录',effect=t.delivery?DELIVERY_LABELS[t.delivery.state]:'未提供效果记录';const pendingReview=t.approval?.state==='pending'?reviewContextFor(t,d):null;body=`<div class="delivery-stage-line">${[['候选',chosen.label],['所选候选验收',chosen.attempt?(STATUS[chosen.attempt.check]??chosen.attempt.check):'未提供所选候选'],['人工审阅',approval],['交付效果',effect]].map(([label,status],i)=>`<div><span>${i+1}</span><strong>${label}</strong><small>${e(status)}</small></div>`).join('')}</div><div class="task-overview-layout"><section>${section('审阅依据索引')}${detailRows([['任务版本',t.revision],['当前方案',t.selectedPlan??'未选择'],['候选',chosen.label],['任务证据索引',t.evidence.join(' / ')||'尚无'],['固定快照',t.approval?.snapshotId??'未提供快照记录'],['人工审阅',approval],['外部效果',effect],['原操作',t.delivery?.operationId??'未提供操作引用']])}<div class="modal-actions">${b('检查交付依据','review:'+t.id,'btn primary')}${b('查看证据','task-tab:'+t.id+':evidence','btn')}</div></section><aside class="attention-rail">${section('需要处理')}<div class="next-step-line"><strong>${e(t.next)}</strong></div>${b(t.delivery?.state==='unknown'?'观察原操作 →':'进入任务 →','task:'+t.id)}${pendingReview?`${section('决定上下文')}${detailRows([['谁在等',pendingReview.waiters?.requestedBy??'未知'],['过期策略',ttlLine(pendingReview.ttl)]])}${pendingReview.risks?.length?`<ul class="review-risks">${pendingReview.risks.slice(0,3).map(r=>`<li>${e(r)}</li>`).join('')}</ul>`:''}`:''}</aside></div>`;}
 if(name==='outputs'){body=section('任务输出',`<span class="muted">${t.evidence.length} 项</span>`)+t.evidence.map(x=>b(`<span class="file-glyph">${x.endsWith('.svg')?'▧':'≡'}</span><span><strong>${e(x)}</strong><small>${e(t.id)} · ${e(t.revision)}</small></span><span>来源与记录 ↗</span>`,'evidence:'+t.id+':'+x,'evidence-row hover-surface')).join('')+(t.evidence.length?'':empty('此任务还没有输出'))+section('归属与保护')+detailRows([['输出来源','所属任务与尝试'],['已采用状态','未提供采用投影，保持未知'],['清理权限','未连接可信清理提供方']]);}
 if(name==='trace'){const selection=ui.traceSelection??'task';body=`<div class="trace-workbench"><div class="trace-network" aria-label="任务证据关系"><div class="trace-column">${b(`<small>任务</small><strong>${e(t.title)}</strong><code>${e(t.revision)}</code>`,'trace-select:task','trace-entity '+(selection==='task'?'selected':''))}</div><span class="trace-arrow">←</span><div class="trace-column">${t.requirementIds.map(id=>b(`<small>需求</small><strong>${e(d.requirements.find(q=>q.id===id)?.title)}</strong><code>${e(id)}</code>`,'requirement:'+id,'trace-entity')).join('')}${b(`<small>确认方案</small><strong>${e(d.plans.find(p=>p.id===t.selectedPlan)?.title??'未选择')}</strong>`,'task-tab:'+t.id+':plans','trace-entity')}</div><span class="trace-arrow">→</span><div class="trace-column">${t.attempts.map(a=>b(`<small>尝试 · ${e(STATUS[a.status])}</small><strong>${e(a.id)}</strong>`,'attempt:'+t.id+':'+a.id,'trace-entity')).join('')||'<span class="muted">尚无尝试</span>'}</div><span class="trace-arrow">→</span><div class="trace-column">${t.evidence.map(x=>b(`<small>证据 / 输出</small><strong>${e(x)}</strong>`,'evidence:'+t.id+':'+x,'trace-entity')).join('')||'<span class="muted">尚无输出</span>'}</div></div><div class="legend"><span>按任务关联索引绘制</span><span>精确字节与版本以原始记录为准</span></div></div>`;}
 return head('WORK / '+name.toUpperCase(),title,'',b('进入任务','task:'+t.id,'btn'))+scope+body;
}

// ---------------------------------------------------------------------------
// Connected projects: the real bytes path (kernel `evidence.read`, v1.1)
// ---------------------------------------------------------------------------

const textFromBase64=b64=>{
 try{const bin=atob(b64);const bytes=Uint8Array.from(bin,c=>c.charCodeAt(0));return new TextDecoder('utf-8').decode(bytes);}catch{return null;}
};
const shortDigest=v=>typeof v==='string'&&v.length>16?`${v.slice(0,12)}…${v.slice(-4)}`:v??'—';

/**
 * Resolve the ledger `artifact` ref for one evidence file of a task.
 *
 * The projection owns the mapping (it knows which artifact a delivery file
 * came from); without it the UI must say so instead of inventing a digest.
 * Accepted shapes, checked in order:
 *   task.artifacts[] = {name, artifact_ref}          (explicit ref)
 *   task.artifacts[] = {name, object_id, revision_id?} (ledger identity)
 */
export function artifactRefFor(task,name){
 const list=task?.artifacts??task?.evidenceArtifacts??[];
 if(!Array.isArray(list))return null;
 const hit=list.find(a=>a&&(a.name===name||a.filename===name||a.path===name));
 if(!hit)return null;
 const ref=hit.artifact_ref??hit.artifactRef??hit.ref;
 if(ref&&typeof ref==='object'&&ref.object_id)return ref;
 if(hit.object_id)return {object_type:'artifact',object_id:String(hit.object_id),...(hit.revision_id?{revision_id:String(hit.revision_id)}:{})};
 return null;
}

/**
 * Render one kernel `evidence.read` answer.
 *
 * Never fabricates: every branch either shows bytes the kernel returned, or
 * states exactly why no bytes are available and what the next step is. The
 * "no result" branch is the honest one for a host that has not injected a
 * reader or a projection without artifact mapping — it used to render demo
 * content here, which made an unreadable project look readable.
 */
export function evidenceReadBody({name,t,cap,result=null,error=null,loading=false}){
 const meta=[['所属任务',t?.title??'—'],['任务版本',t?.revision??'—'],['证据文件',name]];
 const head=section('来源与完整性',`<span class="muted">${loading?'读取中':result?'内核读取':'未接入'}</span>`);
 const state=result?.availability?.state;
 const facts=result?detailRows([
  ...meta,
  ['摘要',shortDigest(result.sha256)],
  ['大小',result.size_bytes!=null?`${result.size_bytes} 字节`:'—'],
  ['类型',result.media_type??'—'],
  ['提交序号',result.created_seq??'—'],
 ]):detailRows(meta);
 if(loading)return `<div class="evidence-preview">${head}${facts}<p class="muted">正在按需读取正文（超过内联上限会转为下载指引，不会截断）…</p></div>`;
 if(error)return `<div class="evidence-preview">${head}${facts}<div class="gate-reason" style="display:block;margin-top:12px"><strong>读取失败</strong> · ${e(error)}。下一步：${e(cap?.remediation??'检查宿主读取通道后重试')}</div></div>`;
 if(!result)return `<div class="evidence-preview">${head}${facts}<div class="gate-reason" style="display:block;margin-top:12px"><strong>当前不可读</strong> · 宿主未提供可用的正文读取通道或该文件的制品引用映射（evidence.read 需要账本 artifact 引用）。下一步：${e(cap?.remediation??'在宿主投影中补 artifact 引用映射，并注入只读读取通道')}</div></div>`;
 if(state==='not_configured'||state==='unavailable'){
  return `<div class="evidence-preview">${head}${facts}<div class="gate-reason" style="display:block;margin-top:12px"><strong>当前不可读</strong> · ${e(result.availability.reason??'存储不可用')}。下一步：${e(result.availability.remediation??cap?.remediation??'接入或修复存储后重试')}</div></div>`;
 }
 if(result.too_large || state === 'too_large'){
  const size = result.too_large?.size_bytes ?? result.size_bytes;
  const limit = result.too_large?.max_inline_bytes ?? result.max_inline_bytes ?? 720 * 1024;
  const limitLabel = Number.isSafeInteger(limit) && limit % 1024 === 0 ? `${limit / 1024} KiB` : `${limit} 字节`;
  return `<div class="evidence-preview">${head}${facts}<div class="gate-reason" data-evidence-too-large style="display:block;margin-top:12px"><strong>文件超过预览上限（${e(limitLabel)}）</strong>${size != null ? `<p>文件大小为 ${e(size)} 字节。</p>` : ''}
    <p>可把此文件加入归档包，通过归档导出获取完整文件。</p></div></div>`;
 }
 const media=result.media_type??'application/octet-stream';
 const inline=result.content?.inline;
 if(state!=='ready'||result.content?.encoding!=='base64'||typeof inline!=='string'||
    inline.length>983040||inline.length%4!==0||!/^[a-zA-Z0-9+/]*={0,2}$/.test(inline)){
  return `<div class="evidence-preview">${head}${facts}<p class="muted">制品正文未返回可核对的内联字节。</p></div>`;
 }
 let bodyHtml='';
 if(media.startsWith('image/'))bodyHtml=`<img alt="${e(name)} 预览" style="max-width:100%;border:1px solid var(--line,#d8dee9);border-radius:8px;margin:10px 0" src="data:${e(media)};base64,${inline}">`;
 else{
  const text=textFromBase64(inline);
  bodyHtml=text!=null
   ?`<pre class="code-detail" style="max-height:280px;overflow:auto">${e(text)}</pre>`
   :`<p class="muted">二进制正文（${e(media)}），请下载后查看。</p>`;
 }
 const dl=`<a class="btn" download="${e(name)}" href="data:${e(media)};base64,${inline}">下载原文</a>`;
 return `<div class="evidence-preview">${head}${facts}${bodyHtml}<div class="modal-actions">${dl}</div><p class="scope-caption">正文来自内核 evidence.read（内联上限 ${e(result.max_inline_bytes)} 字节）；只读，不写入。</p></div>`;
}
