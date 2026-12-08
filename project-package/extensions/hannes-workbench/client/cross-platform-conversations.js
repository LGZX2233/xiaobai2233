import { privateProjectPath, projectPathParts } from './project-path.js';

export const crossPlatformConversationSchema = 'cross-platform-conversations/1';
export const crossPlatformConversationLimit = 512;
export const crossPlatformRequestBytes = 32 * 1024;
export const crossPlatformHostKey = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
const identifier = value => typeof value === 'string' && value.length <= 256 && value.trim() === value &&
  Boolean(value) && !/[\p{Cc}\p{Cs}]/u.test(value);
const semver = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})$/iu;
const dateCodePattern = /^(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/u;
const numberVersion = value => Number.isSafeInteger(value) && value > 0;
const fields = ['sourceHost', 'sourceSessionId', 'title', 'basisVersion', 'moduleId', 'workId',
  'summary', 'outputs', 'docRefs', 'pendingItems', 'continuedFrom'];
const savedFields = [...fields, 'id', 'dateCode', 'sequence', 'updatedAt'];
export const validModuleNamespace = value => value === 'business' || value === 'registered';
export const handoffConflictCode = 'CONVERSATION_REVISION_CONFLICT';
export const handoffConflictReason = '交接已被其他窗口修改，当前输入已保留。请另行读取最新交接并合并后再保存。';

function shortLine(value, limit, optional = false) {
  return typeof value === 'string' && value.length <= limit && value === value.trim() &&
    (optional || Boolean(value)) && !/[\p{Cc}\p{Cs}]/u.test(value);
}

function pathList(value, markdown = false) {
  return Array.isArray(value) && value.length <= 8 && value.every(path => {
    const parts = projectPathParts(path);
    return parts && !privateProjectPath(parts) && (!markdown || /\.md$/iu.test(path));
  });
}

export function parseCrossPlatformVersion(value) {
  if (numberVersion(value)) return value;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const ordinal = /^(?:第\s*)?(\d{1,9})(?:\s*版)?$/u.exec(text);
  if (ordinal && numberVersion(Number(ordinal[1]))) return Number(ordinal[1]);
  const semantic = semver.exec(text);
  return semantic ? 'v' + semantic.slice(1).map(Number).join('.') : null;
}

export function formatCrossPlatformVersion(value) {
  const version = parseCrossPlatformVersion(value);
  return typeof version === 'number' ? '第 ' + version + ' 版' : version ?? '版本待核对';
}

export function formatCrossPlatformConversationLabel(entry) {
  return [entry.title, entry.dateCode + ' #' + entry.sequence, formatCrossPlatformVersion(entry.basisVersion)].join(' · ');
}

export function crossPlatformConversationKey(entry) {
  return JSON.stringify([crossPlatformHostKey(entry.sourceHost), entry.sourceSessionId, entry.moduleNamespace ?? null, entry.moduleId]);
}

export function validCrossPlatformConversation(entry, {saved = true} = {}) {
  const allowed = saved ? savedFields : fields;
  return Boolean(entry && typeof entry === 'object' && !Array.isArray(entry) &&
    Object.keys(entry).every(field => allowed.includes(field) || field === 'moduleNamespace' ||
      (saved ? field === 'revision' : field === 'expectedRevision')) && allowed.every(field => Object.hasOwn(entry, field)) &&
    (!Object.hasOwn(entry, 'moduleNamespace') || validModuleNamespace(entry.moduleNamespace)) &&
    (!saved || !Object.hasOwn(entry, 'revision') || numberVersion(entry.revision)) &&
    (saved || !Object.hasOwn(entry, 'expectedRevision') || entry.expectedRevision === null || numberVersion(entry.expectedRevision)) &&
    shortLine(entry.sourceHost, 64) && identifier(entry.sourceSessionId) && identifier(entry.moduleId) &&
    shortLine(entry.title, 120) && parseCrossPlatformVersion(entry.basisVersion) !== null &&
    (entry.workId === null || identifier(entry.workId)) && shortLine(entry.summary, 100, true) &&
    pathList(entry.outputs) && pathList(entry.docRefs, true) &&
    Array.isArray(entry.pendingItems) && entry.pendingItems.length <= 8 &&
    entry.pendingItems.every(item => shortLine(item, 100)) &&
    (entry.continuedFrom === null || identifier(entry.continuedFrom)) &&
    (!saved || identifier(entry.id) && typeof entry.dateCode === 'string' && dateCodePattern.test(entry.dateCode) &&
      numberVersion(entry.sequence) && typeof entry.updatedAt === 'string' &&
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(entry.updatedAt) &&
      Number.isFinite(Date.parse(entry.updatedAt))));
}

export function newerCrossPlatformVersion(basis, currentVersion) {
  const origin = parseCrossPlatformVersion(basis);
  if (origin === null) return null;
  const current = parseCrossPlatformVersion(typeof currentVersion === 'object' && currentVersion !== null
    ? currentVersion[typeof origin === 'number' ? 'project' : 'document'] : currentVersion);
  if (current === null || typeof origin !== typeof current) return null;
  if (typeof origin === 'number') return current > origin ? current : null;
  const before = origin.slice(1).split('.').map(Number);
  const after = current.slice(1).split('.').map(Number);
  const difference = after.findIndex((part, index) => part !== before[index]);
  return difference >= 0 && after[difference] > before[difference] ? current : null;
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, '').trimEnd() + '…';
}

