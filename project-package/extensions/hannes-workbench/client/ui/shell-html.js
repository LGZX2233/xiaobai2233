import { STATES } from './status.js';
export const esc = (value) =>
  String(value ?? '—').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export const badge = (value) =>
  '<span class="tag ' +
  (['passed', 'completed', 'applied', 'ready', 'approved', 'current'].includes(value)
    ? 'good'
    : ['failed', 'rejected', 'stale'].includes(value)
      ? 'bad'
      : ['unknown', 'pending', 'incomplete', 'cancel_pending', 'superseded'].includes(value)
        ? 'warn'
        : '') +
  '">' +
  esc(STATES[value] ?? value) +
  '</span>';
export const btn = (label, action, extra = '') =>
  '<button type="button" data-action="' + action + '" ' + extra + '>' + label + '</button>';
export const facts = (entries) =>
  '<dl class="facts">' +
  entries.map(([k, v]) => '<div><dt>' + esc(k) + '</dt><dd>' + v + '</dd></div>').join('') +
  '</dl>';
export const tabs = (items, selected, action) =>
  '<div class="segmented" role="tablist">' +
  items
    .map(
      ([id, label]) =>
        '<button type="button" role="tab" aria-selected="' +
        (selected === id) +
        '" data-action="' +
        action +
        ':' +
        id +
        '">' +
        label +
        '</button>',
    )
    .join('') +
  '</div>';
export const table = (heads, rows) =>
  '<div class="table-wrap"><table><thead><tr>' +
  heads.map((x) => '<th>' + x + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows.map((row) => '<tr>' + row.map((x) => '<td>' + x + '</td>').join('') + '</tr>').join('') +
  '</tbody></table></div>';
export const empty = (title, detail, action = '') =>
  '<div class="empty"><h2>' + title + '</h2><p>' + detail + '</p>' + action + '</div>';
export const pill = (text, action, active = false) =>
  btn(text, action, 'class="' + (active ? 'active' : '') + '"');
export const refKey = (ref) =>
  '' + ref.project_id + '/' + ref.object_type + '/' + ref.object_id + '@' + ref.revision_id + '';
