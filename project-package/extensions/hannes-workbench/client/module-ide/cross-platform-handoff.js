import {
  crossPlatformHostKey, formatCrossPlatformConversationLabel, formatCrossPlatformVersion,
  newerCrossPlatformVersion, validCrossPlatformConversation,
} from '../cross-platform-conversations.js';
import { renderSemanticButton } from './components.js';
import { escape } from './format.js';

const action = (name, id) => 'module-ide:ide:cross-handoff-' + name + (id ? ':' + encodeURIComponent(id) : '');
const anchorLabel = formatCrossPlatformConversationLabel;
const saveLabel = '记录为跨平台交接';

export function crossPlatformHandoffs(projection, {nodeId, moduleNamespace}) {
  return projection?.status === 'available' && Array.isArray(projection.items)
    ? projection.items.filter(entry => entry?.moduleId === nodeId &&
      (entry.moduleNamespace === undefined || entry.moduleNamespace === moduleNamespace) &&
      validCrossPlatformConversation(entry)) : [];
}

export function handoffSaveButton(origin) {
  return renderSemanticButton({label:saveLabel, action:action('save', origin), semantic:'subtle'});
}

function nativeArchives(ui) {
  const ids = new Set();
  if (ui.ctx.currentConversationId) ids.add(ui.ctx.currentConversationId);
  try {
    const rows = typeof ui.ctx.hostSessions === 'function' ? ui.ctx.hostSessions() : ui.ctx.hostSessions;
    if (Array.isArray(rows)) rows.forEach(row => {
      if (row && !row.deleted && !row.missing && !row.subagent) ids.add(row.sessionId ?? row.id);
    });
  } catch { /* Without a local archive locator, retain the handoff view. */ }
  return ids;
}

