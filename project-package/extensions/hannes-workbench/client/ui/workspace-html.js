import { STATUS } from './status.js';
const e = (value) =>
  String(value ?? '—').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
const b = (label, action, cls = 'text-button', extra = '') =>
  '<button type="button" class="' +
  cls +
  '" data-action="ws:' +
  e(action) +
  '" ' +
  extra +
  '>' +
  label +
  '</button>';
const tag = (value) =>
  '<span class="status-dot status-' + e(value) + '">' + e(STATUS[value] ?? value) + '</span>';
const section = (title, action = '') =>
  '<div class="section-title"><h2>' + title + '</h2>' + action + '</div>';
const empty = (title, detail = '') =>
  '<div class="workspace-empty"><span class="empty-orbit" aria-hidden="true">○' +
  '</span><h2>' +
  title +
  '</h2>' +
  (detail ? '<p>' + e(detail) + '</p>' : '') +
  '</div>';
const table = (heads, rows) =>
  '<div class="table-wrap"><table><thead><tr>' +
  heads.map((x) => '<th>' + x + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows.map((row) => '<tr>' + row.map((x) => '<td>' + x + '</td>').join('') + '</tr>').join('') +
  '</tbody></table></div>';
const tabs = (items, selected, label = '详情分区') =>
  '<div class="segmented nested-tabs" role="tablist" aria-label="' +
  e(label) +
  '">' +
  items
    .map(([id, title]) => b(title, 'tab:' + id, '', 'role="tab" aria-selected="' + (id === selected) + '"'))
    .join('') +
  '</div>';
const head = (eyebrow, title, sub = '', actions = '') =>
  '<div class="page-head"><div><div class="eyebrow">' +
  eyebrow +
  '</div><h1>' +
  e(title) +
  '</h1>' +
  (sub ? '<p>' + e(sub) + '</p>' : '') +
  '</div><div class="row">' +
  actions +
  '</div></div>';
const detailRows = (rows) =>
  '<dl class="ws-facts">' +
  rows.map(([k, v]) => '<div><dt>' + e(k) + '</dt><dd>' + e(v) + '</dd></div>').join('') +
  '</dl>';
export const wsHTML = { e, b, tag, section, empty, table, tabs, head, detailRows };
