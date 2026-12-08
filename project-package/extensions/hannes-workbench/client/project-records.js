// Project records view (M4b): L0 project documents and L1 module contracts.
//
// The list comes from the trusted `kernel.workbench.records` service. Nothing is
// inferred: lifecycle_state and projection_state are shown separately from the
// read timestamp, missing baselines stay "未声明", and an unconfigured reader
// shows an unavailable state instead of a packaged sample.
const e = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const b = (label, action, cls = 'text-button', extra = '') => `<button type="button" class="${cls}" data-action="records:${e(action)}" ${extra}>${label}</button>`;
const section = (title, action = '') => `<div class="section-title"><h2>${title}</h2>${action}</div>`;
const empty = (title, detail = '') => `<div class="workspace-empty"><span class="empty-orbit" aria-hidden="true">○</span><h2>${e(title)}</h2>${detail ? `<p>${e(detail)}</p>` : ''}</div>`;

const KIND_LABELS = { project_architecture:'项目架构', project_requirement:'项目需求', plan:'计划', module_contract:'模块契约', execution:'执行记录' };
const SCOPE_LABELS = { project:'L0 · 项目', module:'L1 · 模块', execution:'执行业务' };
const STATE_LABELS = {
  draft:'草稿', candidate:'候选', current:'当前', superseded:'已替代', withdrawn:'已撤回',
  legacy_unclassified:'历史未分类', migration_pending:'待迁移', unknown:'未知',
  pending_sync:'待同步', stale:'已旧', incomplete:'不完整',
};
const BASELINE_LABELS = { declared:'已声明', undeclared:'未声明', stale:'待复核' };

const badge = (value, label = '') => `<span class="record-state record-${e(value)}"${label ? ` title="${e(label)}：${e(STATE_LABELS[value] ?? value)}"` : ''}>${e(STATE_LABELS[value] ?? value)}</span>`;
const when = value => { const text = String(value ?? ''); return /^\d{4}-\d{2}-\d{2}T/.test(text) ? `${text.slice(0, 16).replace('T', ' ')} UTC` : text || '未知'; };
const short = (value, length = 8) => e(String(value ?? '').slice(0, length));

