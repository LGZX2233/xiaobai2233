// Shared read-only formatting helpers for the module IDE surfaces.
// The module never mutates project facts: it formats projections, links exact
// references and keeps unknown values explicit.

export const list = value => Array.isArray(value) ? value : [];
export const obj = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
export const businessDependencyId = dependency => typeof dependency === 'string' ? dependency : dependency?.moduleId;

export function escape(value) {
  return String(value ?? '').replace(/[&<>"']/g, character =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
}

export function attr(value) {
  return escape(value);
}

export const encode = value => encodeURIComponent(String(value ?? ''));
export const decode = value => { try { return decodeURIComponent(String(value ?? '')); } catch { return ''; } };

export function joinClass(...values) {
  return values.flatMap(value => Array.isArray(value) ? value : [value])
    .filter(value => typeof value === 'string' && value.trim()).join(' ');
}

export function exactRef(ref, projectId, objectType = null) {
  return Boolean(ref && projectId) && ref.project_id === projectId &&
    (!objectType || ref.object_type === objectType) &&
    ['object_type', 'object_id', 'revision_id', 'digest'].every(field =>
      typeof ref[field] === 'string' && ref[field].length > 0);
}

export function sameRef(left, right) {
  return Boolean(left && right) && ['project_id', 'object_type', 'object_id', 'revision_id', 'digest']
    .every(field => left[field] === right[field]);
}

function workResultFiles(source) {
  return list(source?.artifacts).map(file => file?.path ?? file).filter(file => typeof file === 'string' && file);
}

function hasWorkResultText(source) {
  return Number.isSafeInteger(source?.textSeq) && Boolean(source?.textDigest);
}

export function pendingWorkResultOptions(work, source) {
  const projectId = work?.ref?.project_id;
  if (work?.disposition !== 'open' || !exactRef(work.ref, projectId, 'project_work') ||
      work.id !== work.ref.object_id || Object.keys(work.ref).length !== 5 || !/^[a-f0-9]{64}$/.test(work.ref.digest) ||
      source?.hostState !== 'completed' || !exactRef(source.ref, projectId, 'project_work_source') ||
      Object.keys(source.ref).length !== 5 || !/^[a-f0-9]{64}$/.test(source.ref.digest) || (source.id && source.id !== source.ref.object_id) ||
      (source.workId && source.workId !== work.id)) return [];
  const reviewed = list(work?.outcomes).filter(outcome => sameRef(outcome.sourceRef, source.ref));
  const options = [...workResultFiles(source), ...(hasWorkResultText(source) ? [null] : [])];
  return [...new Set(options)].filter(path => !reviewed.some(outcome => (outcome.artifactPath ?? null) === path));
}

export const workProofConclusions = { verified: '核对通过', not_met: '未达到', needs_followup: '仍需复核' };

export function workProofCriteria(requirement) {
  const items = list(requirement?.criteria ?? requirement?.acceptance_items ?? requirement?.acceptanceItems);
  const titles = new Map();
  for (const [index, item] of items.entries()) {
    const id = item?.id ?? item?.item_id ?? item?.key ?? `requirement-${index + 1}`;
    const title = typeof item === 'string' ? item : item?.text ?? item?.criterion ?? item?.title;
    if (typeof id !== 'string' || !id.trim() || id !== id.trim() || id.length > 128 || typeof title !== 'string' || !title.trim()) continue;
    titles.set(id, titles.has(id) ? null : title.trim());
  }
  return [...titles].flatMap(([id, title]) => title ? [{ id, title }] : []);
}

export function planItemText(item) {
  if (typeof item?.label !== 'string' || !item.label.trim()) return '';
  const timing = item.timing === 'now' ? '本次先做' : item.timing === 'later' ? '以后再做' : '时间待确认';
  return timing + ' · ' + item.label;
}

export function publishedWorkPlan(projection) {
  const requirement = projection?.requirement;
  const ref = requirement?.ref;
  if (!exactRef(ref, projection?.projectId, 'business_requirement') || ref.object_id !== 'overview' ||
      !/^[0-9a-f]{64}$/.test(ref.digest)) return null;
  const items = list(requirement.plan).filter(item => planItemText(item) && ['now', 'later'].includes(item.timing))
    .map(({ label, timing }) => ({ label, timing }));
  if (!items.length) return null;
  const { project_id, object_type, object_id, revision_id, digest } = ref;
  return { ref: { project_id, object_type, object_id, revision_id, digest }, items };
}

export function workPlanSelect(plan, selected = '') {
  if (!plan) return '';
  const options = plan.items.map((item, index) =>
    `<option value="${index}"${String(index) === selected ? ' selected' : ''}>${escape(planItemText(item))}</option>`).join('');
  return `<label class="ide-field"><span class="ide-field-label">使用已发布的安排</span>
    <select name="planItem"><option value="">自己填写</option>${options}</select></label>`;
}

export function pendingHostTodo(turn) {
  return list(turn?.todos?.items).find(item => item.text && ['pending', 'in_progress'].includes(item.state))?.text ?? '';
}

export const refKey = ref => ref ? [ref.project_id, ref.object_type, ref.object_id, ref.revision_id].join('/') : '';

export function versionTag(ref) {
  const revision = ref?.revision_id;
  return typeof revision === 'string' && revision ? revision : '版本待核对';
}

export function shortObjectId(id, length = 8) {
  const value = String(id ?? '');
  return value.length > length ? value.slice(-length) : value;
}

export function refLabel(ref) {
  if (!ref) return '依据待核对';
  const object = String(ref.object_id ?? '对象');
  return object.length > 28 ? object.slice(0, 24) + '…' : object;
}

export function modulePath(module, byId) {
  const path = [];
  const seen = new Set();
  let current = module;
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    path.unshift(current);
    current = current.parentId ? byId?.get?.(current.parentId) ?? null : null;
  }
  return path;
}

export function modulePathText(module, byId) {
  if (!module) return '未归属模块';
  return modulePath(module, byId).map(node => node.unavailable ? '上级待核对' : node.name).join(' › ');
}

export function moduleDirectoryLabels(catalog, complete, verifiedPaths = new Map()) {
  const paths = new Map(), counts = new Map(), uncertainNames = new Set();
  for (const module of catalog.values()) {
    if (module.archived) continue;
    let path = verifiedPaths.get(module.id);
    if (!path) {
      const ancestors = modulePath(module, catalog);
      const names = ancestors.map(row => row.name || row.title);
      path = { text:(ancestors[0]?.parentId ? '上级待核对 › ' : '') + names.filter(Boolean).join(' › '),
        leaf:names.at(-1), complete:ancestors[0]?.parentId === null && names.every(Boolean) };
    }
    paths.set(module.id, path);
    if (path.complete) counts.set(path.text, (counts.get(path.text) ?? 0) + 1);
    else uncertainNames.add(path.leaf || '');
  }
  const labels = new Map();
  for (const [id, path] of paths) {
    const unique = complete && path.complete && counts.get(path.text) === 1 &&
      !uncertainNames.has(path.leaf) && !uncertainNames.has('');
    const caption = path.text || catalog.get(id).name || catalog.get(id).title;
    labels.set(id, !caption || caption === id ? id : unique ? caption : caption + ' · ' + id);
  }
  return labels;
}

export function qualifiedModuleName(module, byId) {
  if (!module) return '未归属模块';
  const path = modulePath(module, byId);
  return path.length > 1 ? path.map(node => node.name).join(' › ') : module.name;
}

export function sameModuleNames(modules) {
  const counts = new Map();
  for (const module of list(modules)) counts.set(module.name, (counts.get(module.name) ?? 0) + 1);
  return new Set([...counts].filter(([, count]) => count > 1).map(([name]) => name));
}

export function truncate(text, limit = 96) {
  const characters = Array.from(String(text ?? '').trim().replace(/\s+/gu, ' '));
  return characters.length > limit ? characters.slice(0, limit).join('') + '…' : characters.join('');
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function formatTime(value) {
  if (value == null || value === '') return '时间未提供';
  const date = typeof value === 'number' ? new Date(value) : new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return timeFormat.format(date);
}

export function formatDay(value) {
  if (value == null || value === '') return '日期未提供';
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric' }).format(date);
}

export function relativeTime(value, now = Date.now()) {
  const date = typeof value === 'number' ? value : Date.parse(String(value ?? ''));
  if (!Number.isFinite(date)) return '时间未知';
  const delta = now - date;
  if (delta < 0) return formatTime(value);
  const minutes = Math.round(delta / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.round(hours / 24);
  if (days < 8) return `${days} 天前`;
  return formatDay(value);
}

// A stable, readable name for a host session. Real titles come first; an
// untitled binding keeps an honest, distinguishable tail instead of faking a
// business purpose.
export function sessionLabel(session, index = null) {
  const title = typeof session?.title === 'string' ? session.title.trim() : '';
  const identifier = String(session?.sessionId ?? session?.id ?? '');
  if (title && title !== identifier && title.length <= 48 && !/^[0-9a-f-]{20,}$/i.test(title)) return title;
  if (title && title !== identifier) return title;
  return index == null ? '未命名对话' : `未命名对话 ${index + 1}`;
}

export function isPlaceholderTitle(session) {
  const title = typeof session?.title === 'string' ? session.title.trim() : '';
  const identifier = String(session?.sessionId ?? session?.id ?? '');
  return !title || title === identifier || /^[0-9a-f-]{20,}$/i.test(title);
}

export function statusTone(state, fallback = 'unknown') {
  const value = String(state ?? '').toLowerCase();
  if (['passed', 'completed', 'applied', 'ready', 'approved', 'current', 'adopted', 'available', 'open', 'delivered'].includes(value)) return 'ok';
  if (['failed', 'rejected', 'blocked', 'error', 'stale', 'missing', 'denied', 'abandoned'].includes(value)) return 'bad';
  if (['pending', 'unknown', 'not_run', 'partial', 'warn', 'waiting', 'review', 'superseded', 'incomplete', 'draft', 'queued'].includes(value)) return 'warn';
  if (['candidate', 'prepared', 'executing', 'running', 'verifying', 'in_progress'].includes(value)) return 'active';
  return fallback;
}

// The execution state ladder keeps the facts distinct: a produced candidate,
// an independent check receipt, a human decision and an external effect are
// never collapsed into one condition.
export const EXECUTION_STATE_LABELS = {
  not_started: { label: '未开始', tone: 'muted' },
  dispatched: { label: '已派发', tone: 'active' },
  running: { label: '执行中', tone: 'active' },
  candidate: { label: '候选已产出', tone: 'active' },
  check_pending: { label: '待独立检查', tone: 'warn' },
  checked: { label: '已有检查回执', tone: 'info' },
  verified: { label: '独立核验通过', tone: 'ok' },
  check_failed: { label: '检查未通过', tone: 'bad' },
  approval_pending: { label: '待人工审阅', tone: 'warn' },
  adopted: { label: '已采用', tone: 'ok' },
  effect_unknown: { label: '外部效果未知', tone: 'warn' },
};

export function executionTone(state) {
  return EXECUTION_STATE_LABELS[state]?.tone ?? 'muted';
}

export function executionLabel(state) {
  return EXECUTION_STATE_LABELS[state]?.label ?? '状态待核对';
}

// Minimal line diff used for clause comparison (read-only display). It keeps
// unchanged lines aligned and marks removals/additions instead of pretending a
// single synthetic summary is the revision.
export function lineDiff(before, after) {
  const left = splitLines(before);
  const right = splitLines(after);
  const table = lcsTable(left, right);
  const rows = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    if (left[i] === right[j]) {
      rows.push({ kind: 'same', text: left[i] });
      i += 1; j += 1;
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      rows.push({ kind: 'removed', text: left[i] });
      i += 1;
    } else {
      rows.push({ kind: 'added', text: right[j] });
      j += 1;
    }
  }
  while (i < left.length) rows.push({ kind: 'removed', text: left[i++] });
  while (j < right.length) rows.push({ kind: 'added', text: right[j++] });
  return rows;
}

function splitLines(value) {
  return String(value ?? '').replace(/\r\n?/g, '\n').split('\n').map(line => line.trimEnd());
}

function lcsTable(left, right) {
  const table = Array.from({ length: left.length + 1 }, () => new Array(right.length + 1).fill(0));
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      table[i][j] = left[i] === right[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
    }
  }
  return table;
}

export function uniqueBy(items, key) {
  const seen = new Set();
  return list(items).filter(item => {
    const value = key(item);
    if (value == null || seen.has(value)) return false;
    seen.add(value);
    return true;
  });
}

export function groupBy(items, key) {
  const groups = new Map();
  for (const item of list(items)) {
    const value = key(item);
    if (!groups.has(value)) groups.set(value, []);
    groups.get(value).push(item);
  }
  return groups;
}

export function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, Number(value) || 0));
}

export function deepEqual(left, right) {
  try { return JSON.stringify(left) === JSON.stringify(right); } catch { return left === right; }
}
