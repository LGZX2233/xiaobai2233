import { taskFor, restoreDiff } from './workspace-data.js';
import { candidateSelection, artifactRefFor, evidencePreviewBody, evidenceReadBody, reviewPanelBody } from './workspace-evidence.js';
import { copyBranchForm, freezeBranchForm } from './workspace-task-form.js';
export function workspaceAction(value,c,h){
 const {state,ui,data,push,render,dialog,closeDialog,toast,capability,gateBlock,inspect,options}=c,{e,b,detailRows,section}=h,[key,...parts]=value.split(':'),val=parts.join(':'),d=data();
 if(key==='navigate'){ui.route=null;ui.libraryFilter='all';ui.librarySearch='';options.navigate?.(val);return;}
 if(key==='back'){const returnView=ui.route?.returnView;ui.route=ui.history.pop()??null;if(returnView&&!ui.route)return options.navigate?.(returnView,{record:false});render();return;}
 if(key==='modal-close'){closeDialog();return;}
 if(key==='list'){ui.route=null;ui.filter='all';options.navigate?.('conversations');return;}
 if(key==='goal'){ui.route=null;options.navigate?.('requirements');return;}
 if(key==='filter'){ui.filter=val;render();return;}
 if(key==='req-filter'){ui.requirementFilter=val;render();return;}
 if(key==='conversation'){push({type:'conversation',id:val,conversationId:val,tab:'tasks'});return;}
 if(key==='task'||key==='task-tab'){const t=taskFor(d,parts[0]);if(t)push({type:'task',id:t.id,taskId:t.id,conversationId:t.conversationId,tab:parts[1]??'overview'});return;}
 if(key==='task-version'){
  const task=taskFor(d,decodeURIComponent(parts[0]));
  if(!task||task.revision!==decodeURIComponent(parts[1])){toast('这条待办的任务版本已变化，请刷新后查看当前待办。');return;}
  push({type:'task',id:task.id,taskId:task.id,revision:task.revision,conversationId:task.conversationId,tab:parts[2],returnView:state.view});
  return;
 }
 if(key==='attempt'){const t=taskFor(d,parts[0]);if(t)push({type:'attempt',id:parts[1],taskId:t.id,conversationId:t.conversationId,tab:'overview'});return;}
 if(key==='inspect'){inspect?.({type:parts[0]??'record',id:parts.slice(1).join(':'),taskId:ui.scopeTask??null});return;}
 if(key==='copy-ref'){
  const task=taskFor(d,val);
  if(!state.projectId||!task?.revision){toast('当前任务的项目或版本未知，无法复制引用。');return;}
  const ref=`[kernel-ref: project=${state.projectId} task=${task.id}@${task.revision} plan=${task.selectedPlan??'unknown'} as_of=#${d.asOf??'unknown'}]`;
  const fallback=()=>{
   inspect?.({type:'agent-bridge',id:task.id,taskId:task.id,ref});
   dialog('手动复制引用',`<label>任务引用<textarea readonly aria-label="任务引用">${e(ref)}</textarea></label>`);
   toast('剪贴板不可用，请手动复制：'+ref);
  };
  const clipboard=globalThis.navigator?.clipboard;
  const copy=options.copyText??clipboard?.writeText?.bind(clipboard);
  if(!copy){fallback();return;}
  const {generation,projectKey}=state;
  const current=()=>!state.disposed&&state.generation===generation&&state.projectKey===projectKey;
  return (async()=>{
   try{await copy(ref);}
   catch{if(current())fallback();return;}
   if(!current())return;
   inspect?.({type:'agent-bridge',id:task.id,taskId:task.id,ref});
   toast('已复制精确引用：'+ref);
  })();
 }
 if(key==='agent-prompt'){const t=taskFor(d,val);const ref=`[kernel-ref: project=${state.projectId??'unknown'} task=${t?.id??val}@${t?.revision??'unknown'} plan=${ui.planDrafts[t?.id]??t?.selectedPlan??'unknown'} as_of=#${d?.asOf??'unknown'}]`;const prompt=`请按当前锁定基线执行任务 ${ref}，核对必需需求 ${(t?.requirementIds??[]).join(', ')||'unknown'}，并在完成后记录候选回执与证据摘要（不自动重试 unknown 外部操作）。`;inspect?.({type:'agent-bridge',id:t?.id??val,taskId:t?.id??ui.scopeTask??null,ref,prompt});toast('已生成 Codex / Hannes 协同指令并同步至右侧伴随检视器');return;}
 if(key==='tab'){
  ui.route.tab=val;render();
  if(ui.route.type==='task'&&['design','execution','closeout'].includes(val))state.shell?.querySelector(`[data-task-stage="${val}"]`)?.focus?.();
  return;
 }
 if(key==='module'){if(inspect){inspect({type:'module',id:val,taskId:ui.scopeTask??null});return;}ui.route=null;options.enterModule?.(val);return;}
 if(key==='branch-select'){const t=taskFor(d,parts[0]),form=ui.branchForms?.[parts[0]]?.find(item=>item.id===parts[1]);if(!t||!form)return;ui.activeBranch[t.id]=form.id;render();return;}
 if(key==='branch-add'){const t=taskFor(d,parts[0]),forms=ui.branchForms?.[parts[0]]??[],current=forms.find(item=>item.id===ui.activeBranch?.[parts[0]])??forms[0];if(!t||!current)return;const id=`branch-${forms.length+1}`,next=copyBranchForm(current,id);ui.branchForms[t.id]=[...forms,next];ui.activeBranch[t.id]=id;render();toast('已添加本地并行分支草稿 · 未创建 Kernel branch');return;}
 if(key==='branch-freeze'){const t=taskFor(d,parts[0]),form=ui.branchForms?.[parts[0]]?.find(item=>item.id===parts[1]);if(!t||!form)return;const plan=d?.plans.find(item=>item.id===form.planId),stale=form.taskRevision!==t.revision||!plan||plan.revision!==form.planRevision||form.requirements.some(ref=>d.requirements.find(q=>q.id===ref.id)?.revision!==ref.revision);if(stale){toast('来源版本已变化；请建立新的本地表单草稿。');return;}if(form.requirements.some(ref=>ref.required&&!form.requirementIds.includes(ref.id))){toast('必需验收映射缺失；请恢复所有必需需求后再固定。');return;}ui.branchForms[t.id]=ui.branchForms[t.id].map(item=>item.id===form.id?freezeBranchForm(form):item);ui.formNotices=ui.formNotices??{};ui.formNotices[t.id]='本地表单版本已固定；未创建 Kernel branch 或分发回执。';render();toast('已固定本地预览版本 · 未冻结 Kernel dispatch baseline');return;}
 // F1/F2 channels (next-action.js): a trusted entry only shows review
 // material and never submits; observe reads the original key; kernel_command
 // names the command and its precondition while the workbench extension is
 // not deployed (M4c). No control on this surface offers retry or resend.
 if(key==='trusted'){const command=parts[0],t=taskFor(d,parts[1]),cap=capability('delivery.human_review');
  dialog('可信入口 · 人工决定',`<div class="modal-kicker">人工决定不在侧栏提交</div><h3>${e(t?.title??'任务 unknown')}</h3>${detailRows([['任务版本',t?`${t.id}@${t.revision}`:'unknown'],['命令',command||'unknown'],['材料','交付快照 / 候选 / 验收 / 目标'],['当前身份','浏览器不是可信人类入口'],['提交方式',cap.state==='unavailable'?'等待部署提供可信入口':'在部署提供的可信入口内提交；聊天中的同意不构成人审']])}<div class="modal-actions">${b('查看能力与环境','navigate:capabilities','btn')}${b('关闭','modal-close','btn')}</div><p class="scope-caption">工作台只展示材料与跳转，不产生批准、验收或对账记录。</p>`);return;}
 if(key==='observe'){const t=taskFor(d,val);const unknown=(t?.attempts??[]).filter(a=>a.status==='unknown').map(a=>a.id);closeDialog();if(unknown.length){push({type:'attempt',id:unknown[0],taskId:t.id,conversationId:t.conversationId,tab:'overview'});}toast('只读取原操作回执；不重发、不产生新尝试。');return;}
 if(key==='observe-original'){const t=taskFor(d,parts[0]),attempt=t?.attempts.find(item=>item.id===parts[1]);closeDialog();if(t&&attempt)push({type:'attempt',id:attempt.id,taskId:t.id,conversationId:t.conversationId,tab:'overview'});toast('已打开原尝试：读取原幂等键回执，不重新发送。');return;}
 if(key==='reconcile'){
  const task=taskFor(d,parts[0]);
  closeDialog();
  if(!task)return;
  if(typeof c.workflow?.action!=='function'){toast('对账未提交：受信执行通道未接入。');return;}
  const {generation,projectKey}=state;
  const current=()=>!state.disposed&&state.generation===generation&&state.projectKey===projectKey;
  return (async()=>{
   try{
    const result=await c.workflow.action('reconcile',task,d);
    if(current()&&result?.submitted===false)toast('对账未提交：'+result.reason);
    return result;
   }catch{
    if(current())toast('无法确定对账请求是否送达，请查看原操作回执。');
   }
  })();
 }
 if(key==='kernel'){const command=parts[0]||'unknown',t=taskFor(d,parts[1]);dialog('内核命令 · 尚未暴露到工作台',detailRows([['命令',command],['任务',t?`${t.id}@${t.revision}`:'unknown'],['状态','unavailable'],['原因','workflow 服务只暴露 freeze / create / send / reconcile'],['下一步','需要受信部署扩展 workflow 服务（M4c），或在可信内核入口执行']])+`<div class="modal-actions">${b('查看能力与环境','navigate:capabilities','btn')}${b('关闭','modal-close','btn')}</div><p class="scope-caption">不显示可点写按钮；命令名与前置条件保留可见。</p>`);return;}
 if(key==='blocked'){dialog('动作不可用',`<p>该动作依赖的 reader、workflow 或执行器尚未接入。</p><p class="muted">工作台不显示可点写按钮，也不以成功提示代替真实回执。</p><div class="modal-actions">${b('查看能力与环境','navigate:capabilities','btn')}${b('关闭','modal-close','btn')}</div>`);return;}
 if(key==='evidence-reread'||key==='workspace-reread'){
  const source=key==='evidence-reread'?'证据索引':'项目记录';
  if(typeof c.refreshWorkspace!=='function'){toast('此处无法重新读取'+source+'。');return;}
  return c.refreshWorkspace(source);
 }
 if(key==='unknown-return'){const t=taskFor(d,parts[0]),attempt=t?.attempts.find(item=>item.id===parts[1]);if(!t||attempt?.status!=='unknown')return;push({type:'attempt',id:attempt.id,taskId:t.id,conversationId:t.conversationId,tab:'overview'});return;}
 if(key==='requirement'){const q=d?.requirements.find(x=>x.id===val);if(q&&inspect){inspect({type:'requirement',id:q.id,taskId:ui.scopeTask??null});return;}if(q)dialog(q.title,`<span class="eyebrow">${e(q.id)} / ${e(q.revision)}</span><p class="requirement-body">${e(q.text)}</p>${detailRows([['必需',q.required?'是':'可选'],['状态',q.status],['验收方式',q.check],['证据',q.evidence??'尚无']])}${section('关联任务')}${(d.tasks??[]).filter(t=>t.requirementIds.includes(q.id)).map(t=>b(e(t.title)+' →','task:'+t.id,'related-object')).join('')}`);return;}
 if(key==='requirement-map'){dialog('需求关联',`<div class="requirement-map">${(d?.requirements??[]).map(q=>`<div><strong>${e(q.id)}<small>${e(q.title)}</small></strong><span>→</span><span>${(d.tasks??[]).filter(t=>t.requirementIds.includes(q.id)).map(t=>b(e(t.title),'task:'+t.id)).join('')}</span></div>`).join('')}</div>`);return;}
 if(key==='plan-focus'){ui.planFocus=val;render();return;}
 if(key==='plan-select'||key==='plan-edit'){const t=taskFor(d,parts[0]),p=d?.plans.find(p=>p.id===parts[1]);if(!t||!p||!t.planIds.includes(p.id))return;
  // P1-6: a recorded selection opens a READ-ONLY basis summary (plan /
  // version / reason / time / operator). Editing requires a second confirm
  // (plan-reselect → plan-edit); plan-edit always opens the editor.
  if(key==='plan-select'&&((t.selectedPlan===p.id&&!ui.planDrafts[t.id])||ui.planDecisions?.[t.id]?.planId===p.id)){const dec=ui.planDecisions?.[t.id];
   dialog('选择依据（只读）',`<div class="modal-kicker">${e(t.title)} · ${e(t.revision)}</div><h3>${e(p.title)}</h3>${detailRows([['方案',p.title],['方案版本',p.revision],['选择理由',dec?.reason||'继承投影记录，理由未随选择留存'],['记录时间',dec?.at||'投影未提供'],['操作者',dec?.by||'投影未提供'],['范围','只读摘要 · 修改需二次确认']])}<div class="modal-actions">${b('关闭','modal-close','btn')}${b('修改选择…','plan-reselect:'+t.id+':'+p.id,'btn')}</div><p class="scope-caption">选择已记录；修改会重开编辑并需要再次确认。</p>`);return;}
  dialog('选择执行方案',`<div class="modal-kicker">${e(t.title)} · ${e(t.revision)}</div><h3>${e(p.title)}</h3>${detailRows([['方案版本',p.revision],['执行范围',p.scope],['外部依赖',p.external?'需要外部服务':'无外部服务'],['检查方式',p.checks],['预算',p.budget]])}<div class="impact-list"><strong>确认后</strong><span>固定方案与需求版本</span><span>派发前重新核验规则与环境</span><span>原有尝试及证据保留</span></div><label class="confirmation-field">选择理由<textarea data-plan-reason aria-label="选择理由" placeholder="记录采用此路径的依据">${e(ui.planReasons[t.id]??'')}</textarea></label><div class="modal-actions">${b('返回比较','modal-close','btn')}${state.preview?b('确认预览选择 · 不写入','plan-confirm:'+t.id+':'+p.id,'btn primary'):gateBlock('dispatch.plan_select','提交方案选择')}</div><p class="scope-caption">${state.preview?'预览 · 不写入：仅保存本次界面的演练选择，不修改内核。':'当前可以读取和比较方案。'}</p>`);return;}
 if(key==='plan-reselect'){const t=taskFor(d,parts[0]),p=d?.plans.find(p=>p.id===parts[1]);if(!t||!p)return;dialog('修改方案选择',`<p>当前已记录选择 <strong>${e(t.selectedPlan??'—')}</strong>。修改会重开编辑表单，已记录的理由保留到草稿。</p><div class="modal-actions">${b('取消','modal-close','btn')}${b('继续修改','plan-edit:'+t.id+':'+p.id,'btn primary')}</div>`);return;}
 if(key==='plan-confirm'){if(!state.preview)return;const reason=state.dialogElement?.querySelector('[data-plan-reason]')?.value??'';ui.planReasons[parts[0]]=reason;ui.planDrafts[parts[0]]=parts[1];ui.planDecisions=ui.planDecisions??{};ui.planDecisions[parts[0]]={planId:parts[1],reason,at:new Date().toISOString().replace('T',' ').slice(0,16)+' UTC',by:'界面操作者（预览）'};closeDialog();render();toast('已保存本次预览选择 · 未修改项目');return;}
 if(key==='evidence'||key==='evidence-modal'){const t=taskFor(d,parts[0]),path=parts.slice(1).join(':'),cap=capability('evidence.bytes');if(key==='evidence'&&inspect){inspect({type:'evidence',id:path,taskId:t?.id??ui.scopeTask??null});return;}
  // Preview keeps the labelled rehearsal bodies. A connected project must read
  // the real bytes: when the host injects a reader and the projection carries
  // the artifact mapping, the kernel answer is rendered as-is; otherwise the
  // panel states what is missing. It never substitutes demo content.
  if(state.preview){dialog(path,evidencePreviewBody({name:path,t,cap,preview:true}));return;}
  const ref=artifactRefFor(t,path),read=options?.readEvidence;
  if(!ref||typeof read!=='function'){dialog(path,evidenceReadBody({name:path,t,cap}));return;}
  dialog(path,evidenceReadBody({name:path,t,cap,loading:true}));
  const prompt=state.dialogElement, project=state.projectKey, asOf=state.asOf;
  const stillCurrent=()=>state.dialogElement===prompt&&state.projectKey===project&&state.asOf===asOf&&!state.disposed;
  Promise.resolve()
   .then(()=>stillCurrent()?read({query:'evidence.read',payload:{artifact_ref:ref}}):null)
   .then(res=>{if(stillCurrent()){const payload=res?.data??res?.result??res;dialog(path,evidenceReadBody({name:path,t,cap,result:payload}));}})
   .catch(err=>{if(stillCurrent())dialog(path,evidenceReadBody({name:path,t,cap,error:String(err?.message??err)}));});
  return;}
 if(key==='evidence-external'){toast('外部打开请求已记录（预览演示：'+val+'）。真实项目由宿主以只读方式提供文件路径。');return;}
 if(key==='library-filter'){ui.libraryFilter=val;render();return;}
 if(key==='resource'){push({type:'resource',id:val,tab:'overview'});return;}
 if(key==='library-source'){dialog('资料来源与范围',detailRows([['来源',ui.library?.source??'未接入'],['更新时间',ui.library?.generatedAt??'未知'],['项目范围',ui.library?.projectId??'未接入'],['原文',(ui.library?.items?.length??0)+' 项'],['使用方式','浏览与读取，不自动注入模型']]));return;}
 if(key==='version-object'){ui.versionId=val;ui.selectedRevision=null;render();return;}
 if(key==='revision'){ui.selectedRevision=val;render();return;}
 if(key==='restore'){const o=d?.versions.find(v=>v.id===parts[0]);if(!o)return;const rid=parts[1],diff=restoreDiff(o,rid);ui.restore={oid:o.id,rid,diff};dialog('从历史版本恢复',`<div class="restore-modal-title"><span>↶</span><div><h3>${e(o.title)}</h3><p>${e(rid)} → 新草稿</p></div></div><div class="impact-grid"><div><strong>恢复正文</strong><span>${diff.added.length} 项恢复 · ${diff.removed.length} 项移除</span></div><div><strong>保持当前指针</strong><span>${e(o.current)} 继续有效</span></div><div><strong>保留历史</strong><span>尝试、检查与人审记录不变</span></div><div><strong>重新确认</strong><span>新草稿确认后才能用于派发</span></div></div><div class="diff-lines compact">${diff.removed.map(x=>`<div class="removed"><span>−</span>${e(x)}</div>`).join('')}${diff.added.map(x=>`<div class="added"><span>+</span>${e(x)}</div>`).join('')||'<p>正文无新增差异</p>'}</div><label class="confirm-check"><input type="checkbox" data-restore-ack>我已核对范围，从所选版本建立新草稿</label><div class="modal-actions">${b('取消','modal-close','btn')}${b(state.preview?'创建恢复预览草稿 · 不写入':'创建恢复草稿','restore-confirm','btn primary','disabled data-restore-submit')}</div><p class="scope-caption">${state.preview?'预览 · 不写入：这是内存中的交互演练，不会恢复数据库或写入项目记录。':'恢复写入未接入可信宿主；当前仅预览影响范围。'}</p>`);return;}
 if(key==='restore-confirm'){if(!state.preview||!state.dialogElement?.querySelector('[data-restore-ack]')?.checked)return;const r=ui.restore,o=d.versions.find(v=>v.id===r.oid),id='preview-draft-'+(ui.restoreDrafts.length+1);ui.restoreDrafts.push({objectTitle:o.title,source:r.rid,draftId:id});closeDialog();render();toast('已建立恢复预览草稿 '+id+' · 当前版本未变');return;}
 if(key==='candidate'){const t=taskFor(d,parts[0]),a=t?.attempts.find(x=>x.id===parts[1]);if(!a)return;if(a.check!=='passed'){push({type:'attempt',id:a.id,taskId:t.id,conversationId:t.conversationId,tab:'checks'});return;}dialog('选择交付候选',detailRows([['任务',t.title],['候选',a.id],['独立验收','通过'],['费用','未知'],['后续','固定快照后交由独立人工审阅']])+`<div class='modal-actions'>${b('取消','modal-close','btn')}${state.preview?b('保存预览选择 · 不写入','candidate-confirm:'+t.id+':'+a.id,'btn primary'):gateBlock('delivery.candidate_select','提交选择')}</div><p class='scope-caption'>${state.preview?'预览 · 不写入：仅交互演练，不创建选择或批准记录。':''}</p>`);return;}
 if(key==='candidate-confirm'){if(!state.preview)return;ui.candidates[parts[0]]=parts[1];closeDialog();render();toast('已保存候选预览选择 · 未产生批准');return;}
 if(key==='review'){const t=taskFor(d,val);if(!t)return;const chosen=candidateSelection(ui,t),reviewCap=capability('delivery.human_review');
  // P0-1 complete branch: approve/reject + reason + reviewer + time +
  // risks + who waits (E2 context). Unavailable keeps the phase0 gate.
  dialog('交付依据与人工审阅',reviewPanelBody({t,d,chosen,reviewCap,decision:ui.reviewDecisions?.[t.id]}));return;}
 if(key==='review-submit'){const t=taskFor(d,parts[0]);if(!t||!state.preview)return;const el=state.dialogElement;
  const decision=el?.querySelector('input[name="review-decision"]:checked')?.value??'approved';
  const reviewer=el?.querySelector('[data-review-reviewer]')?.value?.trim()??'';
  const reason=el?.querySelector('[data-review-reason]')?.value?.trim()??'';
  if(!reviewer){toast('请先填写审阅人；决定必须可归因才能进入记录。');return;}
  ui.reviewDecisions=ui.reviewDecisions??{};
  ui.reviewDecisions[t.id]={decision,reviewer,reason,at:new Date().toISOString().replace('T',' ').slice(0,16)+' UTC'};
  closeDialog();render();
  const t2=taskFor(data(),parts[0]);
  if(t2)dialog('交付依据与人工审阅',reviewPanelBody({t:t2,d:data(),chosen:candidateSelection(ui,t2),reviewCap:capability('delivery.human_review'),decision:ui.reviewDecisions[t2.id]}));
  toast(`已记录预览决定（${decision==='approved'?'批准':'驳回'} · ${reviewer}）· 未写入内核`);return;}
 if(key==='trace-select'){ui.traceSelection=val;render();return;}
 if(key==='backup'){const backup=d?.backups.find(x=>x.id===val);if(!backup)return;dialog('核验备份与隔离恢复',`<div class="restore-modal-title"><span>↶</span><div><h3>${e(backup.title)}</h3><p>#${e(backup.seq)} · ${e(backup.id)}</p></div></div>${detailRows([['项目',state.projectId],['摘要',backup.digest+'…'],['目标','新建隔离副本'],['活动库','保持原状'],['身份与完整性','执行前重新核验']])}<div class="restore-path">${['核验字节','隔离恢复','检查完整性','独立审阅'].map((x,i)=>`<span><i>${i+1}</i>${x}</span>`).join('')}</div><div class="modal-actions">${b('关闭','modal-close','btn')}</div>${gateBlock('recovery.isolation_copy','建立隔离副本')}`);}
}