function pointerText(value) {
  if (typeof value !== 'string') return '';
  const line = value.split(/[\r\n]/u, 1)[0].replace(/\p{Cc}/gu, ' ').trim();
  return /^(?:#{1,6}\s|[+-]{3}(?:\s|$)|@@|diff --git|(?:\x60|~){3})/u.test(line) ? '' : line;
}

export function buildCrossPlatformContinuationPrompt(entry, moduleContext, currentVersion) {
  const origin = parseCrossPlatformVersion(entry.basisVersion);
  const current = typeof currentVersion === 'object' && currentVersion !== null
    ? currentVersion[typeof origin === 'string' ? 'document' : 'project'] : currentVersion;
  const moduleId = clip(pointerText(moduleContext?.id ?? entry.moduleId), 36);
  const name = clip(pointerText(moduleContext?.name), 36);
  const module = name && name !== moduleId ? name + '（' + moduleId + '）' : moduleId;
  const title = clip(pointerText(entry.title), 52);
  const dateCode = typeof entry.dateCode === 'string' && dateCodePattern.test(entry.dateCode) ? entry.dateCode : '日期待核对';
  const sequence = numberVersion(entry.sequence) ? entry.sequence : '?';
  const summary = clip(pointerText(entry.summary) || '暂无', 68);
  const pending = Array.isArray(entry.pendingItems) ? entry.pendingItems.slice(0, 2).map(pointerText).filter(Boolean).join('；') : '';
  let prompt = [
    '接续模块 ' + module + ' · 当前' + formatCrossPlatformVersion(current),
    '上一段 ' + clip(pointerText(entry.sourceHost), 32) + '「' +
      formatCrossPlatformConversationLabel({title, dateCode, sequence, basisVersion:origin}) + '」',
    '结论 ' + summary + ' · 未决 ' + clip(pending || '暂无记录', 100 - summary.length),
  ].join('\n');
  const paths = [...new Set([entry.docRefs, entry.outputs].filter(Array.isArray).flatMap(rows => rows.slice(0, 8)))];
  const references = [];
  let remaining = 480 - prompt.length - '\n先按需读取相对路径并核对版本：'.length;
  for (const path of paths) {
    const parts = projectPathParts(path);
    if (!parts || privateProjectPath(parts) || path.length + 3 > remaining) continue;
    references.push('\n- ' + path);
    remaining -= path.length + 3;
  }
  if (references.length) prompt += '\n先按需读取相对路径并核对版本：' + references.join('');
  return prompt;
}