export function createRecordsUI({ state, options = {}, render } = {}) {
  const ui = { projection:null, reason:null, loading:false, error:null, selected:null, body:null, bodyError:null, bodyLoading:false, request:0, snapshot:null, focusDrawer:false, restoreRecord:null };

  async function load(force = false) {
    const projectKey = state.projectKey;
    if (!projectKey || ui.loading) return;
    if (ui.projection && !force) return;
    const request = ++ui.request;
    ui.loading = true; ui.error = null; render();
    try {
      let result;
      if (state.preview) {
        if (!ui.snapshot || force) {
          const response = await fetch(new URL('./records-snapshot.json', import.meta.url));
          ui.snapshot = await response.json();
        }
        result = { status:'available', data:ui.snapshot };
      } else if (typeof options.records !== 'function') {
        result = { status:'unavailable', data:null, reason:'宿主未配置项目记录 reader' };
      } else {
        result = await options.records({ project_key:projectKey });
      }
      if (request !== ui.request) return;
      if (!result || result.status !== 'available' || !result.data) {
        ui.projection = null; ui.reason = result?.reason ?? '项目记录未接入';
      } else {
        ui.projection = result.data; ui.reason = null;
      }
    } catch (error) {
      if (request !== ui.request) return;
      ui.error = String(error?.message ?? error); ui.projection = null;
    } finally {
      if (request === ui.request) { ui.loading = false; render(); }
    }
  }

  async function readBody(id) {
    const record = ui.projection?.records?.find(item => item.id === id);
    if (!record) return;
    if (state.preview) {
      ui.body = { ...record, body:record.body ?? '预览未提供正文。', changed:false };
      ui.bodyError = null; render(); return;
    }
    if (typeof options.records !== 'function') { ui.bodyError = '宿主未配置项目记录 reader'; render(); return; }
    ui.bodyLoading = true; ui.bodyError = null; render();
    try {
      const result = await options.records({ project_key:state.projectKey, id, body:true, expected_digest:record.digest });
      if (result?.status !== 'available' || !result.data) throw new Error(result?.reason ?? '正文读取失败');
      ui.body = result.data;
    } catch (error) { ui.bodyError = String(error?.message ?? error); ui.body = null; }
    finally { ui.bodyLoading = false; render(); }
  }

  function select(id) {
    ui.selected = id; ui.body = null; ui.bodyError = null; ui.focusDrawer = true;
    const record = ui.projection?.records?.find(item => item.id === id);
    return record ? readBody(id) : render();
  }

  function closeDrawer() {
    ui.restoreRecord = ui.selected;
    ui.selected = null; ui.body = null; ui.bodyError = null; ui.focusDrawer = false;
    render();
  }

  function action(value) {
    const [key, ...rest] = String(value).split(':');
    const target = rest.join(':');
    if (key === 'select') return select(target);
    if (key === 'body') return readBody(target);
    if (key === 'back') return closeDrawer();
    if (key === 'reread') return load(true);
  }

  function keydown(event) {
    if (!ui.selected) return false;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDrawer();
      return true;
    }
    return false;
  }

  function reset() { ui.request += 1; Object.assign(ui, { projection:null, reason:null, loading:false, error:null, selected:null, body:null, bodyError:null, bodyLoading:false, focusDrawer:false, restoreRecord:null }); }

  function recordRow(record, relatedTasks) {
    const baseline = record.baseline ?? null;
    const baselineLabel = baseline ? (baseline.state === 'undeclared' ? '项目基线未声明'
      : baseline.current && baseline.based_on && baseline.current !== baseline.based_on ? `基于 ${baseline.based_on}，当前 ${baseline.current}：待复核`
      : `基于 ${baseline.based_on}`) : null;
    return `<button type="button" class="record-row" data-action="records:select:${e(record.id)}" data-record="${e(record.id)}"><span class="record-main"><strong>${e(record.title)}</strong><small>${e(record.source)}</small>${baselineLabel ? `<small class="record-baseline">${e(baselineLabel)}</small>` : ''}</span><span class="record-meta">${badge(record.lifecycle_state, '生命周期')}${badge(record.projection_state, '投影')}<small class="mono">${short(record.digest)}</small><small>${e(when(record.updated_at).slice(0, 10))}</small>${relatedTasks ? `<small>${relatedTasks} 个关联任务</small>` : ''}</span></button>`;
  }

  function group(records, related) {
    const order = ['project_architecture','project_requirement','plan','module_contract','execution'];
    return order.map(kind => {
      const list = records.filter(record => record.kind === kind);
      if (!list.length) return '';
      return `<section class="record-group" data-kind="${kind}"><h3>${e(KIND_LABELS[kind] ?? kind)} <span class="board-count">${list.length}</span></h3>${list.map(record => recordRow(record, record.module_id ? related(record.module_id) : 0)).join('')}</section>`;
    }).join('');
  }

  function coverageLine(coverage) {
    if (!coverage) return '';
    const roots = coverage.roots ?? [];
    const gaps = roots.filter(root => root.state !== 'available');
    const label = coverage.state === 'complete' ? '目录完整' : coverage.state === 'partial' ? '目录不完整' : '目录不可用';
    return `<div class="record-coverage" role="status"><strong>${label}</strong><span>${roots.length} 个目录 · ${roots.reduce((sum, root) => sum + (root.count ?? 0), 0)} 条记录</span>${gaps.length ? `<span class="record-gap">缺口：${gaps.map(root => `${e(root.label || root.kind)}（${e(root.reason ?? root.state)}）`).join('；')}</span>` : ''}</div>`;
  }

  function words() {
    return `<dl class="ws-facts record-facts">${[
      ['记录类型', KIND_LABELS[ui.projection?.records?.find(r => r.id === ui.selected)?.kind] ?? 'unknown'],
      ['范围', SCOPE_LABELS[ui.projection?.records?.find(r => r.id === ui.selected)?.scope] ?? 'unknown'],
      ['来源路径', `<code>${e(ui.selected ?? '')}</code>`],
      ['读取时间', e(when(ui.projection?.generated_at))],
    ].map(([key, value]) => `<div><dt>${key}</dt><dd>${value}</dd></div>`).join('')}</dl>`;
  }

  function revisionDiff(record) {
    const revisions = (record.revisions ?? []).filter(item => item && typeof item.body === 'string');
    if (revisions.length < 2) {
      return `<section class="record-revisions" aria-label="修订对比"><div class="record-revisions-head"><strong>修订对比</strong><span>历史修订未提供</span></div><p class="record-diff-note">当前只显示投影与正文；reader 未提供可比较的历史修订，不伪造差异。</p></section>`;
    }
    const base = revisions[0], target = revisions[revisions.length - 1];
    const rows = diffLines(base.body, target.body);
    const added = rows.filter(row => row.type === 'add').length;
    const removed = rows.filter(row => row.type === 'del').length;
    const shown = rows.slice(0, 220);
    return `<section class="record-revisions" aria-label="修订对比"><div class="record-revisions-head"><strong>修订对比</strong><span class="mono">${e(base.id ?? 'r?')} → ${e(target.id ?? '当前')}</span></div><div class="record-diff-stats"><span class="diff-add">+${added}</span><span class="diff-del">−${removed}</span><span>${rows.length} 行</span></div><div class="record-diff-lines" role="group" aria-label="行级差异">${shown.map(row => `<div class="record-diff-line ${row.type}"><i aria-hidden="true">${row.type === 'add' ? '+' : row.type === 'del' ? '−' : ' '}</i><code>${e(row.text) || ' '}</code></div>`).join('')}</div>${rows.length > shown.length ? `<p class="record-diff-note">仅显示前 ${shown.length} 行，共 ${rows.length} 行差异。</p>` : ''}</section>`;
  }

  function drawer(record) {
    return `<div class="record-drawer-backdrop"><button type="button" class="record-drawer-scrim" data-action="records:back" aria-label="关闭记录详情"></button><aside class="record-drawer" role="dialog" aria-modal="true" aria-labelledby="record-drawer-title">${detail(record)}</aside></div>`;
  }

  function detail(record) {
    const outline = (ui.body?.sections ?? record.sections ?? []);
    const bodyHtml = ui.bodyLoading
      ? '<p class="muted">正在读取正文…</p>'
      : ui.bodyError ? `<p class="branch-warning" role="status">${e(ui.bodyError)}</p>`
      : ui.body ? `${ui.body.changed ? '<p class="branch-warning" role="status">来源字节已变化；下面显示当前内容，列表数字仍是上次读取的。</p>' : ''}<div class="record-body">${renderMarkdown(ui.body.body ?? '')}</div>`
      : '<p class="muted">正文尚未读取。</p>';
    return `<div class="record-detail" data-record-detail="${e(record.id)}"><div class="record-detail-head">${b('← 返回列表', 'back', 'text-button')}<span class="eyebrow">${e(KIND_LABELS[record.kind] ?? record.kind)}</span><button type="button" class="record-drawer-close" data-action="records:back" data-record-close aria-label="关闭记录详情">×</button></div><h1 id="record-drawer-title">${e(record.title)}</h1><div class="record-detail-meta">${badge(record.lifecycle_state, '生命周期')}${badge(record.projection_state, '投影')}<span class="mono">${e(record.digest)}</span><span>读取于 ${e(when(record.read_at))}</span></div><p class="record-summary">${e(record.summary || '摘要未提供')}</p>${words()}${outline.length ? `<nav class="record-outline" aria-label="章节"><strong>章节</strong>${outline.map(item => `<a href="#${e(item.id)}">${e(item.title)}</a>`).join('')}</nav>` : ''}${revisionDiff(record)}<div class="row">${ui.body ? b('重新读取正文', `body:${record.id}`, 'btn') : b('读取正文', `body:${record.id}`, 'btn primary')}</div>${bodyHtml}</div>`;
  }

  function view() {
    if (!ui.projection) {
      const head = '<div class="page-head"><div><div class="eyebrow">PROJECT / RECORDS</div><h1>项目记录</h1><p>L0 项目文档与 L1 模块契约，分别标注生命周期与投影状态。</p></div></div>';
      if (ui.loading) return head + empty('正在读取项目记录', '列表与正文分别读取；读取完成前不显示示例数据。');
      if (ui.error) return head + empty('记录读取失败', ui.error) + `<div class="row">${b('重试读取', 'reread', 'btn')}</div>`;
      if (ui.reason) return head + `<div class="cap-collapsed" data-records="unavailable"><strong>项目记录未接入</strong><span>${e(ui.reason)}</span><button type="button" class="text-button" data-action="navigate:capabilities">查看接线状态</button></div>`;
      return head + empty('选择项目后读取', '当前没有可用的项目记录来源。');
    }
    const records = ui.projection.records ?? [];
    const related = moduleId => (state.workspace?.snapshot?.().data?.tasks ?? []).filter(task => task.module === moduleId).length;
    const projectRecords = records.filter(record => record.scope === 'project');
    const moduleRecords = records.filter(record => record.kind === 'module_contract');
    const executionRecords = records.filter(record => record.scope === 'execution');
    const head = `<div class="page-head"><div><div class="eyebrow">PROJECT / RECORDS</div><h1>项目记录</h1><p>L0 项目文档与 L1 模块契约，分别标注生命周期与投影状态。点击任一条目打开右侧详情抽屉。</p></div><div class="row">${b('重新读取', 'reread', 'btn')}</div></div>`;
    const listPage = () => {
      if (!records.length) return head + coverageLine(ui.projection.coverage) + empty('记录 source 为空', '读者未在配置目录中找到 Markdown 记录。');
      return `${head}${state.preview ? '<div class="notice" style="display:block">交互预览 · 示例记录；真实项目由宿主 reader 提供。</div>' : ''}${coverageLine(ui.projection.coverage)}<div class="record-columns"><section class="record-column" aria-label="项目 L0">${section('项目（L0）', `<span class="muted">${projectRecords.length} 条</span>`)}${group(projectRecords, related)}</section><section class="record-column" aria-label="模块 L1">${section('模块（L1）', `<span class="muted">${moduleRecords.length} 条</span>`)}${group(moduleRecords, related)}<p class="muted record-note">纳入状态需 module.describe：当前 reader 未提供，保持 unknown。</p></section></div><section class="record-executions" aria-label="执行记录">${section('执行记录', `<span class="muted">${executionRecords.length} 条</span>`)}${group(executionRecords, related)}</section>`;
    };
    if (ui.selected) {
      const record = records.find(item => item.id === ui.selected);
      if (record) return `${listPage()}${drawer(record)}`;
      ui.selected = null;
    }
    return listPage();
  }

  return { view, action, keydown, load, reset, dispose: reset, state: ui };
}

