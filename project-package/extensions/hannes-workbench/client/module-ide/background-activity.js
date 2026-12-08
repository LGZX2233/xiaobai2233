import { encode, exactRef, list, truncate } from './format.js';
import { readFormalSkillUsage, readScopedIssues } from './governance.js';
import { pendingDeliveryApproval } from './phase-approval.js';

const priority = { approval: 0, error: 1, skill: 2 };
const skillStage = { start: '开始采用', finish: '使用结算', correction: '补充纠正', tool_result: '工具回执' };
const unavailable = () => ({ available: false, items: [], cue: null });
const positive = value => Number.isSafeInteger(value) && value > 0;
const textId = value => typeof value === 'string' && value.length > 0;
const bound = (work, sessionId) => list(work?.boundSessions).some(row => row?.sessionId === sessionId);
const workTitle = work => truncate(work?.title || '未命名工作', 80);
const ownsWork = (work, projectId) => exactRef(work?.ref, projectId, 'project_work') &&
  work.id === work.ref.object_id && /^[a-f0-9]{64}$/.test(work.ref.digest) && textId(work.moduleId);

function approvals(data, keyFor) {
  return data.works().flatMap(work => {
    const gate = pendingDeliveryApproval(data, work);
    if (!gate) return [];
    const origin = gate.origin?.id;
    const sessionId = origin && bound(work, origin) ? origin : null;
    return [{ key: keyFor('approval', gate.key), kind: 'approval', title: workTitle(work),
      detail: '交付快照等待人工审批', workId: work.id, moduleId: work.moduleId, sessionId,
      action: sessionId ? 'ide:open-conversation:' + encode(sessionId) : 'ide:open-work-details:' + encode(work.id),
      actionLabel: sessionId ? '查看待审对话' : '查看待审工作' }];
  });
}

function turnErrors(data, keyFor) {
  // History pagination is user driven. Only the authenticated workspace's
  // latest host page can introduce a background occurrence.
  const page = data.workspace().hostResults;
  if (!Array.isArray(page?.items)) return [];
  const { items } = readScopedIssues({ workspace: data.workspace, works: data.works,
    results: () => ({status: 'available', ...page}) });
  return items.flatMap(({ item, work, label }) => {
    if (!['error', 'blocked'].includes(item.hostState) ||
        !ownsWork(work, data.scope().projectId) || !textId(item.sessionId) ||
        !positive(item.turn) || !positive(item.endSeq) || work.disposition !== 'open' ||
        item.diagnosis?.reason?.trim?.() || item.disposition?.ruleRef) return [];
    const direct = bound(work, item.sessionId);
    return [{ key: keyFor('error', item.sessionId, item.endSeq, item.turn), kind: 'error',
      title: workTitle(work), detail: label + ' · 第 ' + item.turn + ' 回合',
      workId: work.id, moduleId: work.moduleId, sessionId: item.sessionId, turn: item.turn,
      endedAt: item.endedAt, endSeq: item.endSeq,
      action: direct ? 'ide:open-conversation:' + encode(item.sessionId) : 'ide:ontology:errors:' + encode(work.moduleId),
      actionLabel: direct ? '查看出错回合' : '查看模块错误' }];
  }).sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
}

function skillActivity(data, keyFor) {
  const page = readFormalSkillUsage(data);
  if (page.status !== 'available') return [];
  return page.items.flatMap(item => {
    if (!Object.hasOwn(skillStage, item.stage) || !textId(item.skillId) || !textId(item.version) ||
        !/^[a-f0-9]{64}$/.test(item.ref.digest) ||
        (item.work ? !ownsWork(item.work, data.scope().projectId) : item.scope !== 'project')) return [];
    const moduleId = item.work?.moduleId ?? null;
    return [{ key: keyFor('skill', item.ref.object_id, item.ref.revision_id, item.ref.digest),
      kind: 'skill', title: truncate(item.skillId + ' · ' + item.version, 80),
      detail: [skillStage[item.stage], item.work ? workTitle(item.work) : '项目记录'].join(' · '),
      moduleId, workId: item.work?.id ?? null, sessionId: item.sessionId ?? null, recordRef: item.ref,
      action: 'ide:ontology:skills' + (moduleId ? ':' + encode(moduleId) : ''), actionLabel: '查看技能记录' }];
  });
}

function alreadyInView(item, scene) {
  if (item.sessionId && scene.sessionId === item.sessionId) return true;
  if (item.kind === 'error' && scene.surface === 'project-errors' &&
      (!scene.moduleId || scene.moduleId === item.moduleId)) return true;
  if (scene.surface === 'conversations') {
    return item.kind === 'approval' && item.workId === scene.workId;
  }
  return Boolean(item.workId && scene.workId === item.workId && scene.surface === 'modules');
}

export function createBackgroundActivity() {
  let scopeKey, watermark, baseline, cueKey, errorTime;
  const seen = new Set();

  function reset() {
    scopeKey = watermark = cueKey = null;
    baseline = false;
    errorTime = null;
    seen.clear();
  }
  reset();

  function sync(data, scene = {}) {
    const scope = data.scope();
    const workspace = data.workspace();
    const read = data.readState();
    const nextScope = scope && JSON.stringify([scope.projectId, scope.storeId, scene.hostScope ?? null]);
    if (scopeKey !== nextScope) {
      reset();
      scopeKey = nextScope;
    }
    if (!scope || data.isPreview() || read.status !== 'available' || read.stale ||
        workspace?.projectId !== scope.projectId || workspace.storeId !== scope.storeId ||
        String(workspace.asOf) !== scope.asOf || !/^(0|[1-9]\d{0,18})$/.test(scope.asOf) ||
        (watermark != null && BigInt(scope.asOf) < watermark)) {
      cueKey = null;
      return unavailable();
    }
    const keyFor = (...parts) => JSON.stringify([scopeKey, ...parts]);
    const current = new Map();
    for (const item of [...approvals(data, keyFor), ...turnErrors(data, keyFor), ...skillActivity(data, keyFor)]) {
      if (!current.has(item.key)) current.set(item.key, item);
    }
    const items = [...current.values()];
    let cue = current.get(cueKey);
    if (cue && alreadyInView(cue, scene)) cue = null;
    for (const item of items) {
      const isNew = baseline && !seen.has(item.key);
      seen.add(item.key);
      if (!isNew || item.kind === 'skill' || alreadyInView(item, scene)) continue;
      // A newly readable session or an older retained page may reveal history.
      // Compare host timestamps only against the host's recent result page.
      if (item.kind === 'error' && (errorTime == null || !Number.isSafeInteger(item.endedAt) ||
          item.endedAt < errorTime)) continue;
      if (!cue || priority[item.kind] < priority[cue.kind]) cue = item;
    }
    const turns = workspace.hostResults?.items;
    if (Array.isArray(turns)) {
      for (const turn of turns) {
        if (Number.isSafeInteger(turn?.endedAt)) errorTime = Math.max(errorTime ?? 0, turn.endedAt);
      }
      errorTime ??= 0;
    } else errorTime = null;
    baseline = true;
    watermark = BigInt(scope.asOf);
    cueKey = cue?.key ?? null;
    return { available: true, items, cue: cue ?? null };
  }

  return { sync, reset, dismiss() { cueKey = null; } };
}
