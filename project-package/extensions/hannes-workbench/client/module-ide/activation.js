import { escape, exactRef, list, moduleDirectoryLabels, planItemText, sameRef } from './format.js';
import { homeActionWritable } from './home.js';
import { BASIS_PROPOSAL_FENCE, basisProposalSource, hasBasisProposalFence, modelBasisProposal, proposalSendDigest } from './module-proposals.js';
import { businessVersion, cleanBusinessTitle } from './vm.js';
import { requirementClauses } from './versions.js';

const DRAFT = 'business_requirement_draft';
const INTAKE = 'business_requirement_intake';
const REQUIREMENT = 'business_requirement';
const MODULE = 'business_module';
const PRESENTATION = 'business_module_presentation';
const reviewAction = 'module-ide:ide:review-activation';
const reviewLabel = '审阅首版项目需求';
const anchorLabel = '本次梳理标识';
const outlineNames = new Set(['outline', 'kernel_project_outline']);
const samePin = (left, right) => left == null && right == null || sameRef(left, right);
const pin = (ref, projectId, kind) => exactRef(ref, projectId, kind) && /^[a-f0-9]{64}$/.test(ref.digest);
const shortSession = id => id.length <= 18 ? id : id.slice(0, 12) + '…' + id.slice(-4);

function projectTitle(ui) {
  return cleanBusinessTitle(ui.identity(), '') || cleanBusinessTitle(ui.ctx.hostProject?.name, '当前项目');
}

function scanFacts(ui, selectedEntries) {
  const scan = ui.ctx.hostWorkspaceScan;
  const selected = new Set(selectedEntries);
  const entries = list(scan?.entries).slice(0, 48).map(item => {
    const name = typeof item === 'string' ? item : item?.name;
    return typeof name === 'string' ? { name, directory: item?.kind === 'dir' } : null;
  }).filter(item => item?.name && !/[\x00-\x1f\x7f]/.test(item.name) && item.name.length <= 180);
  const focused = entries.filter(item => selected.has(item.name));
  const names = (focused.length ? focused : entries).slice(0, 24)
    .map(item => item.name + (item.directory ? '/' : '')).join('、');
  return scan?.hasExistingFiles
    ? ['工作区顶层' + (Number.isSafeInteger(scan.fileCount) ? '共 ' + scan.fileCount + ' 项' : '发现已有材料'),
      names && (focused.length ? '本次优先查阅' : '可查阅的顶层线索') + '：' + names].filter(Boolean).join('\n')
    : '宿主未提供现有工作区材料。';
}

export function discoveryIntakeText(ui, selectedEntries = []) {
  return [
    '从工作台发起「开始项目梳理」，请求只读发现项目材料、目标、范围、验收条件和初始模块，整理为待本人审阅的方案。',
    scanFacts(ui, selectedEntries),
  ].join('\n');
}

export function structuredDiscoveryPrompt(ui, selectedEntries = [], { anchor, purpose } = {}) {
  const outlineName = ui.ctx.hostOutlineName;
  const tool = outlineNames.has(outlineName)
    ? '本会话有 `' + outlineName + '` 时，先传入 `{"action":"read"}` 读取手记、现行依据、草案和已有模块。方案有据可拟时，再传入 `{"action":"save","proposal":{…}}` 保存草案。沿用已有模块请填读取结果提供的 id，工具会核对它的两个精确版本。'
    : '如本会话未装配项目梳理工具，有依据的方案可使用下文的围栏。';
  const projection = ui.data.projection();
  const intake = projection?.intake?.text?.trim();
  const basis = projection?.requirement;
  const task = purpose === 'split' ? '按现行需求提出模块拆分方案。保留原需求和已有模块，只建议有依据的职责拆分。'
    : purpose === 'revise' ? '讨论项目需求的修订。只调整本次明确提出的内容，说明变化理由并保留无关依据。'
      : '请按工作台 3 步标准发现与激活流程，只读梳理「' + projectTitle(ui) + '」。';
  const template = JSON.stringify({ title:'项目名称', goal:'项目目标', scope:'本次范围',
    criteria:['可检验的完成条件'], nonGoals:[], modules:[{ name:'模块名称', responsibility:'具体职责' }],
    plan:[{ label:'行动安排', timing:'now' }], assumptions:[] });
  return [
    task,
    basis && JSON.stringify({ 现行标题: basis.title, 目标: basis.goal, 范围: basis.scope,
      验收标准: list(basis.criteria), 不包含项: list(basis.nonGoals), 版本: basis.ref?.revision_id }).slice(0, 7000),
    basis && '已登记模块（摘录）：' + JSON.stringify(list(projection?.businessModules).filter(module => !module.archived).slice(0, 16)
      .map(module => ({ id:module.id, name:module.name, responsibility:module.responsibility?.slice(0, 240) }))),
    '发现材料 · 查阅工作区和项目手记，从实际内容归纳职责并注明依据。若缺少的目标、约束或依据会改变方案，请在原对话只问当前最有影响的一个问题，等用户回复。这轮普通文字回复即可，无需保存草案或输出方案围栏；其余可暂作假设的事项列入方案。',
    '拟定方案 · 给出标题、核心目标、范围、验收标准、不包含项、业务模块、行动安排以及待确认假设。证据支持零模块时使用空列表。已明确某个模块负责哪条验收时，可在该模块附 criterionIds，例如 requirement-2 表示本草案第二条验收标准，交由用户审阅。',
    tool,
    '保存并交我审阅 · 已形成方案且工具缺失、不可用或未成功保存时，请在回复中输出一个完整的 `' + BASIS_PROPOSAL_FENCE + '` JSON 围栏。范例字段如下，每个字段均需提供，行动安排 timing 取 now 或 later。已有模块只有在取得准确版本时才可带 id。项目依据由人审阅并激活。',
    '```' + BASIS_PROPOSAL_FENCE,
    template,
    '```',
    scanFacts(ui, selectedEntries),
    intake && '项目手记（摘录）\n' + intake.slice(0, 4000),
    anchor && anchorLabel + '：' + anchor,
  ].filter(Boolean).join('\n');
}

export function activationDraft(projection) {
  const draft = projection?.requirementDraft;
  return draft?.state === 'draft' && ['native-model', 'native-message'].includes(draft.sourceKind) &&
    pin(draft.ref, projection.projectId, DRAFT) ? draft : null;
}

export function activationReviewButton(draft, primary = false) {
  return `<button type="button" class="btn${primary ? ' primary' : ''}" data-action="${reviewAction}">${draft.baseRef ? '审阅待批准的项目变更方案' : reviewLabel}</button>`;
}