// Line-level comparison for the record drawer. Bounded: very large bodies fall
// back to a plain "old block / new block" view instead of an O(n*m) table.
export function diffLines(before, after) {
  const a = String(before ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(after ?? '').replace(/\r\n/g, '\n').split('\n');
  const n = a.length, m = b.length;
  if (n * m > 250000) {
    return [...a.map(text => ({ type:'del', text })), ...b.map(text => ({ type:'add', text }))];
  }
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const rows = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { rows.push({ type:'same', text:a[i] }); i += 1; j += 1; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { rows.push({ type:'del', text:a[i] }); i += 1; }
    else { rows.push({ type:'add', text:b[j] }); j += 1; }
  }
  while (i < n) rows.push({ type:'del', text:a[i++] });
  while (j < m) rows.push({ type:'add', text:b[j++] });
  return rows;
}

// Registered modules take their duties and status from the same source the reader opens.
const heading = /^(#{1,6})[ \t]+(.+?)\s*#*\s*$/u;
const statusHeading = /^(?:现状|当前状态|当前进展|current status|status)$/iu;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})/u;
const listItem = /^\s*(?:[-*+]|\d+[.)])\s+/u;
const separator = /^\s*(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/u;
const proseBoundary = /^\s*(?:#{1,6}\s|[|<>]|!\[)/u;
const trailingSources = /(?<=[。！？.!?])\s*\[[^\]\n]+\]\([^\s)]+\)(?:\s*·\s*\[[^\]\n]+\]\([^\s)]+\))*\s*$/u;

