import { ROLES } from './data.js';

const e = value => String(value ?? '—').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const labels = {
  current: '当前', pending: '待审阅', approved: '已批准', rejected: '已拒绝',
  superseded: '已替代', expired: '已到期', revoked: '已撤销',
  running: '执行中', completed: '已完成', failed: '失败', unknown: '未知',
  passed: '通过', not_run: '未检查', unavailable: '未接入', stale: '已过期',
  conflict: '冲突', planning: '待选择', human: '待人工审阅', available: '可用',
  readFailed: '读取失败', idle: '尚未读取', example: '合成预览',
  draft: '草稿', designing: '设计中', dispatch_ready: '已确认 · 待准备分支', executing: '执行中',
  review_needed: '候选影响',
};

const chip = (value, fallback = 'unknown') => {
  const state = value || fallback;
  return `<span class="cognitive-state state-${e(state)}">${e(labels[state] ?? state)}</span>`;
};
const detailRows = rows => `<dl class="cognitive-facts">${rows.map(([name, value]) => `<div><dt>${e(name)}</dt><dd>${e(value ?? '未知')}</dd></div>`).join('')}</dl>`;
const section = (title, body) => `<section class="cognitive-section"><h2>${e(title)}</h2>${body}</section>`;
const revision = value => value ? String(value) : '未知';

function sourceStatus(snapshot, requestedAsOf) {
  const read = snapshot?.workspaceRead ?? {};
  const data = snapshot?.data;
  const outOfWatermark = Boolean(requestedAsOf && data?.asOf !== requestedAsOf);
  return {
    read,
    data,
    stale: Boolean(read.stale || outOfWatermark),
    watermark: outOfWatermark ? `${data?.asOf ?? '未知'}（请求 #${requestedAsOf}，未对齐）` : data?.asOf ?? '未知',
    sourceLabel: snapshot?.preview ? '交互预览 / 合成示例' : '可信宿主 workspace reader',
    version: snapshot?.preview ? 'preview fixture' : data?.sourceVersion ?? data?.projectionVersion ?? '未提供',
  };
}

function freshnessCard(source) {
  const state = source.read.status === 'example' ? 'example'
    : source.read.status === 'available'
    ? source.stale ? 'stale' : 'current'
    : source.read.status === 'unavailable' ? 'unavailable' : 'unknown';
  return `<div class="cognitive-source" data-source-state="${e(state)}"><div><span class="eyebrow">事实来源</span><strong>${e(source.sourceLabel)}</strong></div>${detailRows([
    ['读取状态', source.read.status === 'failed' ? labels.readFailed : labels[source.read.status] ?? source.read.status ?? '尚未读取'],
    ['投影版本', source.version],
    ['账本水位', source.watermark],
    ['最近成功读取', source.read.lastSuccessAt ?? (source.read.status === 'example' ? source.read.observedAt : '未知')],
  ])}${source.stale ? `<p class="cognitive-warning">保留的数据不对应最新请求水位；当前显示已标记为 stale。</p>` : ''}${source.read.reason ? `<p class="cognitive-warning">${e(source.read.reason)}</p>` : ''}</div>`;
}

function taskOptions(data, selected) {
  const tasks = data?.tasks ?? [];
  if (!tasks.length) return '<option value="">没有可用任务</option>';
  return tasks.map(task => `<option value="${e(task.id)}" ${task.id === selected ? 'selected' : ''}>${e(task.title)} · ${e(task.id)} @ ${e(task.revision)}</option>`).join('');
}

function selectTask(data, selected) {
  const missing = !selected && data?.tasks?.length ? '<option value="" disabled selected>请选择任务</option>' : '';
  return `<label class="cognitive-select">查看任务<select data-cognitive="task">${missing}${taskOptions(data, selected)}</select></label>`;
}

function reviewStatus(task) {
  const state = task?.reviewState ?? task?.humanReview?.state ?? task?.approval?.state;
  if (!state) return { state: 'unknown', text: '没有提供独立人审记录' };
  return { state, text: task?.approval?.snapshotId ? `${labels[state] ?? state} · 快照 ${task.approval.snapshotId}` : labels[state] ?? state };
}

function conflictStatus(data, task, catalog) {
  const facts = task?.conflicts ?? data?.conflicts;
  if (Array.isArray(facts)) return facts.length
    ? { state: 'conflict', text: `${facts.length} 个明确冲突`, details: facts }
    : { state: 'current', text: '来源提供的冲突清单为空', details: [] };
  const candidate = task?.attempts?.find(item => item.id === task?.selectedCandidate);
  if (task?.module && catalog?.nodes && !catalog.nodes.some(node => node.node_id === task.module)) {
    const freshness = catalog.projection_freshness?.state ?? 'unknown';
    if (freshness === 'current') return { state: 'conflict', text: `任务模块 ${task.module} 不在当前目录中`, details: [] };
    return { state: 'unknown', text: `目录快照未提供任务模块 ${task.module}，且 freshness 为 ${freshness}`, details: [] };
  }
  const reconciliation = task?.reconciliation ?? data?.reconciliation;
  if (reconciliation?.status === 'conflict') return { state: 'conflict', text: reconciliation.summary ?? '来源报告存在冲突', details: reconciliation.conflicts ?? [] };
  if (reconciliation?.status === 'clear') return { state: 'current', text: '来源报告未发现冲突', details: [] };
  return { state: 'unknown', text: '未提供跨来源对账结果', details: [] };
}

function requirementRows(data, requirementIds) {
  const ids = new Set(requirementIds ?? []);
  const rows = (data?.requirements ?? []).filter(item => ids.has(item.id));
  if (!rows.length) return '<p class="cognitive-empty">需求引用未提供，状态保持 unknown。</p>';
  return `<div class="cognitive-list">${rows.map(item => {
    const checks = item.acceptanceItems?.length
      ? `<ul aria-label="验收项">${item.acceptanceItems.map(check => `<li><code>${e(check.item_id)}</code> ${e(check.criterion)} · ${check.required === true ? '必需' : check.required === false ? '可选' : '必需性未知'}</li>`).join('')}</ul>`
      : `<small>${e(item.check ?? '检查来源未提供')}</small>`;
    const truncated = item.acceptanceItemsTruncated ? '<small>部分验收项超出本次读取范围。</small>' : '';
    return `<article class="cognitive-row"><div><strong>${e(item.title)}</strong><small>${e(item.id)} · 来源：${e(item.sourceRef ?? item.source_ref ?? `workspace reader / ${item.id}`)}</small>${checks}${truncated}</div><span>${chip(item.status)}</span><code>${e(revision(item.revision))}</code></article>`;
  }).join('')}</div>`;
}

function projectImpactRows(data) {
  const page = data.projectImpact;
  if (!Array.isArray(page?.impacts)) return '<p class="cognitive-empty">项目影响读取状态未知。</p>';
  if (page.as_of_seq !== data.asOf) return '<p class="cognitive-warning">项目影响与当前依据的水位未对齐，等待刷新。</p>';
  if (!page.impacts.length && !page.has_more) return '<p class="cognitive-empty">已读取范围内没有项目影响候选。</p>';
  const impacts = page.impacts.map(item => {
    const modules = item.affected_modules.map(ref => `${ref.object_id}@${ref.revision_id}`).join('、');
    const ref = item.ref;
    return `<article class="cognitive-row"><div><strong>${e(item.summary)}</strong><small>关联模块 ${e(modules || '未知')}${item.affected_more && modules ? ' · 其他影响待核对' : ''}</small><small>${e(item.next_step)}</small><small>来源 ${e(ref.object_type)}/${e(ref.object_id)}@${e(ref.revision_id)}</small></div><span>${chip(item.impact_status)}</span></article>`;
  });
  return `<div class="cognitive-list">${impacts.join('')}</div>${page.has_more ? '<p class="cognitive-warning">当前为部分结果，后续变更可从交互收件箱继续读取。</p>' : ''}`;
}