export function renderActivationProposal(ui, placement, sessionId) {
  const draft = activationDraft(ui.data.projection());
  if (!draft || ui.data.readState().forbidden || sessionId && draft.sessionId !== sessionId) return '';
  return `<div class="desk-activation-notice" data-activation-notice="${placement}">${activationReviewButton(draft, placement === 'intake')}</div>`;
}

export function activationSteps(ui) {
  const projection = ui.data.projection() ?? {};
  const hasIntake = pin(projection.intake?.ref, projection.projectId, INTAKE);
  const hasDiscovery = hasIntake || Boolean(projection.requirement);
  const hasDraft = Boolean(projection.requirement || activationDraft(projection));
  const activated = Boolean(projection.requirement);
  return [
    { id: 'discover', index: 1, title: '收集材料与对话', status: hasDiscovery ? 'done' : 'current',
      label: hasIntake ? '材料已保存' : projection.requirement ? '需求已发布' : undefined },
    { id: 'draft', index: 2, title: '助手整理需求草案', status: hasDraft ? 'done' : hasDiscovery ? 'current' : 'pending' },
    { id: 'publish', index: 3, title: '审阅并发布需求', status: activated ? 'done' : hasDraft ? 'current' : 'pending' },
  ];
}

export function renderActivationBar(ui) {
  const proposal = renderActivationProposal(ui, 'intake');
  return `<section class="desk-activation-card" aria-label="项目手记状态" data-activation-card>
    <header class="desk-activation-head"><strong>材料已保存</strong><small>${proposal ? '有方案待你审阅' : '尚未发布需求'}</small></header>
    <div class="desk-activation-actions">${ui.canDiscussProject
      ? '<button type="button" class="btn primary" data-action="module-ide:ide:project-discussion">项目对话</button>'
      : '<span class="desk-home-quiet" role="status">当前连接无法打开项目对话。</span>'}${proposal}
    </div>
  </section>`;
}