export function renderCrossPlatformHandoffs(ui, {entries, status, currentVersion, canSave}) {
  if (!entries.length && !canSave && status !== 'unavailable') return '';
  const local = crossPlatformHostKey(ui.ctx.conversationHost);
  const archives = nativeArchives(ui);
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const successors = new Map();
  for (const entry of entries) {
    if (!entry.continuedFrom) continue;
    if (!successors.has(entry.continuedFrom)) successors.set(entry.continuedFrom, []);
    successors.get(entry.continuedFrom).push(entry);
  }
  const jump = entry => renderSemanticButton({label:anchorLabel(entry), action:action('locate', entry.id), semantic:'subtle'});
  const rowList = (title, rows, render = value => escape(value)) => rows.length
    ? '<div><h4>' + title + '</h4><ul>' + rows.map(row => '<li>' + render(row) + '</li>').join('') + '</ul></div>' : '';
  const renderEntry = entry => {
    const label = anchorLabel(entry);
    const parent = byId.get(entry.continuedFrom);
    const children = successors.get(entry.id) ?? [];
    const lineage = rowList('上一段', parent ? [parent] : [], jump) + rowList('后续对话', children, jump);
    if (local && crossPlatformHostKey(entry.sourceHost) === local && archives.has(entry.sourceSessionId)) {
      return '<article class="desk-cross-handoff" data-cross-handoff="' + escape(entry.id) +
        '" tabindex="-1"><header><strong>' + escape(label) + '</strong><p>本宿主有原生归档</p></header>' + lineage + '</article>';
    }
    const newer = newerCrossPlatformVersion(entry.basisVersion, currentVersion);
    const warning = newer === null ? '' :
      '<p class="desk-cross-version" data-cross-handoff-stale><strong>原对话基于旧版，现行' +
      escape(formatCrossPlatformVersion(newer)) + '。接续前请核对差异。</strong></p>';
    const doc = path => ui.ctx.readProjectMarkdown ? renderSemanticButton({label:path,
      action:action('document', JSON.stringify([entry.id, path])), semantic:'subtle'}) : escape(path);
    return '<article class="desk-cross-handoff" data-cross-handoff="' + escape(entry.id) + '" tabindex="-1">' +
      '<header><strong>非当前宿主原生对话 · 原对话位于 ' + escape(entry.sourceHost) + '「' + escape(label) + '」</strong>' +
      warning + '<p>' + escape(entry.summary || '暂无交接结论。') + '</p>' +
      '<details data-tech-id-drawer data-ide-details="cross-handoff-tech:' + escape(entry.id) +
      '"><summary>查看技术编号</summary><dl><dt>交接锚点</dt><dd><code>' + escape(entry.id) +
      '</code></dd><dt>原会话</dt><dd><code>' + escape(entry.sourceSessionId) +
      '</code></dd></dl></details></header>' +
      '<section class="desk-cross-materials" aria-label="变动产出与关联记录">' +
      rowList('变动产出', entry.outputs) + rowList('关联文档与记录', entry.docRefs, doc) +
      rowList('未决与未验项', entry.pendingItems) + lineage +
      (!entry.outputs.length && !entry.docRefs.length && !entry.pendingItems.length ? '<p>暂无产出、文档或未决项记录。</p>' : '') +
      '</section><footer class="desk-panel-actions">' + renderSemanticButton({
        label:ui.canOpenCrossPlatformConversation ? '基于以上记录，在本宿主新开接续对话' : '复制接续提示，在本宿主新开对话',
        action:action('continue', entry.id), semantic:'primary',
      }) + (ui.canOpenCrossPlatformConversation ? renderSemanticButton({
        label:'仅复制接续提示', action:action('copy', entry.id), semantic:'subtle',
      }) : '') + '</footer></article>';
  };
  return '<section class="desk-cross-handoffs" aria-label="跨平台交接"><header class="desk-panel-title"><h3>跨平台交接</h3>' +
    (canSave ? handoffSaveButton('module') : '') + '</header>' +
    (status === 'unavailable' ? '<p role="status">交接记录暂不可读，请刷新当前视图。</p>' : '') +
    (entries.length ? entries.slice(0, 3).map(renderEntry).join('') + (entries.length > 3 ?
      '<details data-ide-details="more-cross-handoffs" data-studio-focus-disclosure><summary>查看其余 ' +
      (entries.length - 3) + ' 条交接</summary>' + entries.slice(3).map(renderEntry).join('') + '</details>' : '') :
      status === 'available' ? '<p>本模块暂无跨平台交接记录。</p>' : '') + '</section>';
}

export function handoffEditor({title, basisVersion, summary, outputs, docRefs, pendingItems, continuedFrom}, entries) {
  const text = (label, field, value, limit) => '<label>' + label + '<input name="' + field +
    '" value="' + escape(value ?? '') + '" maxlength="' + limit + '" required></label>';
  const area = (label, field, value, limit, rows = 2) => '<label>' + label + '<textarea name="' + field + '" maxlength="' +
    limit + '" rows="' + rows + '">' + escape(Array.isArray(value) ? value.join('\n') : value ?? '') + '</textarea></label>';
  return '<div class="ide-dialog desk-cross-editor">' +
    text('对话名称', 'title', title, 120) + text('依据版本（第 N 版或 vX.Y.Z）', 'basisVersion', basisVersion, 36) +
    area('交接结论（限 100 字）', 'summary', summary, 100) +
    area('产出相对路径（每行一项）', 'outputs', outputs, 8199) +
    area('关联 Markdown 相对路径（每行一项）', 'docRefs', docRefs, 8199) +
    area('未决或未验项（每行一项）', 'pendingItems', pendingItems, 807) +
    (entries.length ? '<label>接续自<select name="continuedFrom"><option value="">无前序交接</option>' +
      entries.map(entry => '<option value="' + escape(entry.id) + '"' + (entry.id === continuedFrom ? ' selected' : '') +
        '>' + escape(anchorLabel(entry)) + '</option>').join('') + '</select></label>' : '') +
    '<p role="alert" data-ide-error></p><div class="modal-actions"><button type="button" class="btn primary" data-dialog-apply>' +
    saveLabel + '</button></div></div>';
}