function architectureImpact(catalog, task) {
  const nodes = catalog?.nodes ?? [];
  const module = nodes.find(node => node.node_id === task?.module);
  const catalogStamp = catalog ? `project-package/docs/modules/registry.json → bundled snapshot · 目录 ${catalog.document_version ?? '版本未知'} · ${catalog.updated_at ?? '更新日期未知'} · 元数据 source_revision ${catalog.source_revision ?? '未提供'}` : '模块目录未接入';
  const freshness = catalog?.projection_freshness?.state ?? 'unknown';
  const freshnessNote = catalog ? `<p class="cognitive-warning">内置目录为发布包快照；其运行时 freshness 为 ${e(freshness)}。source_revision 是注册表记录值，不能代表当前脏工作树的完整摘要。模块关系仍须人工对照来源。</p>` : '';
  if (!task?.module) return `${detailRows([['模块引用', '未知'], ['目录来源', catalogStamp], ['影响范围', '未提供，不能推断']])}${freshnessNote}`;
  if (!module) {
    const current = freshness === 'current';
    return `<div class="cognitive-warning">任务声明模块 ${e(task.module)}，${current ? '当前目录中不存在该 ID。' : `目录快照中没有此 ID，但 freshness 为 ${e(freshness)}，无法判定是否冲突。`}</div>${detailRows([['目录来源', catalogStamp], ['目录新鲜度', labels[freshness] ?? freshness], ['影响范围', 'unknown']])}${freshnessNote}`;
  }
  const names = ids => ids.map(id => {
    const node = nodes.find(entry => entry.node_id === id);
    return `${id}${node ? ` · ${ROLES[id]?.[0] ?? node.title ?? '名称未提供'}` : ' · 目录未提供详情'}`;
  });
  return `${detailRows([['任务模块', `${module.node_id} · ${ROLES[module.node_id]?.[0] ?? module.title ?? '名称未提供'}`], ['模块职责', module.document ?? '目录未提供节点文档路径'], ['架构来源', catalogStamp], ['目录新鲜度', labels[freshness] ?? freshness], ['影响类型', '目录关系投影；不是运行时调用图']])}${freshnessNote}<div class="cognitive-columns"><div><h3>直接依赖</h3>${names(module.depends_on ?? []).map(value => `<p class="cognitive-reference">${e(value)}</p>`).join('') || '<p class="cognitive-empty">目录记录为无直接依赖</p>'}</div><div><h3>关联节点</h3>${names(module.related_to ?? []).map(value => `<p class="cognitive-reference">${e(value)}</p>`).join('') || '<p class="cognitive-empty">目录记录为无关联节点</p>'}</div></div>`;
}

const hostEndLabels = {
  completed: '宿主回合已结束', aborted: '宿主回合已停止', blocked: '宿主回合受阻',
  interrupted: '宿主回合已中断', error: '宿主回合报错', 'max-tokens': '宿主回合达到长度上限',
};

function hostResultFile(file, index, fileIndex, page) {
  const name = e(file.path);
  const available = file.current === 'available';
  const scope = `kw-current-file-${index}-${fileIndex}`;
  const filename = `${scope}-name`;
  const saveHtml = available && page.fileDownload && /\.html?$/i.test(file.path);
  const preview = available && page.filePreview
    ? `<button type="button" class="btn" data-action="host-result-file:${index}:${fileIndex}" aria-label="预览 ${name}" aria-describedby="${scope}">预览</button>` : '';
  const download = saveHtml ? `<button type="button" class="btn primary" data-action="host-result-download:${index}:${fileIndex}" aria-describedby="${scope} ${filename}">下载到此浏览器</button>` : '';
  const actions = download || preview ? `<div class="host-file-actions">${download}${preview}</div>` : '';
  const usage = saveHtml ? '<small>需要保存或导出时，请下载后用本机浏览器打开。更新前先导出记录，再把新版放到原文件位置。</small>' : '';
  const source = file.kind === 'presented' ? '已呈现' : '文件变更';
  const status = available ? '当前文件' : file.current === 'missing' ? '当前文件已缺失' : '当前文件不可读';
  const readback = file.readback ? ` · 回合内${file.readback.full ? '宿主全文回读' : '宿主回读'} #${e(file.readback.seq)}` : '';
  return `<li><div class="host-file-heading"><strong id="${filename}">${name}</strong><small id="${scope}">${status}</small></div>
    ${file.description ? `<p>${e(file.description)}</p>` : ''}${actions}${usage}<small>${source} #${e(file.seq)}${readback}</small></li>`;
}

