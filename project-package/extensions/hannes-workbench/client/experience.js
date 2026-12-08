// F3 experience drawer: Skill/Error semantic records plus knowledge hits for a
// task. Read-only; no scoring, ranking or inferred relevance is produced here.
const e = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const short = value => e(String(value ?? '').slice(0, 8));

export function exactTaskRef(task, projectId) {
  const ref = task?.task_ref;
  const keys = ['project_id','object_type','object_id','revision_id','digest'];
  if (!ref || typeof ref !== 'object' || !keys.every(key => typeof ref[key] === 'string' && ref[key])) return null;
  if (ref.project_id !== projectId || ref.object_type !== 'task' || ref.object_id !== task.id || ref.revision_id !== task.revision) return null;
  if (!/^[a-f0-9]{64}$/.test(ref.digest)) return null;
  return { project_id:ref.project_id, object_type:ref.object_type, object_id:ref.object_id, revision_id:ref.revision_id, digest:ref.digest };
}

export function experienceRequests(task, projectId) {
  const ref = exactTaskRef(task, projectId);
  const taskRef = ref ? Object.fromEntries(Object.entries(ref).filter(([key]) => key !== 'digest')) : null;
  return [
    { query:'skills.relevant', payload:{ record_types:['skill','error'], limit:20, ...(taskRef ? { task_ref:taskRef } : {}) } },
    { query:'knowledge.search', payload:{ query:String(task?.title ?? task?.id ?? '').slice(0, 200) || 'task', allow_shared:false, limit:5 } },
  ];
}

export function renderExperience(task, entry, { preview = false } = {}) {
  const action = `ws:experience:${e(task?.id ?? '')}`;
  const title = '<div class="experience-head"><h2>相关经验</h2><span class="muted">Skill / Error · 知识</span>';
  if (preview) return `<section class="experience-drawer" data-experience="preview">${title}</div><p class="muted">预览不读取经验；连接项目后按任务显示 Skill / Error 与知识命中。</p></section>`;
  const head = `${title}<button type="button" class="text-button" data-action="${action}">${entry?.status === 'ready' ? '重新读取' : '读取'}</button></div>`;
  if (!entry) return `<section class="experience-drawer" data-experience="idle">${head}<p class="muted">尚未读取；读取后显示匹配理由、精确版本与 digest。</p></section>`;
  if (entry.status === 'loading') return `<section class="experience-drawer" data-experience="loading">${head}<p class="muted">正在读取经验记录…</p></section>`;
  if (entry.status === 'unavailable') return `<section class="experience-drawer" data-experience="unavailable">${head}<p class="muted">${e(entry.reason ?? '宿主未提供只读查询')}</p></section>`;
  const semantic = entry.semantic?.ok ? entry.semantic.data : null;
  const knowledge = entry.knowledge?.ok ? entry.knowledge.data : null;
  const records = semantic?.records ?? [];
  const hits = knowledge?.hits ?? [];
  const semError = entry.semantic && !entry.semantic.ok ? entry.semantic.error : null;
  const knowError = entry.knowledge && !entry.knowledge.ok ? entry.knowledge.error : null;
  const scope = entry.taskRef ? '按任务精确匹配' : '任务引用未提供：显示项目级记录';
  const semanticRows = records.map(record => `<li class="experience-record" data-record="${e(record.ref?.object_id ?? '')}"><span class="experience-type">${e(record.record_type)}</span><span class="experience-main"><strong>${e(record.title || '未命名记录')}</strong><small>${e(record.reason_text ?? record.match_reason ?? '理由未知')}</small></span><span class="experience-meta">${e(record.status ?? 'unknown')}<small class="mono">${short(record.digest)} · ${e(record.ref?.revision_id ?? 'revision unknown')}</small></span></li>`).join('');
  const knowledgeRows = hits.map(hit => `<li class="experience-record" data-knowledge="${e(hit.object_ref?.object_id ?? '')}"><span class="experience-type">知识</span><span class="experience-main"><strong>${e(hit.title || '未命名')}</strong><small>${e(hit.claim || 'claim 未提供')}</small><small class="muted">命中 ${e((hit.matched_fields ?? []).join(' / ') || 'unknown')}</small></span><span class="experience-meta">${e(hit.validity ?? 'unknown')} / ${e(hit.status ?? 'unknown')}<small class="mono">${short(hit.digest)} · #${e(hit.commit_seq ?? '?')}</small></span></li>`).join('');
  const body = [
    `<div class="experience-source"><strong>Skill / Error</strong><span>${records.length} 条 · ${e(scope)}</span>${semantic?.coverage?.scan_capped ? '<span class="record-gap">扫描已截断</span>' : ''}</div>`,
    semError ? `<p class="branch-warning" role="status">${e(semError)}</p>` : records.length ? `<ul class="experience-list">${semanticRows}</ul>` : '<p class="muted">没有匹配的 Skill / Error；absence 是 unknown，不代表不适用。</p>',
    `<div class="experience-source"><strong>知识</strong><span>${hits.length} 条 · 按任务标题检索</span></div>`,
    knowError ? `<p class="branch-warning" role="status">${e(knowError)}</p>` : hits.length ? `<ul class="experience-list">${knowledgeRows}</ul>` : '<p class="muted">没有匹配的知识条目；搜索不到不代表不存在。</p>',
  ].join('');
  return `<section class="experience-drawer" data-experience="ready">${head}${body}<p class="muted experience-note">只显示项目账本中已有的记录；不评分、不推断推荐。写入仍走 canonical owner。</p></section>`;
}