export function newDiscoveryIntent(ui, sessionId, { selectedEntries = [], afterUser, purpose } = {}) {
  const projection = ui.data.projection();
  if (!projection) return null;
  const { projectId, storeId } = projection;
  const intakeRef = projection.intake?.ref ?? null;
  const baseRef = projection.requirement?.ref ?? null;
  const expectedDraftRef = projection.requirementDraft?.ref ?? null;
  if (intakeRef ? !pin(intakeRef, projectId, INTAKE) : !baseRef && purpose !== 'discussion') return null;
  if (baseRef && !pin(baseRef, projectId, REQUIREMENT) || expectedDraftRef && !pin(expectedDraftRef, projectId, DRAFT)) return null;
  const moduleRefs = new Map();
  for (const row of ui.data.moduleIndex().rows) {
    const expectedRef = row.semanticRef ?? row.ref;
    const expectedPresentationRef = row.presentationRef;
    if (!row.archived && pin(expectedRef, projectId, MODULE) && pin(expectedPresentationRef, projectId, PRESENTATION) &&
        expectedRef.object_id === row.id && expectedPresentationRef.object_id === row.id) {
      moduleRefs.set(row.id, { id: row.id, expectedRef, expectedPresentationRef });
    }
  }
  const anchor = globalThis.crypto?.randomUUID?.() ?? `discover-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const prompt = afterUser === undefined ? structuredDiscoveryPrompt(ui, selectedEntries, { anchor, purpose }) : '';
  return { sessionId, projectId, storeId, intakeRef, baseRef, expectedDraftRef, moduleRefs, prompt, afterUser, purpose, anchor: prompt ? anchor : null };
}

// The label and original revision pins locate a user-confirmed task in authorized native history.
// Keep the prompt, notes, assistant output and mutations out of tab storage.
export function discoveryRecovery(view, host, operator, scope) {
  if (!view || !host || !operator || !scope) return null;
  const { projectId, storeId } = scope;
  const key = 'xiaobai:discovery:1:' + JSON.stringify([host, operator, projectId, storeId]);
  const read = () => {
    const raw = view.sessionStorage.getItem(key);
    return raw ? list(JSON.parse(raw)) : [];
  };
  const write = rows => {
    if (rows.length) view.sessionStorage.setItem(key, JSON.stringify(rows));
    else view.sessionStorage.removeItem(key);
  };
  const valid = row => row?.projectId === projectId && row.storeId === storeId &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(row.sessionId ?? '') &&
    /^[a-zA-Z0-9-]{16,100}$/.test(row.anchor ?? '') &&
    (pin(row.intakeRef, projectId, INTAKE) || row.intakeRef === null && pin(row.baseRef, projectId, REQUIREMENT)) &&
    (row.baseRef === null || pin(row.baseRef, projectId, REQUIREMENT)) &&
    (row.expectedDraftRef === null || pin(row.expectedDraftRef, projectId, DRAFT)) &&
    Array.isArray(row.moduleRefs) && row.moduleRefs.every(module =>
      pin(module?.expectedRef, projectId, MODULE) && pin(module.expectedPresentationRef, projectId, PRESENTATION) &&
      module.id === module.expectedRef.object_id && module.id === module.expectedPresentationRef.object_id);
  const recovery = {
    load() {
      try {
        return read().slice(-16).filter(valid).map(row => ({
          projectId, storeId, sessionId: row.sessionId, anchor: row.anchor, intakeRef: row.intakeRef,
          baseRef: row.baseRef, expectedDraftRef: row.expectedDraftRef, purpose: row.purpose,
          moduleRefs: new Map(row.moduleRefs.map(module => [module.id, module])), recovery,
        }));
      } catch { return []; }
    },
    save(intent) {
      const { sessionId, anchor, intakeRef, baseRef, expectedDraftRef } = intent;
      const row = { projectId, storeId, sessionId, anchor, intakeRef, baseRef, expectedDraftRef, purpose: intent.purpose,
        moduleRefs: [...intent.moduleRefs.values()] };
      if (!valid(row)) return;
      try {
        write([...read().filter(item => item.sessionId !== sessionId).slice(-15), row]);
        intent.recovery = recovery;
      } catch { /* An unavailable tab store leaves the active conversation usable. */ }
    },
    consume(intent) {
      try {
        const rows = read();
        const next = rows.filter(row => row.sessionId !== intent.sessionId || row.anchor !== intent.anchor);
        if (next.length === rows.length) return false;
        write(next);
        delete intent.recovery;
        return true;
      } catch { return false; }
    },
  };
  return recovery;
}

export function discoveryTurn(intent, view) {
  if (view?.status !== 'ready') return null;
  const messages = view.messages;
  const start = messages.findLastIndex(message => message.role === 'user');
  if (start < 0) return null;
  if (intent.onlyUser && messages[start].id !== intent.onlyUser) return null;
  if (intent.anchor) {
    const found = messages.some(message => message.role === 'user' && (intent.prompt
      ? message.text.trim() === intent.prompt : message.text.trimEnd().endsWith('\n' + anchorLabel + '：' + intent.anchor)));
    if (!found) return null;
  } else if (messages[start].id === intent.afterUser) return null;
  const turn = messages.slice(start + 1);
  const completedCalls = turn.filter(message => message.role === 'activity').flatMap(message =>
    list(message.activity).filter(item => item.kind === 'tool' && outlineNames.has(item.name) && item.status === 'completed')
      .map(item => item.id));
  const replies = !view.running ? turn.filter(message => message.role === 'assistant' && message.complete !== false) : [];
  const candidates = replies.filter(message => hasBasisProposalFence(message.text));
  const assistant = candidates.at(-1) ?? replies.at(-1);
  if (!assistant && !completedCalls.length) return null;
  const turnId = messages[start].id;
  const signature = JSON.stringify([turnId, completedCalls, candidates.length, assistant?.id, assistant?.text.slice(0, 65537)]);
  return { assistant, turnId, signature, candidateCount: candidates.length };
}

function intakeMatches(intent, projection) {
  return projection?.projectId === intent.projectId && projection.storeId === intent.storeId &&
    samePin(intent.intakeRef, projection.intake?.ref) && samePin(intent.baseRef, projection.requirement?.ref);
}

function matchingImportedDraft(intent, source, data) {
  const projection = data.projection();
  const draft = activationDraft(projection);
  const origin = draft?.sourceMessage;
  if (data.readState().stale || data.readState().forbidden || !intakeMatches(intent, projection) ||
      draft?.sourceKind !== 'native-message' || draft.sessionId !== intent.sessionId ||
      !samePin(draft.baseRef, intent.baseRef) || !samePin(draft.intakeRef, intent.intakeRef) ||
      source.sessionId !== draft.sessionId || (origin?.sessionId != null && origin.sessionId !== source.sessionId) ||
      origin?.messageId !== source.messageId || origin.messageDigest !== source.messageDigest) return null;
  return draft;
}

// The workspace can refresh after the native session's final change event.
export function discoveryNotice(intent, data) {
  if (intent?.pendingSource && matchingImportedDraft(intent, intent.pendingSource, data)) return '';
  return intent?.notice ?? '';
}

function recognizeImportedDraft(intent, source, data) {
  const draft = matchingImportedDraft(intent, source, data);
  if (!draft) return false;
  intent.expectedDraftRef = draft.ref;
  intent.resolvedMessage = source.messageId;
  delete intent.pendingSource;
  return true;
}

export async function observeDiscovery(intent, view, { data, current, latest, refresh, submit, available, notify }) {
  const turn = discoveryTurn(intent, view);
  if (!turn || intent.reading) return;
  if (intent.observation === turn.signature) {
    if (current() && intent.pendingSource && recognizeImportedDraft(intent, intent.pendingSource, data)) notify('');
    return;
  }
  delete intent.pendingSource;
  intent.reading = true;
  try {
    await refresh();
    if (!current()) return;
    const projection = data.projection();
    const draft = projection?.requirementDraft;
    if (data.readState().stale || data.readState().forbidden || !intakeMatches(intent, projection)) {
      if (turn.assistant) notify('梳理任务所用的项目材料或依据已变化，请从原会话重新梳理。');
      intent.observation = turn.signature;
      return;
    }
    if (!samePin(draft?.ref, intent.expectedDraftRef)) {
      if (draft?.sourceKind === 'native-message' && turn.candidateCount === 1 && modelBasisProposal(turn.assistant)) {
        const source = await basisProposalSource(intent.sessionId, turn.assistant);
        if (!current() || discoveryTurn(intent, latest())?.signature !== turn.signature) return;
        if (recognizeImportedDraft(intent, source, data)) {
          intent.recovery?.consume(intent);
          intent.observation = turn.signature;
          if (intent.notice) notify('');
          return;
        }
      }
      if (draft?.sourceKind === 'native-model' && draft.sessionId === intent.sessionId &&
          samePin(draft.intakeRef, intent.intakeRef) && samePin(draft.baseRef, intent.baseRef)) {
        intent.recovery?.consume(intent);
        intent.expectedDraftRef = draft.ref;
        intent.toolDraftTurn = turn.turnId;
        // Accept the durable tool/file result first, even if the same turn has a fence.
        if (intent.notice) notify('');
      } else {
        notify('当前草案已由另一次整理更新，请先核对最新方案。');
        intent.observation = turn.signature;
        return;
      }
    }
    intent.observation = turn.signature;
    const message = turn.assistant;
    if (!turn.candidateCount || intent.toolDraftTurn === turn.turnId || message.id === intent.resolvedMessage) return;
    if (turn.candidateCount > 1) { notify('这轮有多份方案，请在原会话确认一份完整方案。'); return; }
    const proposal = modelBasisProposal(message);
    if (!proposal) { notify('回复中的项目方案格式无效，请在原会话生成完整方案。'); return; }
    if (!available()) { notify('当前连接无法导入对话方案，请核对项目写入权限。'); return; }
    const moduleRefs = proposal.modules.filter(module => module.id).map(module => intent.moduleRefs.get(module.id));
    if (moduleRefs.some(ref => !ref)) { notify('方案引用了未核对版本的已有模块，请在原会话重新整理。'); return; }
    const source = await basisProposalSource(intent.sessionId, message);
    if (!current() || discoveryTurn(intent, latest())?.signature !== turn.signature) {
      // No write has started. Recheck the same reply if its original session is reopened.
      delete intent.observation;
      return;
    }
    // Consume before the write, including the case where the host response is lost.
    if (intent.recovery && !intent.recovery.consume(intent)) {
      notify('本标签页的梳理记录已变化或暂不可读，请重新核对当前方案。');
      return;
    }
    try {
      await submit({ ...source, intakeRef: intent.intakeRef, baseRef: intent.baseRef,
        expectedDraftRef: intent.expectedDraftRef, ...(moduleRefs.length ? { moduleRefs } : {}) });
    } catch (error) {
      if (error?.status !== 409 || !['REQUIRED_FACT_UNKNOWN', 'STALE_REVISION', 'CAS_CONFLICT'].includes(error.code)) throw error;
      intent.pendingSource = source;
      // The other tab may have reserved this reply just before committing its draft.
      for (const delay of [0, 350, 900, 1800]) {
        if (delay) await new Promise(resolve => setTimeout(resolve, delay));
        if (!current() || discoveryTurn(intent, latest())?.signature !== turn.signature) return;
        await refresh();
        if (!current() || discoveryTurn(intent, latest())?.signature !== turn.signature) return;
        if (recognizeImportedDraft(intent, source, data)) {
          if (intent.notice) notify('');
          return;
        }
      }
      notify('这条回复的草案尚待核对。请刷新当前项目，查看待审方案。');
      return;
    }
    if (!current() || discoveryTurn(intent, latest())?.signature !== turn.signature) return;
    if (recognizeImportedDraft(intent, source, data) && intent.notice) notify('');
  } catch (error) {
    if (current()) notify(error?.message || '当前梳理结果暂不可核对，请刷新项目后查看。');
  } finally {
    intent.reading = false;
  }
}

function reviewProblem(ui, draft, modules = draft.modules, extraOf) {
  if (!homeActionWritable(ui, 'publish-basis')) return '当前连接暂不能采用方案，请刷新或切换至有写入权限的会话。';
  const block = ui.continuityBlock?.('publish-basis');
  if (block) return block;
  const data = ui.data.projection();
  if (!sameRef(activationDraft(data)?.ref, draft.ref) || !samePin(data.intake?.ref, draft.intakeRef) ||
      !samePin(data.requirement?.ref, draft.baseRef)) return '方案依据已变化，请回到对话重新整理后审阅。';
  for (const module of list(modules)) {
    if (!module.id) continue;
    const latest = ui.data.moduleOf(module.id) ?? extraOf?.(module.id);
    if (!latest || latest.archived || !sameRef(latest.semanticRef ?? latest.ref, module.expectedRef) ||
        !sameRef(latest.presentationRef, module.expectedPresentationRef)) return '方案引用的模块已变化，请回到对话重新整理后审阅。';
  }
  return '';
}

function matchesReceipt(ref, actual, projectId) {
  return pin(actual, projectId, ref.object_type) && ['project_id', 'object_type', 'object_id', 'revision_id']
    .every(field => ref[field] === actual[field]) && (!ref.digest || ref.digest === actual.digest);
}

async function reviewModuleContext(data, id, scope) {
  const page = data.directory?.({ kind:'module-context', moduleId:id, as_of_seq:String(scope.asOf) });
  await page?.pending;
  const latest = data.scope();
  const item = page?.items?.[0];
  if (page?.status !== 'available' || page.projectId !== scope.projectId || page.storeId !== scope.storeId ||
      latest?.projectId !== scope.projectId || latest.storeId !== scope.storeId || latest.asOf !== scope.asOf ||
      page.moduleId !== id || item?.id !== id || item.archived !== false) return null;
  return { item, page };
}

export async function verifyActivationReadback(ui, receipt, draft, submittedModules) {
  const { projectId } = ui.data.scope() ?? {};
  const projection = ui.data.projection();
  const publishedRef = projection?.requirement?.ref;
  const refs = list(receipt?.object_refs);
  if (receipt?.status !== 'committed' || ui.data.readState().stale || ui.data.readState().forbidden ||
      draft.ref.project_id !== projectId || !sameRef(projection?.requirement?.adoptedDraftRef, draft.ref) ||
      !refs.some(ref => ref.object_type === REQUIREMENT && matchesReceipt(ref, publishedRef, projectId))) return false;
  const modules = refs.filter(ref => ref.object_type === MODULE);
  const displays = refs.filter(ref => ref.object_type === PRESENTATION);
  const byId = new Set(modules.map(ref => ref.object_id));
  const expected = Array.isArray(submittedModules) ? submittedModules : list(draft.modules);
  const submittedCount = typeof submittedModules === 'number' ? submittedModules : submittedModules?.length;
  if (modules.length !== byId.size || displays.length !== modules.length || modules.length > 16 ||
      modules.length < expected.length || (submittedCount !== undefined && modules.length !== submittedCount) ||
      expected.some(row => row.id && !byId.has(row.id))) return false;
  const scope = { ...ui.data.scope() };
  const observed = await Promise.all(modules.map(async ref => ui.data.moduleOf(ref.object_id) ??
    (await reviewModuleContext(ui.data, ref.object_id, scope))?.item));
  if (ui.data.readState().stale || ui.data.readState().forbidden ||
      !sameRef(ui.data.projection()?.requirement?.ref, publishedRef)) return false;
  return modules.every((ref, index) => {
    const found = observed[index];
    return !found?.archived && matchesReceipt(ref, found?.semanticRef ?? found?.ref, projectId) &&
      displays.some(display => display.object_id === ref.object_id && matchesReceipt(display, found?.presentationRef, projectId));
  });
}

function paragraph(label, value) {
  if (!value?.length) return '';
  return `<div><dt>${label}</dt><dd>${Array.isArray(value)
    ? `<ul>${value.map(item => `<li>${escape(item)}</li>`).join('')}</ul>` : escape(value)}</dd></div>`;
}

function reviewSummary(draft) {
  const modules = list(draft.modules);
  return `<dl>${paragraph('项目标题', draft.title)}${paragraph('核心目标', draft.goal)}
    ${paragraph('范围', draft.scope)}${paragraph('验收标准', list(draft.criteria))}
    ${paragraph('不包含项', list(draft.nonGoals))}
    ${paragraph('业务模块', modules.length ? modules.map(module => module.name + ' · ' + module.responsibility) : '本次不预建模块')}
    ${paragraph('行动安排', list(draft.plan).map(planItemText).filter(Boolean))}
    ${paragraph('待确认假设', list(draft.assumptions))}</dl>`;
}

function reviewModuleChanges(data, modules) {
  return list(modules).map(module => {
    const current = module.id && data.moduleOf(module.id);
    const proposed = escape(module.name + ' · ' + module.responsibility);
    if (!module.id) return `<div><dt>新增模块</dt><dd><ins>${proposed}</ins></dd></div>`;
    if (!current || !sameRef(current.semanticRef ?? current.ref, module.expectedRef) ||
        !sameRef(current.presentationRef, module.expectedPresentationRef) ||
        typeof current.name !== 'string' || typeof current.responsibility !== 'string') {
      return `<div><dt>已有模块 · 原版内容待核对</dt><dd>${proposed}</dd></div>`;
    }
    if (current.name === module.name && current.responsibility === module.responsibility) {
      return `<div><dt>沿用已有模块</dt><dd>${escape(module.name)}</dd></div>`;
    }
    return `<div><dt>修改模块</dt><dd><del>${escape(current.name + ' · ' + current.responsibility)}</del><ins>${proposed}</ins></dd></div>`;
  }).join('');
}

function requirementChangePreview(data, published, draft) {
  if (!sameRef(published?.ref, draft.baseRef)) return '<p>未能读取这份方案所依据的已发布版本。</p>';
  const clauses = requirementClauses(published, draft);
  if (!clauses.length) return '<p>现有资料不足以逐条对照需求，请展开完整方案核对。</p>';
  const changed = clauses.filter(row => row.kind !== 'same');
  const content = changed.map(({kind, label, left, right}) => {
    const action = {added: '新增', removed: '移除', changed: '修改'}[kind];
    return `<div><dt>${action} · ${escape(label)}</dt><dd>${left ? `<del>${escape(left)}</del>` : ''}
      ${right ? `<ins>${escape(right)}</ins>` : ''}</dd></div>`;
  }).join('');
  const moduleRows = reviewModuleChanges(data, draft.modules);
  return `<h3>相对${escape(businessVersion(draft.baseRef, '原需求版本'))}的变更</h3>
    ${changed.length ? `<dl>${content}</dl>` : '<p>需求正文沿用原文。</p>'}
    ${moduleRows ? `<dl>${moduleRows}</dl>` : ''}`;
}

async function sourceQuestion(ui, draft) {
  if (draft.sourceKind !== 'native-message' || draft.sessionId !== ui.state.selectedSessionId ||
      draft.sessionId !== ui.state.nativeTarget?.sessionId || ui.nativeView?.status !== 'ready') return '';
  const source = draft.sourceMessage;
  const request = draft.sourceUserMessage;
  if (source?.sessionId !== draft.sessionId || !request?.messageId || !request.messageDigest) return '';
  const messages = list(ui.nativeView.messages);
  const index = messages.findIndex(row => row.role === 'assistant' && row.id === source.messageId && row.complete !== false);
  if (index < 1) return '';
  const question = messages.slice(0, index).findLast(row => row.role === 'user');
  if (question?.id !== request.messageId || !question.text) return '';
  try {
    const [replyDigest, requestDigest] = await Promise.all([proposalSendDigest(messages[index].text), proposalSendDigest(question.text)]);
    if (replyDigest !== source.messageDigest || requestDigest !== request.messageDigest) return '';
  } catch { return ''; }
  return `<details class="desk-activation-source"><summary>查看提出这项建议时的用户原话</summary>
    <blockquote>${escape(question.text)}</blockquote></details>`;
}

function editFields(draft) {
  const field = (name, label, text, max = '') => `<label class="ide-field"><span class="ide-field-label">${label}</span>
    <textarea rows="2" data-activation-field="${name}"${max ? ' maxlength="' + max + '"' : ''}>${escape(text)}</textarea></label>`;
  return `<details class="desk-activation-edit"><summary>微调后同意</summary>
    ${field('title', '项目标题', draft.title, 160)}${field('goal', '核心目标', draft.goal, 2000)}
    ${field('scope', '范围', draft.scope, 4000)}${field('criteria', '验收标准（每行一项）', list(draft.criteria).join('\n'))}
    ${field('nonGoals', '不包含项（每行一项）', list(draft.nonGoals).join('\n'))}
    ${list(draft.modules).map((module, index) => `<fieldset class="desk-activation-module"><legend>${escape(module.name)}</legend>
      ${field('name-' + index, '名称', module.name, 160)}${field('responsibility-' + index, '职责', module.responsibility, 2400)}</fieldset>`).join('')}
    </details>`;
}

function editedList(host, draft, field) {
  const original = list(draft[field]);
  const raw = host.querySelector(`[data-activation-field="${field}"]`)?.value ?? original.join('\n');
  return raw === original.join('\n') ? original : raw.split(/\r?\n/).map(text => text.trim()).filter(Boolean);
}

function criterionReview(data, draft) {
  const proposed = list(draft.modules);
  const directory = data.moduleIndex?.();
  const represented = new Set(proposed.map(row => row.id));
  const eligible = row => !represented.has(row.id) && !row.archived &&
    (typeof row.name === 'string' && typeof row.responsibility === 'string' ||
     typeof row.title === 'string' && typeof data.directory === 'function') &&
    pin(row.semanticRef ?? row.ref, draft.ref.project_id, MODULE) && pin(row.presentationRef, draft.ref.project_id, PRESENTATION) &&
    (row.semanticRef ?? row.ref).object_id === row.id && row.presentationRef.object_id === row.id;
  const available = list(directory?.rows).filter(eligible);
  const scope = { ...data.scope() };
  const verified = new Map();
  const extra = [];
  const verifiedPaths = new Map();
  const catalog = new Map(list(directory?.rows).map(module => [module.id, module]));
  for (const module of proposed) {
    if (module.id && !catalog.has(module.id)) catalog.set(module.id, data.moduleOf(module.id) ?? module);
  }
  let listingComplete = Boolean(directory && !directory.truncated);
  let labels = moduleDirectoryLabels(catalog, listingComplete, verifiedPaths);
  const choices = new Map();
  let criteria = list(draft.criteria);
  let suggestions = true;
  let readingModule = false;
  const idAt = index => 'requirement-' + (index + 1);
  const candidates = () => [...proposed, ...extra];
  const atLimit = () => proposed.length + extra.filter(Boolean).length >= 16;
  const limitText = '本次已列满 16 个模块。';
  const suggested = (module, id) => suggestions && list(module.criterionIds).includes(id);
  const label = (module, index, host) => {
    if (!module.id) {
      const name = host?.querySelector(`[data-activation-field="name-${index}"]`)?.value.trim() || module.name;
      return '拟建模块 ' + (index + 1) + ' · ' + name;
    }
    return labels.get(module.id) ?? (module.name || module.title) + ' · ' + module.id;
  };
  const status = index => !choices.has(index) ? '本版待确认' : choices.get(index).size ?
    '已勾选 ' + choices.get(index).size + ' 条' : '确认清空';
  const row = (module, index, host) => `<details class="desk-criterion-module" data-criterion-entry="${index}"${module.id ? ' data-module-id="' + escape(module.id) + '"' : ''}${candidates().filter(Boolean).length === 1 ? ' open' : ''}>
    <summary><span data-criterion-title="${index}">${escape(label(module, index, host))}</span>
      <small data-criterion-status="${index}">${status(index)}</small>${criteria.some((_, offset) => suggested(module, idAt(offset))) ? ' <small>含方案建议</small>' : ''}</summary>
    <fieldset><legend class="sr-only" data-criterion-legend="${index}">${escape(label(module, index, host))}负责的验收标准</legend>
    ${criteria.map((text, offset) => {
      const id = idAt(offset);
      return `<label><input type="checkbox" data-criterion-module="${index}" value="${id}"${choices.get(index)?.has(id) ? ' checked' : ''}>
        <span>第 ${offset + 1} 条 · ${escape(text)}${suggested(module, id) ? ' <small>方案建议</small>' : ''}</span></label>`;
    }).join('') || '<p>本版尚未填写验收标准。</p>'}
    <div class="desk-criterion-actions"><button type="button" class="desk-text-button" data-criterion-clear="${index}">清除此模块归属</button>
      <button type="button" class="desk-text-button" data-criterion-skip="${index}">本次不调整</button></div></fieldset></details>`;
  const rows = host => candidates().map((module, index) => module ? row(module, index, host) : '').join('');
  const hasSuggestions = () => proposed.some(module => criteria.some((_, index) => suggested(module, idAt(index))));
  const option = module => `<option value="${escape(module.id)}">${escape(label(module))}</option>`;
  function resetForCriteria(host) {
    criteria = editedList(host, draft, 'criteria');
    suggestions = false;
    choices.clear();
    const container = host.querySelector('[data-criterion-rows]');
    if (!container) return;
    container.innerHTML = rows(host);
    host.querySelector('[data-criterion-suggestions]').hidden = true;
    host.querySelector('[data-criterion-notice]').textContent = '验收标准已编辑，请按当前条目重新确认归属。';
  }
  return {
    html() {
      if (!proposed.length && !available.length && !directory?.truncated) return '';
      return `<section class="desk-criterion-review" aria-label="验收标准归属"><h3>验收标准归属</h3>
        <p>勾选各模块负责的条目，随本次批准发布。</p>
        <button type="button" class="btn" data-criterion-suggestions${hasSuggestions() ? '' : ' hidden'}>勾选全部方案建议</button>
        <p data-criterion-notice role="status"></p><div data-criterion-rows>${rows()}</div>
        ${available.length || directory?.truncated ? `<label class="ide-field"><span>从已登记模块中添加</span><select data-criterion-add${atLimit() ? ' disabled' : ''}>
          <option value="">选择模块</option>${available.map(option).join('')}</select></label>
          <p data-criterion-capacity role="status">${atLimit() ? limitText : ''}</p>` : ''}
        ${directory?.truncated ? `<p data-criterion-coverage>当前列表仅含已读模块。</p>
          ${data.directory ? '<button type="button" class="btn" data-criterion-more>读取更多模块</button>' : ''}` : ''}
      </section>`;
    },
    bind(host, active) {
      const container = host.querySelector('[data-criterion-rows]');
      if (!container) return;
      const notice = host.querySelector('[data-criterion-notice]');
      const suggestionsButton = host.querySelector('[data-criterion-suggestions]');
      const picker = host.querySelector('[data-criterion-add]');
      const more = host.querySelector('[data-criterion-more]');
      let cursor;
      function refreshLabels() {
        labels = moduleDirectoryLabels(catalog, listingComplete, verifiedPaths);
        for (const option of picker?.options ?? []) {
          const module = catalog.get(option.value);
          if (module) option.textContent = label(module);
        }
        candidates().forEach((module, i) => {
          if (!module?.id) return;
          const title = host.querySelector(`[data-criterion-title="${i}"]`);
          const legend = host.querySelector(`[data-criterion-legend="${i}"]`);
          if (title) title.textContent = label(module);
          if (legend) legend.textContent = label(module) + '负责的验收标准';
        });
      }
      async function loadMore() {
        if (!more || more.disabled) return;
        more.disabled = true;
        const coverage = host.querySelector('[data-criterion-coverage]');
        try {
          const append = items => {
            const known = new Set(available.map(row => row.id));
            for (const item of list(items)) {
              if (!catalog.has(item.id)) catalog.set(item.id, item);
            }
            refreshLabels();
            for (const item of list(items)) if (!known.has(item.id) && eligible(item)) {
              known.add(item.id);
              available.push(item);
              picker.insertAdjacentHTML('beforeend', option(item));
            }
          };
          if (cursor === undefined) {
            const cache = data.chain?.({kind:'modules', limit:50, as_of_seq:String(scope.asOf)}, {cachedOnly:true});
            if (cache?.items?.length) {
              if (cache.complete) listingComplete = true;
              append(cache.items);
              cursor = cache.nextCursor;
              if (cache.complete) { more.hidden = true; coverage.textContent = '已读取本版模块目录。'; return; }
            }
          }
          const page = data.directory({kind:'modules', limit:50, as_of_seq:String(scope.asOf), ...(cursor ? {cursor} : {})});
          await page?.pending;
          if (!active()) return;
          const latest = data.scope();
          if (page?.status !== 'available' || page.projectId !== scope.projectId || page.storeId !== scope.storeId ||
              latest?.projectId !== scope.projectId || latest?.storeId !== scope.storeId || latest.asOf !== scope.asOf ||
              (page.nextCursor && page.nextCursor === cursor)) throw new Error();
          cursor = page.nextCursor;
          listingComplete = cursor === null;
          append(page.items);
          more.hidden = !cursor;
          coverage.textContent = cursor ? '已追加一页，可继续读取模块。' : '已读取本版模块目录。';
        } catch {
          if (active()) coverage.textContent = '目录暂未读全，可再次读取。';
        } finally {
          if (active()) more.disabled = false;
        }
      }
      function updateLimit() {
        if (!picker) return;
        picker.disabled = atLimit();
        host.querySelector('[data-criterion-capacity]').textContent = atLimit() ? limitText : '';
      }
      function update(index) {
        const text = host.querySelector(`[data-criterion-status="${index}"]`);
        if (text) text.textContent = status(index);
        for (const box of host.querySelectorAll(`[data-criterion-module="${index}"]`)) box.checked = choices.get(index)?.has(box.value) ?? false;
      }
      host.addEventListener('input', event => {
        const field = event.target.dataset?.activationField;
        if (field === 'criteria') {
          resetForCriteria(host);
        } else if (field?.startsWith('name-')) {
          const index = Number(field.slice(5));
          const title = host.querySelector(`[data-criterion-title="${index}"]`);
          if (title && proposed[index]) {
            title.textContent = label(proposed[index], index, host);
            host.querySelector(`[data-criterion-legend="${index}"]`).textContent = title.textContent + '负责的验收标准';
          }
        }
      });
      host.addEventListener('change', async event => {
        const target = event.target;
        if (target.dataset?.criterionAdd !== undefined) {
          let module = available.find(row => row.id === target.value);
          if (readingModule || !module || extra.some(row => row?.id === module.id)) return;
          if (atLimit()) { notice.textContent = limitText; target.value = ''; return; }
          if (typeof module.responsibility !== 'string' || typeof module.name !== 'string') {
            const expected = module.semanticRef ?? module.ref;
            const presentation = module.presentationRef;
            readingModule = true;
            target.disabled = true;
            notice.textContent = '正在读取模块的完整名称和职责…';
            try {
              const context = await reviewModuleContext(data, module.id, scope);
              if (!active()) return;
              const item = context?.item;
              if (!item || !sameRef(expected, item.ref) ||
                  !sameRef(presentation, item.presentationRef) || !item.title || typeof item.responsibility !== 'string') {
                notice.textContent = '当前目录未能核对该模块的名称、职责与版本。';
                target.value = '';
                return;
              }
              const { page } = context;
              const path = list(page.parentPath).map(parent => parent.title).filter(Boolean);
              const partial = page.nextAncestorId || path.length !== list(page.parentPath).length ||
                (item.parentId && !path.length) || list(page.coverage?.gaps).some(gap =>
                  ['presentationRef', 'parentId', 'parentPath'].includes(gap.field));
              verifiedPaths.set(module.id, { text: [...(partial ? ['上级待核对'] : []), ...path, item.title].join(' › '),
                leaf: item.title, complete: !partial });
              refreshLabels();
              module = { ...module, name:item.title, responsibility:item.responsibility };
              verified.set(module.id, module);
              notice.textContent = '';
            } catch {
              if (active()) { notice.textContent = '该模块的登记内容暂不可读。'; target.value = ''; }
              return;
            } finally {
              readingModule = false;
              if (active()) target.disabled = atLimit();
            }
          }
          const index = proposed.length + extra.length;
          extra.push({ id: module.id, name: module.name, responsibility: module.responsibility,
            expectedRef: module.semanticRef ?? module.ref, expectedPresentationRef: module.presentationRef });
          container.insertAdjacentHTML('beforeend', row(extra.at(-1), index, host));
          target.selectedOptions[0].disabled = true;
          target.value = '';
          updateLimit();
          const group = container.lastElementChild;
          group.open = true;
          group.querySelector('summary').focus();
        } else if (target.dataset?.criterionModule !== undefined) {
          const index = Number(target.dataset.criterionModule);
          if (!candidates()[index] || !criteria.some((_, offset) => idAt(offset) === target.value)) return;
          const ids = choices.get(index) ?? new Set();
          if (target.checked) ids.add(target.value); else ids.delete(target.value);
          choices.set(index, ids);
          update(index);
        }
      });
      host.addEventListener('click', event => {
        if (event.target === more) {
          void loadMore();
        } else if (event.target === suggestionsButton) {
          proposed.forEach((module, index) => {
            const ids = criteria.map((_, offset) => idAt(offset)).filter(id => suggested(module, id));
            if (ids.length) { choices.set(index, new Set([...(choices.get(index) ?? []), ...ids])); update(index); }
          });
          notice.textContent = '已勾选方案建议，可逐项调整后批准。';
        } else if (event.target.dataset?.criterionClear !== undefined) {
          const index = Number(event.target.dataset.criterionClear);
          choices.set(index, new Set());
          update(index);
          notice.textContent = label(candidates()[index], index, host) + '的归属将在本次批准时清空。';
        } else if (event.target.dataset?.criterionSkip !== undefined) {
          const index = Number(event.target.dataset.criterionSkip);
          choices.delete(index);
          if (index >= proposed.length) {
            const offset = index - proposed.length;
            const removed = extra[offset];
            extra[offset] = null;
            container.querySelector(`[data-criterion-entry="${index}"]`)?.remove();
            const option = [...(picker?.options ?? [])].find(item => item.value === removed.id);
            if (option) option.disabled = false;
            updateLimit();
            picker?.focus();
          } else update(index);
          notice.textContent = '本次发布将略过此模块的归属。';
        }
      });
    },
    extraOf(id) {
      const latest = data.scope();
      return latest?.projectId === scope.projectId && latest.storeId === scope.storeId && latest.asOf === scope.asOf ?
        verified.get(id) : null;
    },
    apply(input, host) {
      if (readingModule) return '请在模块名称和职责读回后确认归属。';
      // Recheck the final textarea value even if an assistive editor omitted the input event.
      if (JSON.stringify(input.criteria) !== JSON.stringify(criteria)) {
        const hadChoices = choices.size > 0;
        resetForCriteria(host);
        return hadChoices ? '验收标准已变化，请重新确认模块归属。' : '';
      }
      for (const [index, ids] of choices) {
        const criterionIds = criteria.map((_, offset) => idAt(offset)).filter(id => ids.has(id));
        if (index < proposed.length) input.modules[index].criterionIds = criterionIds;
        else input.modules.push({ ...extra[index - proposed.length], criterionIds });
      }
      return '';
    },
  };
}

function publishInput(host, draft) {
  const value = (field, initial) => host.querySelector(`[data-activation-field="${field}"]`)?.value?.trim() ?? initial;
  const input = { expectedRef: draft.baseRef ?? null, draftRef: draft.ref,
    title: value('title', draft.title), goal: value('goal', draft.goal), scope: value('scope', draft.scope),
    criteria: editedList(host, draft, 'criteria'), nonGoals: editedList(host, draft, 'nonGoals'),
    modules: list(draft.modules).map(({criterionIds, ...module}, index) => ({ ...module,
      name: value('name-' + index, module.name), responsibility: value('responsibility-' + index, module.responsibility) })) };
  const size = (text, min, max) => typeof text === 'string' && text.length >= min && [...text].length <= max;
  if (!size(input.title, 1, 160) || !size(input.goal, 1, 2000) || !size(input.scope, 0, 4000) ||
      input.modules.some(module => !size(module.name, 1, 160) || !size(module.responsibility, 1, 2400))) return null;
  if ([input.criteria, input.nonGoals].some(items => items.length > 12 || items.some(item => [...item].length > 500))) return null;
  return input;
}

export async function openActivationReview(ui, { current, revise, onActivated, checkReceipt }) {
  const draft = activationDraft(ui.data.projection());
  if (!draft || !ui.ctx.dialog) return false;
  const sessionId = ui.state.selectedSessionId;
  const quote = draft.sourceKind === 'native-message' ? await sourceQuestion(ui, draft) : '';
  if (!current() || ui.state.selectedSessionId !== sessionId || !sameRef(activationDraft(ui.data.projection())?.ref, draft.ref)) return false;
  const problem = reviewProblem(ui, draft);
  const published = ui.data.projection()?.requirement;
  const assignments = criterionReview(ui.data, draft);
  const sourceLabel = draft.sourceKind === 'native-message' ? '助手回复' : '项目梳理工具';
  const reviewTitle = draft.baseRef ? '审阅项目变更方案' : reviewLabel;
  const commitLabel = draft.baseRef ? '同意并发布项目变更' : list(draft.modules).length ? '确认发布需求与模块' : '确认发布需求';
  const dialog = ui.ctx.dialog(reviewTitle, `<div class="ide-dialog desk-activation-dialog" data-review-source-session="${escape(draft.sessionId || '')}">
    <div class="desk-activation-reading" role="region" aria-label="${draft.baseRef ? '项目变更方案内容' : '首版项目需求内容'}" tabindex="0">
      <p class="desk-home-quiet">${escape(projectTitle(ui))} · 整理来源 · ${sourceLabel}${draft.sessionId ?
        ` · 会话 <span title="${escape(draft.sessionId)}">${escape(shortSession(draft.sessionId))}</span>` : ''}</p>
      ${quote}
      ${draft.baseRef ? `<div class="desk-wizard-summary desk-requirement-changes" data-activation-changes>${requirementChangePreview(ui.data, published, draft)}</div>
        <details class="desk-activation-full"><summary>查看助手提交的完整方案</summary><div class="desk-wizard-summary">${reviewSummary(draft)}</div></details>`
        : `<div class="desk-wizard-summary"><h3>首次发布项目需求</h3>${reviewSummary(draft)}</div>`}
      ${!problem ? editFields(draft) : ''}
      ${!problem ? assignments.html() : ''}
    </div>
    <div class="desk-activation-footer">
      <p data-ide-error role="alert" class="ide-field-error">${escape(problem)}</p>
      <div class="modal-actions desk-wizard-actions">
        ${draft.sessionId && ui.canDiscussProject ? '<button type="button" class="btn" data-review-action="revise">退回对话修改</button>' : ''}
        <button type="button" class="btn" data-review-action="check"${ui.continuityBlock?.('publish-basis') ? '' : ' hidden'}>核对原操作</button>
        <button type="button" class="btn primary" data-review-action="commit"${problem ? ' disabled' : ''}>${commitLabel}</button>
      </div>
    </div></div>`);
  const host = dialog?.matches?.('.desk-activation-dialog') ? dialog : dialog?.querySelector('.desk-activation-dialog');
  if (!host) return false;
  const error = host.querySelector('[data-ide-error]');
  const commit = host.querySelector('[data-review-action="commit"]');
  const check = host.querySelector('[data-review-action="check"]');
  const back = host.querySelector('[data-review-action="revise"]');
  let busy = false;
  let lastReceipt;
  let submittedModules;
  const active = () => host.isConnected !== false && current();
  assignments.bind(host, active);
  const preview = host.querySelector('[data-activation-changes]');
  if (preview) host.addEventListener('input', () => {
    if (!active()) return;
    const edited = publishInput(host, draft);
    preview.innerHTML = edited ? requirementChangePreview(ui.data, published, {...draft, ...edited}) :
      '<p>请核对下面的修改内容，再查看变更对照。</p>';
  });
  async function finish(receipt) {
    if (receipt?.status === 'committed') lastReceipt = receipt;
    if (active() && await verifyActivationReadback(ui, receipt, draft, submittedModules) && active()) {
      ui.ctx.closeDialog?.(dialog);
      onActivated();
      return;
    }
    if (active()) {
      check.hidden = false;
      error.textContent = '采用结果待核对。请核对原操作及已发布需求、对应模块的读回。';
    }
  }
  host.addEventListener('click', async event => {
    const button = event.target.closest?.('[data-review-action]');
    if (!button || busy || !active()) return;
    const action = button.dataset.reviewAction;
    busy = true;
    button.setAttribute('aria-busy', 'true');
    commit.disabled = true;
    check.disabled = true;
    if (back) back.disabled = true;
    try {
      if (action === 'revise') {
        ui.ctx.closeDialog?.(dialog);
        await revise(draft.sessionId);
      } else if (action === 'check') {
        const receipt = await checkReceipt();
        if (!active()) return;
        if (receipt?.status === 'rejected') {
          check.hidden = true;
          error.textContent = '原操作未采用方案，请重新核对当前方案后确认。';
        } else {
          await finish(receipt ?? lastReceipt);
        }
      } else if (action === 'commit') {
        const problem = reviewProblem(ui, draft);
        if (problem) { error.textContent = problem; return; }
        const input = publishInput(host, draft);
        if (!input) { error.textContent = '标题、目标和各模块的名称、职责须填写。验收和不包含项各最多 12 条，每条最多 500 字。'; return; }
        const assignmentProblem = assignments.apply(input, host);
        if (assignmentProblem) { error.textContent = assignmentProblem; return; }
        if (input.modules.length > 16) { error.textContent = '一次最多发布 16 个模块，请调整本次归属选择。'; return; }
        const moduleProblem = reviewProblem(ui, draft, input.modules, assignments.extraOf);
        if (moduleProblem) { error.textContent = moduleProblem; return; }
        submittedModules = input.modules;
        const receipt = await ui.commitContinuity('publish-basis', input, { successToast: '' });
        if (active()) await finish(receipt);
      }
    } catch (problem) {
      if (active()) {
        error.textContent = problem?.message || '当前方案采用未获确认，请重新核对。';
        check.hidden = !lastReceipt && !ui.continuityBlock?.('publish-basis');
      }
    } finally {
      busy = false;
      button.removeAttribute?.('aria-busy');
      commit.disabled = Boolean(lastReceipt || reviewProblem(ui, draft));
      check.disabled = false;
      if (back) back.disabled = false;
    }
  });
  return true;
}