function hostResultCard(result, index, page, attention, canAttach) {
  const time = new Date(result.endedAt);
  const timeLabel = Number.isFinite(time.getTime()) ? time.toLocaleString('zh-CN') : '';
  const request = result.request.text || '原始请求见宿主会话';
  const source = page.sessionNavigation
    ? `<button type="button" class="text-button" data-action="host-result-session:${index}">打开原会话</button>` : '';
  const hasFiles = result.artifacts.length > 0;
  const files = hasFiles
    ? `<ul class="host-result-files">${result.artifacts.map((file, fileIndex) => hostResultFile(file, index, fileIndex, page)).join('')}</ul>`
    : '<p class="cognitive-empty">本回合未记录可核对的工作区文件成果。</p>';
  const checks = hasFiles
    ? `<div><strong>检查</strong><p>${result.artifacts.some(file => file.readback) ? '文件旁列出原回合的回读记录，当前文件版本待核对' : '未找到可核对的宿主回读'} · 独立验收未关联</p></div>` : '';
  const todo = result.todos === null ? '<p>宿主待办未记录</p>' : result.todos.items.length
    ? `<ul>${result.todos.items.map(item => `<li>${e(item.text)} · ${item.state === 'pending' ? '待处理' : '进行中'}</li>`).join('')}</ul>`
    : '<p>宿主待办已全部标为完成</p>';
  const provenance = `${e(result.sessionId)} · 回合 ${e(result.turn)} · 请求 #${e(result.request.seq)} · 终态 #${e(result.endSeq)}`;
  if (attention) {
    return `<article class="host-result-card host-attention-card" data-result-key="${e(JSON.stringify([result.sessionId,result.endSeq]))}">
      <header><small class="host-attention-state">${e(hostEndLabels[result.hostState] ?? '宿主状态未知')} · ${e(timeLabel)}</small><h3>${e(request)}</h3></header>
      <div class="host-result-details">${todo}</div>
      <div class="host-attention-actions">${source}
        <details data-source-record="${e(result.sessionId)}:${e(result.turn)}"><summary data-error-preview>核对回合来源</summary><div class="error-record-context"><p class="host-result-source">${provenance}</p>${checks}</div></details>
      </div>
    </article>`;
  }
  return `<article class="host-result-card"><header><h3>${e(request)}</h3><small>${e(hostEndLabels[result.hostState] ?? '宿主状态未知')} · ${e(timeLabel)}</small></header>
    <div class="host-result-columns">
      <div>${files}${result.filesTruncated ? '<p class="muted">更多文件见原会话</p>' : ''}</div>
      <div class="host-result-context">
        <div class="host-result-details">${checks}
          <div><strong>回合结束时的未完成事项</strong>${todo}${result.todos ? `<small>宿主待办 #${e(result.todos.seq)}${result.todos.truncated ? ' · 其余见原会话' : ''}</small>` : ''}</div>
        </div>
        ${canAttach?`<div class="studio-panel-actions">${source}<button type="button" class="btn" data-action="host-result-attach:${index}">关联到已有任务</button></div>`:source}
        <details><summary>原会话与记录</summary><p class="host-result-source">${provenance}</p></details>
      </div>
    </div>
  </article>`;
}

export function hostProjectIdentity(project, { toolbar = false } = {}) {
  if (toolbar && project?.name && project.directory) {
    const name = e(project.name);
    return `<details class="host-project-identity studio-project-identity">
      <summary aria-label="当前项目 ${name}" title="${name}"><strong>${name}</strong></summary>
      <div class="studio-project-identity-info"><strong>${name}</strong><code>${e(project.directory)}</code></div>
    </details>`;
  }
  return project?.name && project.directory
    ? `<details class="host-project-identity"><summary>当前项目 <strong>${e(project.name)}</strong></summary><code>${e(project.directory)}</code></details>`
    : '';
}

function hostWorkLink(result, index, page, label = '打开原会话') {
  return page?.sessionNavigation && result
    ? `<button type="button" class="btn" data-action="host-result-session:${index}">${e(label)}</button>` : '';
}

function hostWorkStatus(result) {
  const time = new Date(result.endedAt);
  const date = Number.isFinite(time.getTime()) ? time.toLocaleString('zh-CN') : '时间未提供';
  return `${hostEndLabels[result.hostState] ?? '宿主终态待核对'} · ${date}`;
}

function workStatusPanel(message) {
  return `<div role="status" class="host-run-status" data-host-activity ${message?'':'hidden'}>${e(message)}</div>`;
}

export function projectWorkbenchOverview({ page, workspace, sessionId, activity }) {
  const items = page?.items ?? [];
  const current = items.find(item => item.sessionId === sessionId);
  const work = current ?? (activity ? undefined : items[0]);
  const workIndex = work ? items.indexOf(work) : -1;
  const goal = workspace?.goal;
  const requestText=work?.request.text??'';
  const requestTitle=Array.from(requestText.split(/[。！？\n]/u)[0].trim());
  const title=requestTitle.length?`${requestTitle.slice(0,49).join('')}${requestTitle.length>49?'…':''}`:'';
  const latestFiles = items.find(item => item.artifacts.some(file => file.current === 'available'));
  const fileIndex = latestFiles ? items.indexOf(latestFiles) : -1;
  const available = latestFiles?.artifacts.map((file,index)=>({file,index})).filter(({file})=>file.current==='available').slice(0,2)??[];
  const files = available.map(({file,index})=>hostResultFile(file,fileIndex,index,page)).join('');
  const attentionItems = items.map((item,index)=>({item,index})).filter(({item})=>item.hostState!=='completed'||item.todos?.items?.length);
  const workList = items.map((item,index)=>({item,index})).filter(({item})=>item!==work).slice(0,4)
    .map(({item,index})=>`<li><div><strong>${e(item.request.text||'宿主回合')}</strong><small>${e(hostWorkStatus(item))}</small></div>${hostWorkLink(item,index,page)}</li>`).join('');
  const attentionList = attentionItems.slice(0,3).map(({item,index})=>`<li><div><strong>${e(item.hostState==='completed'?'历史未完成待办':hostEndLabels[item.hostState]??'宿主终态待核对')}</strong><small>${e(item.todos?.items?.[0]?.text??item.request.text??'原始记录见会话')}</small></div>${hostWorkLink(item,index,page,'核对原会话')}</li>`).join('');
  return `<div class="project-workbench-page">
    <header class="project-workbench-heading"><h1>项目总览</h1><button type="button" class="btn studio-secondary" data-action="host-current-session">回到当前对话</button></header>
    ${workStatusPanel(activity)}
    ${page?.stale ? '<p class="studio-source-notice">正在显示上次读到的成果，来源待刷新。</p>' : ''}
    <div class="project-workbench-grid">
      <section class="studio-panel studio-work-focus">
        <div class="studio-section-label">${current||activity?'当前对话':work?'最近有记录的回合':'继续工作'}</div>
        <h2>${e(goal?.title||title||'从当前对话开始')}</h2>
        ${goal?.text ? `<p class="studio-work-text">${e(goal.text)}</p>` : ''}
        ${work ? `${goal&&requestText?`<p class="studio-work-text">${e(requestText)}</p>`:''}<p class="studio-caption">${e(hostWorkStatus(work))}</p>`
          : activity?'':'<p class="studio-work-text">可在当前对话说明目标，并把相关文件加入工作区。</p>'}
        <div class="studio-panel-actions">${current||!work ? '<button type="button" class="btn primary" data-action="host-current-session">继续当前对话</button>' : hostWorkLink(work,workIndex,page,'继续原会话')}
          ${workspace?.tasks?.length ? '<button type="button" class="btn" data-action="navigate:conversations">查看项目任务</button>' : ''}
          <button type="button" class="btn" data-action="navigate:project-library">查看项目资料与经验</button></div>
      </section>
      <section class="studio-panel studio-artifacts" aria-labelledby="studio-artifacts-title">
        <header class="studio-panel-head"><h2 id="studio-artifacts-title">工作区成果</h2><button type="button" class="text-button" data-action="navigate:host-results">查看全部成果</button></header>
        ${files ? `<ul class="host-result-files">${files}</ul>`
          : `<p class="studio-caption">${page?'已读取范围内没有可打开的成果文件。':'工作区成果待读取。'}</p>`}
        ${page?.fileNavigation ? '<button type="button" class="btn" data-action="host-project-files">查看项目文件</button>' : ''}
      </section>
      <section class="studio-panel studio-recent">
        <header class="studio-panel-head"><h2>工作进展</h2><button type="button" class="text-button" data-action="navigate:conversations">查看工作记录</button></header>
        ${workList ? `<ul class="studio-record-list">${workList}</ul>` : `<p class="studio-caption">${page?'已读取范围内没有其他可核对的回合。':'工作进展待读取。'}</p>`}
      </section>
      <section class="studio-panel studio-to-review">
        <header class="studio-panel-head"><h2>待核对</h2><button type="button" class="text-button" data-action="navigate:errors">查看待核对记录</button></header>
        ${attentionList ? `<ul class="studio-record-list">${attentionList}</ul><p class="studio-caption">历史待办是回合结束时的快照。</p>`
          : `<p class="studio-caption">${page?'已读取范围内没有异常终态或历史未完成待办。':'待核对记录待读取。'}</p>`}
      </section>
    </div>
    ${page?.limited ? '<p class="studio-source-notice">部分会话资料暂不可读或超出本次扫描范围。</p>' : ''}
  </div>`;
}

export function projectWorkbenchActivity(page, activity) {
  const items=page?.items??[];
  return `<section class="studio-panel studio-native-work" aria-labelledby="studio-native-work-title">
    <header class="studio-panel-head"><h2 id="studio-native-work-title">原生工作记录</h2><button type="button" class="btn primary" data-action="host-current-session">继续当前对话</button></header>
    ${workStatusPanel(activity)}
    ${items.length ? `<ul class="studio-record-list">${items.map((item,index)=>
      `<li><div><strong>${e(item.request.text||'宿主回合')}</strong><small>${e(hostWorkStatus(item))}</small></div>${hostWorkLink(item,index,page)}</li>`).join('')}</ul>`
      : `<p class="studio-caption">${page?'暂无可核对的已记录成果或待续回合。':'工作记录待读取。'}</p>`}
    ${page?.nextCursor ? '<button type="button" class="text-button" data-action="navigate:host-results">浏览更早的工作记录</button>' : ''}
  </section>`;
}

export function managedImpactKey(impact) {
  const ref = impact?.ref;
  if (!impact?.id || !ref?.project_id || !ref.object_type || !ref.object_id || !ref.revision_id ||
      !/^[0-9a-f]{64}$/.test(ref.digest) || !/^[0-9a-f]{64}$/.test(impact.basis)) return null;
  return encodeURIComponent(JSON.stringify([impact.id, ref.project_id, ref.digest, impact.basis]));
}

export function projectWorkbenchRelations(workspace, canDecide = false, selectedImpact) {
  const requirements=new Map((workspace?.requirements??[]).map(item=>[item.id,item]));
  const linked=(workspace?.tasks??[]).flatMap(task=>{
    const related=(task.requirementIds??[]).map(id=>requirements.get(id)).filter(Boolean);
    return related.length?[{task,related}]:[];
  });
  const changes=workspace?.projectImpact;
  const current=changes&&changes.as_of_seq===workspace.asOf&&Array.isArray(changes.impacts);
  const impactRows = current ? changes.impacts.map(impact => {
    const key = managedImpactKey(impact);
    const selected = key && key === selectedImpact;
    return `<article class="studio-impact-row" ${key ? `data-atlas-focus="${e(key)}" tabindex="-1"` : ''} ${selected ? 'data-current-impact aria-current="true"' : ''}>
    <div><h3>${e(impact.summary)}</h3><p class="studio-caption">${e(impact.next_step??'后续状态待核对')}</p>
    ${impact.ref?.revision_id ? `<p class="studio-caption">受管依据 <code>${e(impact.ref.revision_id)}</code></p>` : ''}</div>
    ${impact.decision?`<p>${e(({continue_pinned:'按固定版本继续',revise_plan:'调整方案',monitor:'继续观察'})[impact.decision.disposition]??'已有决定')} · ${e(impact.decision.reason)}</p>`:''}
    ${canDecide&&key&&['open','reopened'].includes(impact.decision_state)?`<button type="button" class="btn" data-action="project-impact-decision:${e(key)}">处理影响</button>`:''}
  </article>`;
  }).join('') : '';
  const relationSection = `<section class="studio-panel studio-project-relations" aria-labelledby="studio-project-relations-title">
    <h2 id="studio-project-relations-title">需求与任务关系</h2>
    ${linked.length ? `<ul class="studio-record-list">${linked.map(({task,related})=>`<li><div><strong>${e(task.title)}</strong><small>${e(related.map(item=>item.title).join(' · '))}</small></div><button type="button" class="btn" data-action="ws:task:${e(task.id)}:overview">查看任务</button></li>`).join('')}</ul>`
      : `<p class="studio-caption">${workspace?'已读取范围内没有登记可绘制的项目关系。':'项目结构记录待读取。'}</p>`}
  </section>`;
  const impactSection = `<section class="studio-panel" aria-labelledby="studio-architecture-changes-title"><h2 id="studio-architecture-changes-title">版本影响</h2>
    ${impactRows||`<p class="studio-caption">${current?'已读取范围没有项目影响记录。':'版本影响来源待核对。'}</p>`}
    ${current&&changes.has_more?'<p class="studio-caption">部分影响超出本批读取范围。</p>':''}</section>`;
  return selectedImpact ? impactSection + relationSection : relationSection + impactSection;
}

function exactRefLabel(ref) {
  if (!ref?.object_type || !ref.object_id || !ref.revision_id) return null;
  return `${ref.object_type}/${ref.object_id} @ ${ref.revision_id}`;
}

function refFact(ref) {
  const name = exactRefLabel(ref);
  return name && ref.digest ? `${name} · ${ref.digest}` : name;
}

function sameExactRef(left, right) {
  return Boolean(left && right && ['project_id', 'object_type', 'object_id', 'revision_id', 'digest']
    .every(field => left[field] && left[field] === right[field]));
}

const learningToolStatuses = { failed: '动作失败', succeeded: '动作成功' };
const learningBusinessStatuses = { verified_success: '已验证通过', verified_failure: '已验证未通过' };
const learningRefFields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'];
const learningKey = ref => learningRefFields.every(field => typeof ref?.[field] === 'string' && ref[field])
  ? encodeURIComponent(JSON.stringify(learningRefFields.map(field => ref[field]))) : null;
const referencePosition = (ref, kind) => {
  const key = learningKey(ref);
  return key ? `${kind}:${key}` : '';
};
const learningPositionAttr = (ref, kind) => {
  const position = referencePosition(ref, kind);
  return position ? `data-learning-record="${e(position)}"` : '';
};
const inspectLearning = (ref, kind, title) => {
  const position = referencePosition(ref, kind);
  return position ? `<button type="button" class="text-button" data-action="learning-inspect:${e(position)}">${e(title)}</button>` : '';
};
const knowledgeState = (label, tone) => `<span class="kw-inline-state"${tone ? ` data-tone="${tone}"` : ''}>${e(label)}</span>`;

function deliveryForUse(deliveries, use) {
  return deliveries.findIndex(receipt => sameExactRef(receipt.ref, use.delivery_ref) &&
    receipt.experience_refs?.some(ref => sameExactRef(ref, use.experience_ref)) &&
    (use.delivery_seq == null || receipt.delivery_seq === use.delivery_seq) &&
    (!use.result?.session_id || receipt.session_id === use.result.session_id) &&
    (use.result?.turn == null || receipt.turn === use.result.turn));
}

function observationKey(ref, observation) {
  const key = learningKey(ref);
  const { session_id: session, turn, call_seq: call, result_seq: result } = observation ?? {};
  if (!key || typeof session !== 'string' || !session || !Number.isSafeInteger(turn) || turn < 1 ||
      !Number.isSafeInteger(call) || call < 0 || !Number.isSafeInteger(result) || result <= call) return '';
  return `${key}:${encodeURIComponent(JSON.stringify([session, turn, call, result]))}`;
}

export function learningObservationSession(page, key) {
  if (!key) return null;
  for (const item of page?.experiences ?? []) {
    const observation = item.observations?.find(value => observationKey(item.ref, value) === key);
    if (observation) return observation.session_id;
  }
  return null;
}

const learningReadStates = {
  idle: '尚未读取项目经验', loading: '正在读取项目经验', unavailable: '项目经验入口不可用', failed: '项目经验读取失败', ready: '已读取项目经验',
};

export function workLearningEvidence({ learning, work, hideEmpty = false }) {
  if (!learning || !work) return '';
  const matches = (session, start, end = start) => session && (
    work.boundSessions?.some(binding => binding.sessionId === session) ||
    Number.isSafeInteger(start) && Number.isSafeInteger(end) && work.sources?.some(source => source.sessionId === session &&
      source.startSeq <= start && end <= source.endSeq));
  const scopeMismatch = learning.page?.project_id && work.ref?.project_id && learning.page.project_id !== work.ref.project_id;
  const active = learning.status === 'ready' && !scopeMismatch;
  const deliveries = active ? learning.page?.deliveries ?? [] : [];
  const rows = [];
  const coveredDeliveries = new Set();
  for (const item of active ? learning.page?.experiences ?? [] : []) {
    const uses = (item.uses ?? []).filter(use => {
      const receipt = deliveries[deliveryForUse(deliveries, use)];
      return receipt ? matches(receipt.session_id, receipt.delivery_seq, use.result?.result_seq) :
        matches(use.result?.session_id, use.result?.call_seq, use.result?.result_seq);
    });
    for (const use of uses) {
      const receipt = deliveries[deliveryForUse(deliveries, use)];
      if (receipt && learningKey(use.ref)) coveredDeliveries.add(receipt);
      const title = sameExactRef(item.ref, use.experience_ref) ? item.title : `经验历史版本 · ${use.experience_ref?.revision_id ?? '版本待核对'}`;
      const turn = use.result?.turn ?? receipt?.turn;
      rows.push(`<li><div><strong>${e(title)}</strong><div class="knowledge-work-meta">${knowledgeState(receipt ? '已送达本轮' : '送达待核对')}
        ${turn != null ? `<span>第 ${e(turn)} 回合</span>` : ''}</div>${inspectLearning(use.ref, 'use', '核对来源与检查')}</div></li>`);
    }
    if (item.observations?.some(source => matches(source.session_id, source.call_seq, source.result_seq))) {
      rows.push(`<li><div><strong>${e(item.title)}</strong><div class="knowledge-work-meta">${knowledgeState('相关回合的观察')}</div>
        ${inspectLearning(item.ref, 'experience', '查看原观察')}</div></li>`);
    }
  }
  for (const receipt of deliveries.filter(value => !coveredDeliveries.has(value) && matches(value.session_id, value.delivery_seq))) {
    rows.push(`<li><div><strong>第 ${e(receipt.turn)} 回合</strong><div class="knowledge-work-meta">${knowledgeState('宿主已送达')}</div>
      ${inspectLearning(receipt.ref, 'delivery', '查看送达回执')}</div></li>`);
  }
  const state = active ? '在已读送达和使用窗口内未找到相关会话或回合。' :
    scopeMismatch ? '当前工作的项目经验待重新读取。' : learningReadStates[learning.status] ?? '读取状态未知';
  if (hideEmpty && !rows.length) return '';
  return `<section class="studio-section knowledge-work-evidence" aria-label="工作中的经验">
    <header class="studio-section-heading"><h2>工作中的经验</h2><button type="button" class="text-button" data-action="navigate:project-library">查看项目经验</button></header>
    ${rows.length ? `<ul>${rows.join('')}</ul>` : `<p class="knowledge-read-note">${e(state)}</p>`}
  </section>`;
}

function learningUse(use, { index, useIndex, deliveries, sessionNavigation, canInspect, currentRef }) {
  const { result, outcome } = use;
  const receiptIndex = deliveryForUse(deliveries, use);
  const receipt = deliveries[receiptIndex];
  const canVerify = ['verified_success', 'verified_failure', 'counterexample'].includes(outcome?.status);
  const businessStatus = learningBusinessStatuses[outcome?.business_status]
    ?? learningBusinessStatuses[outcome?.status];
  const attribution = canVerify && use.action_state === 'action_observed' ? outcome.attribution : null;
  const attributionLabels = { method: '已记录方法反例', environment: '归因于环境', caller: '归因于调用方' };
  const actionState = {
    legacy_observation: '历史动作记录 · 关联待核对', declared: result ? '动作关联待核对' : '尚无动作证据',
    action_observed: '已核对动作绑定', evidence_invalid: '动作绑定无效',
  }[use.action_state] ?? '证据待核对';
  const toolStatus = result ? ` · ${learningToolStatuses[result.status] ?? '工具结果待核对'}` : '';
  const verification = canVerify ? '已关联独立检查'
    : outcome?.reason === 'verification_source_unavailable' ? '独立检查来源暂不可读' : '待回读独立检查';
  const businessResult = canVerify ? businessStatus ?? '未知'
    : businessStatus ? `历史记录为${businessStatus}，本次未核对` : '待核对';
  const session = result?.session_id ?? receipt?.session_id;
  const sourceLink = sessionNavigation && result?.session_id
    ? `<button type="button" class="text-button" data-action="learning-source:${index}:${useIndex}">打开动作所在会话</button>`
    : sessionNavigation && receipt?.session_id
      ? `<button type="button" class="text-button" data-action="learning-delivery:${receiptIndex}">打开送达所在会话</button>` : '';

  const declaration = use.action_state === 'legacy_observation' ? '历史记录未区分声明与动作' :
    use.action_state == null ? '声明证据待核对' : '已记录使用声明';
  const turn = receipt?.turn ?? result?.turn;
  const usageTitle = turn != null ? `第 ${turn} 回合` : '使用记录';
  return `<li class="knowledge-learning-use" data-action-evidence="${e(use.action_state ?? 'unknown')}" ${learningPositionAttr(use.ref, 'use')}>
    <header class="knowledge-use-heading"><h5 tabindex="-1">${e(usageTitle)}</h5>
      ${canInspect && receipt ? inspectLearning(receipt.ref, 'delivery', '核对宿主回执') : ''}</header>
    <div class="knowledge-learning-stages"><dl class="cognitive-facts">
      <div><dt>宿主送达</dt><dd>${receipt ? '已送达' : use.delivery_ref ? '回执超出读取范围或尚未匹配' : '回执待核对'}</dd></div>
      <div><dt>动作证据</dt><dd>${use.action_state === 'evidence_invalid' ? knowledgeState(`${actionState}${toolStatus}`, 'review') : e(`${actionState}${toolStatus}`)}</dd></div>
      <div><dt>业务检查结果</dt><dd>${e(businessResult)}</dd></div>
    </dl></div>
    <details class="knowledge-learning-provenance" ${use.ref?.digest ? `data-source-record="learning-use:${e(use.ref.digest)}"` : ''}><summary>本次使用的版本与来源</summary>${detailRows([
      ['装配准备', '本次读取未提供装配记录'], ['模型声明', declaration], ['独立核验', verification],
      ['反例归因', attributionLabels[attribution?.cause] ?? '待核对'],
      ['使用记录', refFact(use.ref)], ['当次经验', refFact(use.experience_ref)], ['送达回执', refFact(use.delivery_ref)],
      ...(use.experience_ref && currentRef ? [['版本关系', sameExactRef(use.experience_ref, currentRef) ? '当前版本' : '使用记录固定了历史版本，当前只回读到引用']] : []),
      ...(session ? [['来源会话', session], ['回合', result?.turn ?? receipt?.turn]] : []),
      ...(use.delivery_seq != null ? [['送达序号', use.delivery_seq]] : []),
      ...(result ? [
        ['工具', result.tool], ['调用 ID', result.call_id], ['调用序号', result.call_seq], ['结果序号', result.result_seq],
        ['动作摘要', result.digest], ['目标摘要', result.target_digest],
      ] : []),
      ...(canVerify ? [['独立检查', refFact(outcome.verified_result_ref)], ['检查者', outcome.checker], ['检查证据摘要', outcome.evidence_digest]] : []),
      ...(attribution?.reason ? [['归因依据', attribution.reason]] : []),
    ])}${use.note ? `<p class="studio-caption">${e(use.note)}</p>` : ''}${sourceLink}</details>
  </li>`;
}

function learningDelivery(delivery, index, sessionNavigation, experiences, canInspect) {
  const pins = (delivery.experience_refs ?? []).map(ref => `<li><code>${e(refFact(ref))}</code></li>`).join('');
  const { budget } = delivery;
  const available = canInspect ? (delivery.experience_refs ?? []).map(ref => {
    const item = experiences.find(candidate => sameExactRef(candidate.ref, ref));
    return item ? inspectLearning(ref, 'experience', `读经验与来源 · ${item.title}`) : '';
  }).filter(Boolean).join('') : '';
  return `<li><details class="knowledge-learning-provenance" ${learningPositionAttr(delivery.ref, 'delivery')} ${delivery.ref?.digest ? `data-source-record="learning-delivery:${e(delivery.ref.digest)}"` : ''}><summary>第 ${e(delivery.turn)} 回合 ${knowledgeState('已送达')}</summary>
    ${available ? `<div class="knowledge-source-actions">${available}</div>` : ''}
    ${sessionNavigation && delivery.session_id ? `<button type="button" class="text-button" data-action="learning-delivery:${index}">打开送达所在会话</button>` : ''}
    <details class="knowledge-evidence-details"><summary>当次送达的版本与回执</summary>
      ${detailRows([
        ['送达回执', refFact(delivery.ref)], ['送达序号', delivery.delivery_seq], ['来源会话', delivery.session_id], ['当次参考设置', refFact(delivery.policy_ref)],
        ['经验摘要合计', budget?.measurement === 'utf8_bytes' && budget.summary != null ? `${budget.summary} UTF-8 字节` : null],
        ['追加的经验上下文', budget?.measurement === 'utf8_bytes' && budget.context != null ? `${budget.context} UTF-8 字节` : null],
      ])}
      ${pins ? `<ul class="studio-experience-sources">${pins}</ul>` : ''}
      <p class="knowledge-read-note">请求清单、匹配目标摘要和选取水位暂无法回读。</p>
    </details>
  </details></li>`;
}

function learningSourcePreview(item, observation, sessionNavigation) {
  if (observation) {
    const key = sessionNavigation && observationKey(item.ref, observation);
    const status = learningToolStatuses[observation.status] ?? '动作结果待核对';
    const position = item.observations.indexOf(observation) + 1;
    return `<aside class="knowledge-experience-source">
      <span class="knowledge-source-label">工具观察 · 第 ${position} 条，共 ${item.observations.length} 条</span>
      <p class="knowledge-source-object">第 ${e(observation.turn)} 回合${Number.isSafeInteger(observation.call_seq) ? ` · 调用 #${e(observation.call_seq)}` : ''} · ${e(observation.tool)} · ${e(status)}</p>
      ${key ? `<button type="button" class="text-button" data-action="learning-observation:${e(key)}">打开原会话</button>` : ''}
    </aside>`;
  }
  const pin = item.source_refs?.find(ref => learningWriteRef(ref, 'project_learning_observation', item.ref?.project_id));
  return pin ? `<aside class="knowledge-experience-source"><span class="knowledge-source-label">来源修订</span>
    <p class="knowledge-source-object"><code>${e(exactRefLabel(pin))}</code></p></aside>` : '';
}

function learningObservations(item, sessionNavigation, preview) {
  const observations = item.observations ?? [];
  if (!observations.length) return '<p class="knowledge-read-note">当前版本的原观察尚未读到。</p>';
  const sourceButtons = new Map();
  const previewLinked = sessionNavigation && observationKey(item.ref, preview);
  const steps = observations.map(observation => {
    const key = observationKey(item.ref, observation);
    const label = observation.status === 'failed' ? '读取失败' : observation.status === 'succeeded' ? '随后读取成功' : '动作结果待核对';
    const title = item.auto_target && observation.tool === 'read' ? label : learningToolStatuses[observation.status] ?? label;
    const source = JSON.stringify([observation.session_id, observation.turn]);
    const alreadyLinked = previewLinked && preview.session_id === observation.session_id && preview.turn === observation.turn;
    if (sessionNavigation && key && !alreadyLinked && !sourceButtons.has(source)) {
      sourceButtons.set(source, `<button type="button" class="text-button" data-action="learning-observation:${e(key)}">打开原会话 · 回合 ${e(observation.turn)}</button>`);
    }
    return { title, observation };
  });
  return `<ol class="knowledge-observations">${steps.map(({ title, observation }) => `<li><strong>${e(title)}</strong>
    <span>${e(observation.tool)} · 第 ${e(observation.turn)} 回合</span></li>`).join('')}</ol>
    <div class="knowledge-source-actions">${[...sourceButtons.values()].join('')}
      <details class="knowledge-evidence-details"><summary>观察证据</summary>${steps.map(({ title, observation }) => `<div><h4>${e(title)}</h4>${detailRows([
        ['来源会话', observation.session_id], ['调用 ID', observation.call_id], ['调用序号', observation.call_seq],
        ['结果序号', observation.result_seq], ['动作摘要', observation.digest], ['目标摘要', observation.target_digest],
      ])}</div>`).join('')}</details>
    </div>`;
}

function learningMethodScope(canReadMethods, scope) {
  return `<details class="knowledge-learning-method-scope" data-source-record="learning-methods:${scope}">
    <summary>方法范围与正式资格</summary>
    <p>${canReadMethods ? '方法目录可查宿主提供的资料与出处。' : '当前连接未提供受信方法目录。'}正式 Skill 评估暂不可读取。</p>
    ${detailRows([
      ['项目内参考', '适用条件和排除项随版本保存。当前未提供按组适用关系。'],
      ['正式 Skill', '项目或共享登记、版本采用、试用许可和正式资格分别记录。'],
      ['正式复核依据', 'SDP-1 要求正确性、适用性、维护性各有 3 个独立来源请求。评估收益还需 2 个独立配对。'],
    ])}
    ${canReadMethods ? '<button type="button" class="text-button" data-action="navigate:skills">查阅方法目录及出处</button>' : ''}
  </details>`;
}

export function learningPageMatchesScope(page, scope) {
  return Boolean(page?.project_id && page.store_id &&
    page.project_id === scope?.projectId && page.store_id === scope?.storeId);
}

function learningWriteRef(ref, type, projectId) {
  return Boolean(ref && Object.keys(ref).length === learningRefFields.length &&
    ref.object_type === type && ref.project_id === projectId &&
    ['project_id', 'object_id', 'revision_id'].every(key =>
      typeof ref[key] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(ref[key])) &&
    typeof ref.digest === 'string' && /^[a-f0-9]{64}$/.test(ref.digest));
}

export function projectWorkbenchLearning({ page, status, message, pending = null, locked, policyUnknown, sessionNavigation = false, canRefresh = true, canReadMethods = false, writeScopeCurrent = true, expectedScope, sources = '' }) {
  const statuses={candidate:'候选待核对',allowed:'已允许参考',disabled:'已停用',revoked:'已撤回'};
  const referenceReasons={
    source_unavailable:'来源暂不可读', applicability_unreviewed:'适用范围待核对', serious_counterexample:'因反例暂停参考',
  };
  const policy=page?.policy;
  const policyLabel={legacy:'沿用历史配置',enabled:'已启用',disabled:'已关闭'};
  const deliveries = page?.deliveries ?? [];
  const experiences = page?.experiences ?? [];
  const canInspect = status === 'ready';
  const writable = canInspect && pending === null && writeScopeCurrent === true && Boolean(page?.project_id && page.store_id) &&
    (expectedScope === undefined || learningPageMatchesScope(page, expectedScope));
  const canOpenSession = canInspect && sessionNavigation && (expectedScope === undefined || learningPageMatchesScope(page, expectedScope));
  const deliveryRows = deliveries.map((delivery,index) => learningDelivery(delivery, index, canOpenSession, experiences, canInspect)).join('');
  const rows=experiences.map((item,index)=>{
    const ref=item.ref;
    const sources=(item.source_refs??[]).map(source=>`<li><code>${e(source.object_type)}/${e(source.object_id)} @ ${e(source.revision_id)}</code><small>${e(source.digest)}</small></li>`).join('');
    const itemNavigation = canOpenSession && (!page.project_id || ref?.project_id === page.project_id);
    const observation = item.observations?.find(entry => entry?.tool && Number.isSafeInteger(entry.turn) && entry.turn > 0);
    const uses = (item.uses ?? []).map((use, useIndex) => learningUse(use, { index, useIndex, deliveries,
      sessionNavigation: itemNavigation, canInspect, currentRef: ref })).join('');
    const canReview = writable && page.can_review === true && ['candidate', 'allowed', 'disabled'].includes(item.state) &&
      learningWriteRef(ref, 'project_learning', page.project_id) && locked?.get(ref.object_id) !== ref.revision_id;
    const control=(action,label,primary=false)=>`<button type="button" class="btn${primary ? ' primary' : ''}" data-action="project-learning:${action}:${index}">${label}</button>`;
    const eligible = item.reference_state === 'eligible';
    const needsAttention = item.reference_reason === 'serious_counterexample';
    const reviewState = statuses[item.state] ?? '审阅状态待核对';
    const reference = eligible ? '可参考' : referenceReasons[item.reference_reason];
    const scope = item.conditions?.join(' · ');
    const automatic = eligible && item.auto_target && item.state === 'candidate';
    const allow = item.state === 'candidate' || item.state === 'disabled';
    const reviseScope = canReview && item.state === 'allowed' && item.reference_reason === 'applicability_unreviewed';
    const nextAction = canReview && allow ? control('allow', '允许以后参考', true) :
      reviseScope ? `<p class="knowledge-experience-condition">修改后会生成候选版本，需重新核对适用范围才能允许参考。</p>${control('amend', '修改建议', true)}` : '';
    return `<article class="studio-experience-card" data-project-experience="${e(ref?.object_id)}">
      <div class="knowledge-experience-body"><div class="knowledge-experience-heading"><h3>${e(item.title)}</h3>
        ${knowledgeState(canInspect ? reviewState : `上次读取 · ${reviewState}`)}
        ${reference ? knowledgeState(canInspect ? reference : `上次读取 · ${reference}`, canInspect && needsAttention ? 'review' : undefined) : ''}</div>
      ${item.summary ? `<p class="knowledge-experience-summary">${e(item.summary)}</p>` : ''}
      ${automatic || scope ? `<p class="knowledge-experience-condition"><strong>适用前提</strong> <span>${e(automatic ? '明确请求读取同一工作区文件时自动匹配' : scope)}</span></p>` : ''}
      </div>${learningSourcePreview(item, observation, itemNavigation)}
      ${nextAction ? `<div class="knowledge-experience-actions">${nextAction}</div>` : ''}
      <details class="knowledge-learning-provenance" ${learningPositionAttr(ref, 'experience')} data-source-record="learning:${e(ref?.object_id)}">
        <summary>来源与使用记录${item.observations?.length ? ` · ${item.observations.length} 条观察` : ''}${item.uses?.length ? ` · ${item.uses.length} 条使用` : ''}</summary>
        <div class="knowledge-provenance-body">
          <h4>原失败和后续观察</h4>${learningObservations(item, itemNavigation, observation)}
          <details class="knowledge-evidence-details" data-source-record="learning-edition:${e(learningKey(ref))}"><summary>适用范围、版本与来源</summary>
          ${detailRows([
            ['当前修订', refFact(ref)], ['审阅记录', statuses[item.state] ?? '待核对'], ['修订说明', item.reason || '当前版本未提供修订说明'],
            ...[
              ['匹配线索', item.phrases], ['相关意图', item.actions], ['来源平台', item.platform],
              ['须匹配的线索', item.applicability?.required_phrases], ['对应工具', item.applicability?.action_tools],
              ['排除线索', item.applicability?.excluded_phrases], ['项目内目标', item.applicability?.target_paths],
            ].filter(([, value]) => value?.length).map(([label, value]) => [label, Array.isArray(value) ? value.join(' · ') : value]),
          ])}
          ${sources?`<ul class="studio-experience-sources">${sources}</ul>`:'<p class="knowledge-read-note">当前记录未提供精确来源。</p>'}
          </details>
          ${uses ? '' : '<p class="knowledge-read-note">本次未读到使用记录。</p>'}
          ${canReview ? `<details class="knowledge-management" data-source-record="learning-management:${e(ref.object_id)}"><summary>管理此经验</summary><div class="knowledge-source-actions">${reviseScope ? '' : control('amend','修改建议')}${item.state!=='disabled'?control('disable','暂不参考'):''}${control('revoke','撤回')}</div></details>` : ''}
          ${uses ? `<h4>使用记录与业务检查</h4><ol class="knowledge-learning-uses">${uses}</ol>` : ''}
        </div>
      </details>
    </article>`;
  }).join('');
  const readStatus = learningReadStates[status] ?? '项目经验读取状态未知';
  const scope = e(JSON.stringify([page?.project_id, page?.store_id]));
  const refresh = canRefresh ? `<button type="button" class="btn" data-action="learning-refresh" ${pending !== null || status === 'loading' ? 'disabled' : ''}>${status === 'idle' ? '读取经验' : '重新读取'}</button>` : '';
  const policyState = policyUnknown ? '变更结果待核对' : policyLabel[policy?.state] ?? '状态待核对';
  const editablePolicy = writable && policy?.can_edit === true && !policyUnknown && (
    policy.state === 'legacy' ? policy.ref === null :
      ['enabled', 'disabled'].includes(policy.state) && policy.ref?.object_id === 'daily-reference' &&
      learningWriteRef(policy.ref, 'project_learning_policy', page.project_id));
  const policyRow = policy ? `<div class="knowledge-learning-policy">
    <p><strong>${canInspect ? '项目参考' : '上次读取的项目参考'}</strong> <span>${e(policyState)}</span></p>
    ${editablePolicy ? `<div class="knowledge-source-actions">
      ${policy.state !== 'enabled' ? '<button type="button" class="btn" data-action="learning-policy:enable">启用项目参考</button>' : ''}
      ${policy.state !== 'disabled' ? '<button type="button" class="btn" data-action="learning-policy:disable">关闭项目参考</button>' : ''}</div>` : ''}
    </div>` : '';
  return `<section class="studio-panel studio-experience knowledge-learning" aria-labelledby="studio-experience-title">
    <header class="studio-page-head"><h1 id="studio-experience-title" tabindex="-1">项目经验</h1>${refresh}</header>
    ${status !== 'ready' ? `<p class="knowledge-learning-read" data-read-state="${e(status)}" role="status">${readStatus}${page ? ` · 上次读取水位 #${e(page.as_of_seq ?? '未知')}` : ''}</p>` : ''}
    ${message ? `<p class="studio-source-notice" role="status">${e(message)}</p>` : ''}
    ${!rows && page && canInspect
      ? '<div class="knowledge-learning-empty"><h2>已读取范围内没有经验记录</h2></div>' : ''}
    ${policyRow}
    ${rows ? `<section class="knowledge-learning-records"><h2>${canInspect ? '本次读到' : '上次读到'} ${experiences.length} 条经验</h2>
      <div class="knowledge-learning-items">${rows}</div></section>` : ''}
    ${deliveryRows ? `<details class="knowledge-learning-deliveries" data-source-record="learning-receipts:${scope}"><summary>宿主送达回执 · ${deliveries.length} 条</summary><ul class="studio-record-list">${deliveryRows}</ul></details>` : ''}
    <div class="knowledge-learning-notes">${page ? `<details class="knowledge-learning-window" data-source-record="learning-window:${scope}"><summary>读取范围${page.has_more ? ' · 还有更早的经验' : ''}</summary>
      ${status === 'ready' ? `<p>${readStatus} · 账本水位 #${e(page.as_of_seq ?? '未知')}</p>` : ''}
      <ul class="knowledge-window-limits"><li>每页最多 24 条经验</li><li>每条经验最近 6 条使用修订</li><li>本项目最近 12 条送达回执</li></ul>
      <p>更早的回执和送达正文暂无精确读取入口。</p>
      ${page.nextCursor && canInspect && canRefresh ? `<button type="button" class="btn" data-action="learning-older" ${pending !== null ? 'disabled' : ''}>读取更早经验</button>` : ''}
      ${deliveryRows ? '' : `<p>${canInspect ? '本次' : '上次'}读取无可见送达回执。</p>`}</details>` : ''}${learningMethodScope(canReadMethods, scope)}
      ${sources ? `<div class="studio-readout knowledge-learning-source">${sources}</div>` : ''}</div>
  </section>`;
}

export function projectWorkbenchCollaboration({ value, pending, message, uncertain }) {
  const status={disabled:'尚未启用',reload_required:'等待新会话',ready:'可用',unavailable:'不可用'};
  const isTest=value?.qualification==='test_directory_only';
  return `<section class="studio-panel studio-collaboration" aria-labelledby="studio-collaboration-title">
    <header class="studio-panel-head"><h2 id="studio-collaboration-title">项目协作</h2>${value?`<span class="studio-experience-state">${e(status[value.state]??'待核对')}</span>`:''}</header>
    <p class="studio-caption">${e(value?.reason||'当前项目未提供协作能力状态。')}</p>
    ${isTest?'<p class="studio-caption">当前资格适用于本机测试目录。</p>':''}
    ${message?`<p class="studio-source-notice" role="status">${e(message)}</p>`:''}
    <div class="studio-panel-actions">
      ${!pending&&!uncertain&&isTest&&value?.state==='disabled'&&value.can_enable?'<button type="button" class="btn primary" data-action="collaboration:enable">启用项目协作</button>':''}
      ${!pending&&isTest&&value?.state==='reload_required'?'<button type="button" class="btn primary" data-action="collaboration:reopen">打开新的项目会话</button>':''}
      ${(uncertain||message)&&!pending?'<button type="button" class="btn" data-action="collaboration:read">重新核对状态</button>':''}
    </div>
  </section>`;
}

export function hostResultSection(page, project, { attention = false, actions = '', canAttach = false } = {}) {
  if (!page) return '';
  const notices = `${page.stale ? '<p class="cognitive-warning">当前显示上次成功读取的成果。</p>' : ''}${page.limited ? '<p class="cognitive-warning">有会话或成果超出本次扫描范围，或暂时无法读取。</p>' : ''}`;
  const gaps = page.gaps?.length && page.sessionNavigation ? `<details class="host-result-source"><summary>查看扫描受限的会话</summary><ul>${page.gaps.map((item, index) => `<li><button type="button" class="text-button" data-action="host-result-gap:${index}">${e(item.sessionId)}</button> · ${item.reason === 'unavailable' ? '暂时无法读取' : '超出本批扫描范围'}</li>`).join('')}</ul></details>` : '';
  const ended = [];
  const snapshots = [];
  const cards = page.items.map((result, index) => {
    if (!attention) return hostResultCard(result, index, page, false, canAttach);
    if (result.hostState !== 'completed') ended.push(hostResultCard(result, index, page, true));
    else if (result.todos?.items?.length) snapshots.push(hostResultCard(result, index, page, true));
    return '';
  }).join('');
  const attentionGroups = [
    ended.length ? `<section><h2>异常终态记录</h2>${ended.join('')}</section>` : '',
    snapshots.length ? `<section><h2>历史未完成待办</h2><p class="cognitive-empty">以下是各回合结束时的待办快照，后续状态需要核对。</p>${snapshots.join('')}</section>` : '',
  ].join('');
  const empty = attention ? '已读取范围未发现异常回合或未完成待办。'
    : `本批会话未找到工作区文件成果或待续回合。${page.older ? '' : '在对话中发送需求后，可在这里查看成果和待办。'}`;
  const title = attention ? '当前项目异常与待核对' : '工作区成果';
  const description = attention ? '来自当前目录的宿主回合终态与待办，可打开原会话核对。'
    : '回看此工作目录的文件成果、未完成待办和异常回合。文件链接打开工作区中的当前文件。';
  const more = page.nextCursor ? `<button type="button" data-action="host-results-older" ${page.loading ? 'disabled' : ''}>${page.loading ? '正在查找…' : '继续查找成果'}</button>` : '';
  const latest = page.older ? '<button type="button" data-action="host-results-current">回到第一批</button>' : '';
  const files = !attention && !page.items.length && page.fileNavigation ? '<button type="button" class="btn" data-action="host-project-files">查看项目文件</button>' : '';
  return `<section class="cognitive-section host-results" aria-labelledby="kw-host-results">
    <header class="host-results-heading"><div><h1 id="kw-host-results">${title}</h1>${hostProjectIdentity(project)}<p class="cognitive-empty">${description}</p></div>${actions}</header>
    ${notices}${(attention ? attentionGroups : cards)||`<p class="cognitive-empty">${empty}</p>`}${gaps}<div class="row">${files}${latest}${more}</div>
  </section>`;
}

export function currentBasisView(snapshot, catalog, { taskId, requestedAsOf, currentConversationId, hostResults } = {}) {
  const source = sourceStatus(snapshot, requestedAsOf);
  const data = source.data;
  const conversation = data?.conversations?.find(row => row.id === currentConversationId);
  const tasks = (data?.tasks ?? []).filter(task => !currentConversationId || conversation?.taskIds?.includes(task.id));
  const task = tasks.find(item => item.id === taskId) ?? tasks[0] ?? null;
  const review = reviewStatus(task);
  const conflict = conflictStatus(data, task, catalog);
  const heading = hostResults ? 'h2' : 'h1';
  const title = `<div class="page-head"><${heading}>当前依据 / 架构影响</${heading}>${tasks.length ? selectTask({ tasks }, task?.id) : ''}</div>`;
  if (!data) return title + freshnessCard(source) + '<div class="cognitive-empty">当前宿主没有提供 workspace 投影；依据、版本与审阅状态均为 unknown。</div>';
  const phase = task?.phase ?? task?.status;
  const requirements = task?.requirementIds ?? conversation?.requirementIds ?? [];
  const reviewBlock = detailRows([['用户审阅', review.text], ['跨来源冲突', conflict.text], ['需求版本', (data.requirements ?? []).filter(x => requirements.includes(x.id)).map(x => `${x.id}@${revision(x.revision)}`).join('、') || 'unknown']]);
  const goal = data.goal ? `<div class="cognitive-goal"><h2>${e(data.goal.title)}</h2><p>${e(data.goal.text)}</p><small>${e(data.goal.id)} · ${e(revision(data.goal.revision))}</small></div>` : '';
  const conflictList = conflict.details?.length ? `<ul>${conflict.details.map(item => `<li>${e(typeof item === 'string' ? item : JSON.stringify(item))}</li>`).join('')}</ul>` : '';
  const plan = (data.plans ?? []).find(item => item.id === task?.selectedPlan);
  const basis = task
    ? detailRows([['任务', `${task.title} · ${task.id}@${revision(task.revision)}`], ['目标', task.goal], ['状态', labels[phase] ?? phase], ['方案基线', plan ? `${plan.id}@${revision(plan.revision)}` : '未选择 / unknown'], ['方案范围', plan?.scope]])
    : `<p class="cognitive-empty">${e(requirements.length ? '需求已保存，等待关联任务。' : currentConversationId && conversation?.bindingCoverage !== 'verified' ? '会话任务关联状态未知。' : '当前会话没有关联任务。')}</p>`;
  const impacts = currentConversationId || data.projectImpact ? section('项目影响与交接', projectImpactRows(data)) : '';
  const linked = new Set(tasks.flatMap(item => item.requirementIds ?? []));
  const linkedObjects = new Set((data.requirements ?? []).filter(item => linked.has(item.id))
    .map(item => item.objectRef?.object_id ?? item.id));
  const unlinked = task ? (data.requirements ?? []).filter(item => conversation?.requirementIds?.includes(item.id)
    && !linkedObjects.has(item.objectRef?.object_id ?? item.id)).map(item => item.id) : [];
  const requirementDetails = (task || requirements.length) ? section('关联需求', requirementRows(data, requirements)) : '';
  const unlinkedDetails = unlinked.length ? section('待关联需求', requirementRows(data, unlinked)) : '';
  return hostResultSection(hostResults) + title + freshnessCard(source) + impacts + `<div class="cognitive-grid"><div>${section('本任务固定依据', basis + goal)}${requirementDetails}${unlinkedDetails}</div><div>${section('架构影响', architectureImpact(catalog, task))}${section('审阅与冲突', `${reviewBlock}${conflictList}`)}</div></div>`;
}

function planSelect(plans, selected) {
  if (!plans.length) return '<option value="">没有方案版本</option>';
  return plans.map(plan => `<option value="${e(plan.id)}" ${plan.id === selected ? 'selected' : ''}>${e(plan.title)} · ${e(plan.id)} @ ${e(plan.revision)}</option>`).join('');
}

function compareRows(left, right) {
  const fields = [['方案类型', 'kind'], ['执行范围', 'scope'], ['检查方式', 'checks'], ['预算', 'budget'], ['风险', 'risk'], ['外部依赖', 'external'], ['步骤', 'steps'], ['使用方法', 'skills']];
  return `<div class="table-wrap"><table class="cognitive-diff"><thead><tr><th>比较项</th><th>${e(left?.title ?? '方案 A')}</th><th>${e(right?.title ?? '方案 B')}</th></tr></thead><tbody>${fields.map(([label, key]) => {
    const format = plan => {
      const value = plan?.[key];
      if (Array.isArray(value)) return value.join(' · ') || '无';
      if (typeof value === 'boolean' && key === 'external') return value ? '需要' : '不需要';
      return value ?? '未知';
    };
    const a = format(left), b = format(right);
    return `<tr class="${a === b ? 'same' : 'different'}"><th>${label}</th><td>${e(a)}</td><td>${e(b)}</td></tr>`;
  }).join('')}</tbody></table></div>`;
}

function attemptRows(task, plans) {
  if (!task.attempts?.length) return '<p class="cognitive-empty">本次读取未列出执行尝试。</p>';
  return `<div class="cognitive-list">${task.attempts.map(attempt => {
    const plan = plans.find(item => item.id === attempt.plan);
    const verification = task.closeoutVerification;
    const exactCheck = sameExactRef(verification?.attemptRef, attempt.objectRef)
      && Boolean(verification?.verificationRefs?.length);
    const facts = [
      ['执行尝试', refFact(attempt.objectRef)],
      ['方案来源', refFact(plan?.objectRef)],
      ...(attempt.branchId ? [['分支', attempt.branchId]] : []),
      ...(attempt.childSessionId ? [['执行会话', attempt.childSessionId]] : []),
      ...(exactCheck ? [
        ['候选清单', refFact(verification.candidateRef)],
        ...verification.verificationRefs.map(ref => ['独立核验报告', refFact(ref)]),
      ] : []),
    ];
    return `<article class="cognitive-row"><div>
      <strong>${e(attempt.id)}</strong><small>方案 ${e(plan ? `${plan.title} @ ${revision(plan.revision)}` : attempt.plan)}</small>
      <details><summary>核对尝试与检查来源</summary>${detailRows(facts)}<p class="muted">${exactCheck ? '当前通过结论对应所列候选清单。检查正文与环境暂不可读取。' : '本次读取未提供该尝试的独立核验来源。'}</p></details>
      </div><span>执行 ${chip(attempt.status)}</span><span>检查 ${chip(attempt.check)}</span></article>`;
  }).join('')}</div>`;
}

function executionSourceRows(task, sessionNavigation) {
  const linkedSources = task.sourceResults ?? [];
  const sources = linkedSources.map((link, index) => {
    const observations = (link.artifacts ?? []).map(file => {
      const state = { observed: '关联时已读取', missing: '关联时文件缺失', unavailable: '关联时无法读取', size_limit: '关联时超出读取上限' }[file.state] ?? '读取状态未知';
      return `<li><strong>${e(file.path)}</strong><small>${e(state)} · 原事件 #${e(file.event_seq)}</small>
        ${file.state === 'observed' && file.sha256 ? `<small>${e(file.size_bytes)} 字节 · SHA-256 ${e(file.sha256)}</small>` : ''}</li>`;
    }).join('');
    const canOpenSession = sessionNavigation && link.sessionId && link.endSeq != null && link.ref?.digest;
    return `<li><details><summary>${e(link.request?.text || '宿主来源')} · 终态 #${e(link.endSeq)}</summary>
      ${detailRows([
        ['来源关联', refFact(link.ref)], ['关联的任务版本', refFact(link.taskRef)], ['原会话', link.sessionId],
        ['原请求序号', link.request?.seq], ['原回合终态', hostEndLabels[link.hostState] ?? '未知'],
      ])}
      ${observations ? `<h3>关联时的文件观察</h3><ul class="studio-record-list">${observations}</ul>` : ''}
      ${canOpenSession ? `<button class="text-button" type="button" data-action="open-task-source-session:${index}">打开原会话</button>` : ''}
    </details></li>`;
  }).join('');
  const index = (task.evidence ?? []).length ? task.evidence.join('、') : '本次读取未提供';
  return detailRows([['任务证据索引', index]])
    + (sources ? `<ul class="studio-record-list">${sources}</ul>` : '<p class="cognitive-empty">本次读取未列出已关联的宿主来源。</p>');
}

function executionCloseout(task) {
  const { delivery, approval } = task;
  return detailRows([
    ['人工审阅', reviewStatus(task).text], ['外部效果', delivery?.state === 'applied' ? '已记录交付效果' : labels[delivery?.state] ?? delivery?.state],
    ...(delivery?.operationId ? [['原操作', delivery.operationId]] : []),
  ]) + (delivery?.archiveRef ? `<details><summary>交付依据 · ${e(delivery.artifactCount)} 件制品</summary>
    ${detailRows([
      ['审批记录', refFact(approval?.objectRef)], ['交付操作', refFact(delivery.objectRef)],
      ['交付快照', refFact(delivery.snapshotRef)], ['归档清单', refFact(delivery.archiveRef)],
      ...(delivery.artifacts ?? []).map(item => ['制品摘要', `${item.size_bytes} 字节 · SHA-256 ${item.sha256}`]),
    ])}
    ${(delivery.artifacts?.length ?? 0) < delivery.artifactCount ? '<p class="muted">完整制品清单见归档记录。</p>' : ''}
    <p class="muted">制品摘要来自归档清单，当前字节读取状态未知。</p>
    </details>` : '');
}

export function executionEvidenceView(snapshot, { taskId, leftPlanId, rightPlanId, requestedAsOf, sessionNavigation = false } = {}) {
  const source = sourceStatus(snapshot, requestedAsOf);
  const data = source.data;
  const task = taskId ? (data?.tasks ?? []).find(item => item.id === taskId) : data?.tasks?.[0];
  const plans = (data?.plans ?? []).filter(plan => task?.planIds?.includes(plan.id));
  const left = plans.find(plan => plan.id === leftPlanId) ?? plans.find(plan => plan.id === task?.selectedPlan) ?? plans[0] ?? null;
  const right = plans.find(plan => plan.id === rightPlanId) ?? plans.find(plan => plan.id !== left?.id);
  const title = `<div class="page-head"><div><h1>执行证据与方案差异</h1></div>${selectTask(data, task?.id)}</div>`;
  if (!data) return title + freshnessCard(source) + '<div class="cognitive-empty">当前宿主未提供执行记录。</div>';
  if (!task) return title + freshnessCard(source) + '<div class="cognitive-empty">本次读取未列出所选任务。</div>';
  const conflict = conflictStatus(data, task);
  const comparison = plans.length > 1
    ? `<div class="cognitive-compare-select"><label>方案 A<select data-cognitive="left">${planSelect(plans, left?.id)}</select></label><label>方案 B<select data-cognitive="right">${planSelect(plans, right?.id)}</select></label></div>${left.id !== right.id ? compareRows(left, right) : '<p class="cognitive-empty">请选择另一个方案版本。</p>'}`
    : '<p class="cognitive-empty">需要两个已记录方案才能比较。</p>';
  const selected = plans.find(plan => plan.id === task.selectedPlan);
  return title + freshnessCard(source) + `<div class="cognitive-grid knowledge-execution-evidence"><div>
    ${section('任务与固定依据', detailRows([
      ['任务版本', refFact(task.task_ref) ?? `${task.id}@${revision(task.revision)}`],
      ['已记录方案', selected ? `${selected.title} @ ${revision(selected.revision)}` : task.selectedPlan],
      ['冲突检查', conflict.text],
    ]))}
    ${section('已记录方案的差异', comparison)}
    ${section('人工审阅与交付', executionCloseout(task))}
    </div><div>
    ${section('执行尝试与独立验收', attemptRows(task, data.plans ?? []))}
    ${section('已关联来源', executionSourceRows(task, sessionNavigation && !snapshot?.preview && !source.stale && source.read.status === 'available'))}
    </div></div>`;
}