function moduleProse(text) {
  return text.replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/gu, (_, bold, strong) => bold ?? strong)
    .replace(/`([^`]+)`|\[([^\]\n]+)\]\([^\s)]+\)/gu, (_, code, link) => code ?? link)
    .replace(/\\([\\`*_{}[\]()#+.!-])/gu, '$1').trim();
}

export function moduleIntroduction(body) {
  const lines = String(body ?? '').split(/\r?\n/u);
  const start = lines.findIndex(line => /^#[ \t]+/u.test(line));
  if (start < 0) return '';
  const paragraph = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.trim() && !paragraph.length) continue;
    if (!line.trim() || proseBoundary.test(line) || fenceMarker.test(line) ||
        listItem.test(line) || separator.test(line)) break;
    paragraph.push(line.trim());
  }
  return moduleProse(paragraph.join(' '));
}

export function moduleStatus(body) {
  const lines = String(body ?? '').split(/\r?\n/u);
  let fence = '', section = null;
  for (const [index, line] of lines.entries()) {
    const marker = fenceMarker.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = '';
      continue;
    }
    if (marker) { fence = marker; continue; }
    const title = heading.exec(line);
    if (title) {
      const level = title[1].length;
      if (section && level <= section.level) break;
      if (level >= 2 && statusHeading.test(title[2])) section = {level, title: title[2]};
      continue;
    }
    if (!section || !line.trim() || /^\s*(?:<|!\[)/u.test(line) || separator.test(line)) continue;
    const table = /^\s*\|/u.test(line);
    const item = listItem.exec(line);
    const block = [item ? line.slice(item[0].length) : line.trim()];
    for (const next of lines.slice(index + 1)) {
      if (!next.trim() || fenceMarker.test(next) || separator.test(next)) break;
      if (table ? !/^\s*\|/u.test(next) : proseBoundary.test(next) || listItem.test(next)) break;
      block.push(next.trim());
    }
    const markdown = table ? block.map(moduleProse).join('\n') :
      (item ? '- ' : '') + moduleProse(block.join(' ').replace(trailingSources, ''));
    if (markdown.trim() && markdown !== '- ') {
      return {markdown, fragment: section.title.toLowerCase().replace(/\s+/gu, '-')};
    }
  }
  return null;
}

// The maintenance reader can open documents by their registered node id.
// Markdown destinations never become hrefs or host filesystem reads.
function maintenanceInline(text, directory, byDocument) {
  const tokens = /\x60([^\x60]+)\x60|\[([^\]\n]+)\]\(([^()\s]+)\)/g;
  let out = '', end = 0;
  for (const match of text.matchAll(tokens)) {
    out += e(text.slice(end, match.index));
    end = match.index + match[0].length;
    if (match[1] !== undefined) {
      out += '<code>' + e(match[1]) + '</code>';
      continue;
    }
    const [path, fragment] = match[3].split('#', 2);
    const id = byDocument.get(directory + path.replace(/^\.\//, ''));
    out += id ? '<button type="button" class="desk-document-link" data-action="module-ide:ide:maintenance-document:' +
      e(encodeURIComponent(id)) + '"' + (fragment ? ' data-document-fragment="' + e(fragment) + '"' : '') + '>' + e(match[2]) + '</button>' :
      '<span title="' + e(match[3]) + '">' + e(match[2]) + '</span>';
  }
  return out + e(text.slice(end));
}

export function renderMarkdown(body, maintenance) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  const byDocument = new Map(maintenance?.nodes.map(row => [row.document, row.id]));
  const directory = maintenance?.document.replace(/[^/]*$/, '');
  const inline = maintenance ? text => maintenanceInline(text, directory, byDocument) : e;
  const cells = line => line.trim().slice(1, -1).split(/(?<!\\)\|/).map(cell => cell.trim().replace(/\\\|/g, '|'));
  const out = []; let paragraph = [], list = [], code = null, sectionIndex = 0, skippedTitle = false;
  const flushParagraph = () => { if (paragraph.length) { out.push(`<p>${paragraph.join('<br>')}</p>`); paragraph = []; } };
  const flushList = () => { if (list.length) { out.push(`<ul>${list.map(item => `<li>${inline(item)}</li>`).join('')}</ul>`); list = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (code !== null) {
      if (/^\s*```/.test(line)) { out.push(`<pre class="record-code">${e(code.join('\n'))}</pre>`); code = null; }
      else code.push(line);
      continue;
    }
    if (/^\s*```/.test(line)) { flushParagraph(); flushList(); code = []; continue; }
    if (maintenance) {
      const anchor = /^\s*<a id="([^"<>]+)"><\/a>\s*$/.exec(line);
      if (anchor) {
        flushParagraph(); flushList();
        out.push('<span tabindex="-1" data-document-anchor="' + e(anchor[1]) + '"></span>');
        continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|(?:\s*:?-{3,}:?\s*\|)+\s*$/.test(lines[i + 1] ?? '')) {
        flushParagraph(); flushList();
        const header = cells(line);
        const rows = [];
        i++;
        while (/^\s*\|.*\|\s*$/.test(lines[i + 1] ?? '')) {
          const row = cells(lines[++i]);
          rows.push('<tr>' + row.map(value => '<td>' + inline(value) + '</td>').join('') + '</tr>');
        }
        out.push('<div class="desk-document-table"><table><thead><tr>' + header.map(value => '<th scope="col">' + inline(value) +
          '</th>').join('') + '</tr></thead><tbody>' + rows.join('') + '</tbody></table></div>');
        continue;
      }
    }
    if (/^#{1,3}\s+/.test(line)) {
      flushParagraph(); flushList();
      const level = line.match(/^#+/)[0].length;
      const title = line.replace(/^#{1,3}\s+/, '');
      if (level === 1 && !skippedTitle) skippedTitle = true;
      else if (level === 1) out.push(`<h2>${e(title)}</h2>`);
      else { sectionIndex += 1; out.push(`<h${level + 1} id="section-${sectionIndex}"${maintenance ? ' tabindex="-1" data-document-anchor="' + e(title.trim().toLowerCase().replace(/\s+/g, '-')) + '"' : ''}>${e(title)}</h${level + 1}>`); }
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) { flushParagraph(); list.push(line.replace(/^\s*[-*]\s+/, '')); continue; }
    if (!line.trim()) { flushParagraph(); flushList(); continue; }
    flushList(); paragraph.push(inline(line));
  }
  if (code !== null) out.push(`<pre class="record-code">${e(code.join('\n'))}</pre>`);
  flushParagraph(); flushList();
  return out.join('\n');
}

export { KIND_LABELS, SCOPE_LABELS, STATE_LABELS, BASELINE_LABELS };
