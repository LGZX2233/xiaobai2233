import { businessDependencyId } from './module-ide/format.js';

const DIRECTIONS = {
  parent: { title: '所属上级', verb: '下辖', incoming: true, basis: 'business_module_presentation' },
  children: { title: '直属子模块', verb: '下辖', incoming: false, basis: 'business_module_presentation' },
  dependencies: { title: '本模块依赖', verb: '依赖', incoming: false, basis: 'business_module' },
  dependents: { title: '依赖本模块', verb: '依赖', incoming: true, basis: 'business_module' },
};
const GROUP_SIZE = 5;
const GRAPH_NODES = 40;
const GRAPH_EDGES = 80;
const escape = value => String(value ?? '').replace(/[&<>"']/g, character =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]);
const text = value => typeof value === 'string' && value.length > 0;
const entities = value => Array.isArray(value) ? value.filter(item => text(item?.id)) : [];
const order = (a, b) => a.id < b.id ? -1 : Number(a.id > b.id);
const action = (verb, id) => 'project-studio:' + verb + (id === undefined ? '' : ':' + encodeURIComponent(id));
const denied = status => status === 'denied' || status === 'forbidden';

function button(label, verb, id, style = 'text-button', attributes = '') {
  return '<button type="button" class="' + style + '"' + (attributes ? ' ' + attributes : '') +
    ' data-action="' + escape(action(verb, id)) + '">' + escape(label) + '</button>';
}

function endpoint(item, id) {
  if (!item) return { id, unknown: true };
  return { id, title: item.title ?? item.name, archived: item.archived === true || item.state === 'archived',
    unknown: item.state === 'unknown', ref: item.semanticRef ?? item.ref, presentationRef: item.presentationRef };
}

function foundTitle(item) {
  return text(item.title) ? item.title : item.id;
}

function exactRef(ref, id, type) {
  return ref?.object_id === id && ref.object_type === type &&
    [ref.project_id, ref.revision_id, ref.digest].every(text) ? ref : null;
}

function matchedPage(value, id, direction, asOf) {
  return text(id) && !denied(value?.status) && value?.source?.id === id && value.direction === direction && Array.isArray(value.items) &&
    (asOf == null || String(value.asOf) === String(asOf)) ? value : null;
}

function fallbackPeers(kind, center, moduleById, coverage) {
  const module = moduleById.get(center.id);
  if (!module) return { peers: [], state: 'unknown' };
  const modules = [...moduleById.values()];
  const directoryComplete = Array.isArray(coverage?.truncated) && !coverage.truncated.includes('businessModules');
  let ids, complete;
  switch (kind) {
    case 'parent':
      complete = module.parentId === null || text(module.parentId);
      ids = text(module.parentId) ? [module.parentId] : [];
      break;
    case 'children':
      complete = directoryComplete && modules.every(entry => entry.parentId === null || text(entry.parentId));
      ids = modules.filter(entry => entry.parentId === center.id).map(entry => entry.id);
      break;
    case 'dependencies':
      ids = Array.isArray(module.dependencies) ? module.dependencies.map(businessDependencyId) : [];
      complete = Array.isArray(module.dependencies) && ids.every(text);
      ids = ids.filter(text);
      break;
    case 'dependents':
      complete = directoryComplete && modules.every(entry => Array.isArray(entry.dependencies) &&
        entry.dependencies.every(item => text(businessDependencyId(item))));
      ids = modules.filter(entry => Array.isArray(entry.dependencies) &&
        entry.dependencies.some(item => businessDependencyId(item) === center.id)).map(entry => entry.id);
      break;
  }
  return { peers: [...new Set(ids)].map(id => endpoint(moduleById.get(id), id)), state: complete ? 'complete' : 'unknown' };
}

function groupData({ kind, center, page, request, moduleById, coverage, historical }) {
  const definition = DIRECTIONS[kind];
  const fallback = !historical && request?.status !== 'missing' && !denied(request?.status);
  const model = page ? { peers: entities(page.items).map(item => endpoint(item, item.id)),
    state: page.coverage?.state ?? 'unknown' } : fallback ? fallbackPeers(kind, center, moduleById, coverage) :
    { peers: [], state: 'unknown' };
  const edges = [...new Map(model.peers.map(peer => [peer.id, peer])).values()].sort(order).map(peer => {
    const owner = kind === 'children' || kind === 'dependents' ? peer : center;
    const field = definition.basis === 'business_module' ? 'ref' : 'presentationRef';
    const basis = exactRef(owner[field], owner.id, definition.basis);
    const historyGap = historical && (!exactRef(center[field], center.id, definition.basis) ||
      !exactRef(peer[field], peer.id, definition.basis));
    return { key: JSON.stringify([center.id, kind, peer.id]), peer, kind, basis, owner, historyGap };
  });
  return { kind, edges, state: model.state, status: request?.status, hasMore: Boolean(page?.nextCursor) };
}

function coveredGraph(groups, center, selected) {
  const peers = new Set([center.id]);
  const drawn = new Set();
  if (selected && !selected.historyGap) {
    peers.add(selected.peer.id);
    drawn.add(selected.key);
  }
  for (let index = 0; index < Math.max(0, ...groups.map(group => group.edges.length)); index++) {
    for (const group of groups) {
      const edge = group.edges[index];
      if (edge && !edge.historyGap && drawn.size < GRAPH_EDGES && (peers.has(edge.peer.id) || peers.size < GRAPH_NODES)) {
        drawn.add(edge.key);
        peers.add(edge.peer.id);
      }
    }
  }
  // A selected edge must also be readable when the diagram has reached its limit.
  const selectedOverflow = Boolean(selected && !drawn.has(selected.key));
  return { drawn, selectedOverflow };
}

function modeControls(mode, direction) {
  return '<div class="project-relations-filters"><div class="project-relations-directions" role="group" aria-label="关系方向">' +
    [['all', '全部方向'], ...Object.entries(DIRECTIONS).map(([kind, description]) => [kind, description.title])]
      .map(([kind, title]) => button(title, 'relation-direction', kind, 'project-relations-option',
        'aria-pressed="' + (kind === direction) + '"')).join('') +
    '</div><div class="project-relations-modes" role="group" aria-label="关系呈现方式">' +
    button('关系图', 'relation-view', 'graph', 'project-relations-option', 'aria-pressed="' + (mode !== 'list') + '"') +
    button('列表', 'relation-view', 'list', 'project-relations-option', 'aria-pressed="' + (mode === 'list') + '"') +
    '</div></div>';
}

function moduleControls({ byId, center, requestedId, search, searchEnabled, searchNotice }) {
  const id = center?.id || requestedId;
  const hasCenterOption = byId.has(id);
  const entries = [...byId.values()];
  const options = (id && !hasCenterOption ? [{ id, title: center?.title, archived: center?.archived,
    missing: !center }] : []).concat(entries);
  return '<div class="project-relations-locator">' + (searchEnabled ?
    '<form data-studio-form="relation-search" role="search" aria-label="查找业务模块">' +
    '<label>查找模块 <input type="search" name="search" maxlength="160" value="' + escape(search) +
    '" placeholder="按名称或模块 ID"></label><button class="btn">查找</button></form>' : '') +
    (options.length ? '<form data-studio-form="relations"><label>查看模块的关系 <select name="moduleId">' +
      options.map(item => '<option value="' + escape(item.id) + '"' + (item.id === id ? ' selected' : '') +
        '>' + escape(foundTitle(item)) + (item.title ? ' · ' + escape(item.id) : '') +
        (item.archived ? '（已归档）' : item.missing ? '（当前不可读）' : '') + '</option>').join('') +
      '</select></label><button class="btn">查看关系</button></form>' : '') + '</div>' +
    (searchNotice ? '<p class="project-relations-caption" role="status">' + escape(searchNotice) + '</p>' : '');
}

function edgeText(center, edge) {
  const { verb, incoming } = DIRECTIONS[edge.kind];
  const [from, to] = incoming ? [edge.peer, center] : [center, edge.peer];
  return foundTitle(from) + ' ' + verb + ' ' + foundTitle(to);
}

function edgeRow(center, edge, { drawn, selected, nameCounts, openCurrent }) {
  const { peer, kind, key } = edge;
  const hasTitle = text(peer.title);
  const label = hasTitle ? peer.title + ((nameCounts.get(peer.title)?.size ?? 0) > 1 ? ' · ' + peer.id : '') :
    '关联模块暂不可读';
  const link = openCurrent(peer) ? button(label, 'module', peer.id, 'project-relations-peer-title') :
    '<strong class="project-relations-peer-title">' + escape(label) + '</strong>';
  return '<li class="project-relations-edge"' + (!drawn.has(key) ? ' data-chart-extra' : '') +
    (peer.unknown ? ' data-endpoint-gap' : '') + (key === selected ? ' data-selected' : '') + '>' +
    '<div class="project-relations-peer">' + link + '<div class="project-relations-identity"><code>' + escape(peer.id) +
    '</code>' + (peer.archived ? '<span>已归档</span>' : '') + (peer.unknown && hasTitle ? '<span>部分记录暂不可读</span>' : '') +
    (edge.historyGap ? '<span>固定端点版本待核对</span>' : '') +
    '</div></div><div class="project-relations-edge-tools"><span class="project-relations-edge-kind" aria-hidden="true">' + DIRECTIONS[kind].verb +
    '</span>' + button('依据', 'relation-edge', key, 'project-relations-edge-action', 'aria-label="' +
      escape('查看关系依据，' + edgeText(center, edge)) + '" aria-controls="project-relations-inspector" aria-expanded="' +
      (key === selected) + '"') + '</div></li>';
}

function groupView(group, center, controls) {
  const { kind, edges, state, status, hasMore } = group;
  const remaining = edges.slice(GROUP_SIZE);
  const chartRemaining = remaining.filter(edge => controls.drawn.has(edge.key)).length;
  const expanded = controls.expanded.includes(kind);
  const summaryLabel = count => (expanded ? '收起其余 ' : '查看其余 ') + count + ' 条此类关系';
  const row = edge => edgeRow(center, edge, controls);
  const notes = [];
  if (status === 'loading') notes.push('正在读取此方向。');
  if (status === 'unavailable' || status === 'missing' || status === 'failed') notes.push('此方向暂不可读。');
  if (denied(status)) notes.push('此方向当前无法访问。');
  if (hasMore || state === 'partial') notes.push('当前已读取 ' + edges.length + ' 条，还有关系待读取。');
  if (state === 'unknown' && !denied(status)) notes.push(edges.length ? '当前已读取 ' + edges.length + ' 条。完整性待核对。' :
    '当前读取范围未见此类关系，完整性待核对。');
  if (!edges.length && state === 'complete') notes.push('无此类关系。');
  const chartConnected = edges.some(edge => controls.drawn.has(edge.key));
  return '<section class="project-relations-group" data-relation="' + kind + '"' +
    (edges.length ? ' data-connected' : '') + (chartConnected ? ' data-chart-connected' : '') + '>' +
    '<h3>' + DIRECTIONS[kind].title + '</h3>' +
    (edges.length ? '<ul>' + edges.slice(0, GROUP_SIZE).map(row).join('') + '</ul>' : '') +
    (remaining.length ? '<details' + (expanded ? ' open' : '') + (!chartRemaining ? ' data-chart-empty' : '') +
      '><summary data-action="' + action('relation-expand', kind) + '">' +
      (chartRemaining && chartRemaining !== remaining.length ? '<span class="project-relations-list-tail">' + summaryLabel(remaining.length) +
        '</span><span class="project-relations-chart-tail">' + summaryLabel(chartRemaining) + '</span>' : summaryLabel(remaining.length)) +
      '</summary><ul>' + remaining.map(row).join('') + '</ul></details>' : '') +
    (notes.length ? '<p class="project-relations-caption">' + notes.join(' ') + '</p>' : '') +
    (hasMore && status !== 'loading' ? button('继续读取此方向', 'relation-more', kind) :
      ['unavailable', 'missing', 'failed'].includes(status) ? button('重新读取此方向', 'relation-retry', kind) : '') +
    '</section>';
}

function inspector(center, edge, { openCurrent, readBasis, stale, historical }) {
  if (!edge) return '<div id="project-relations-inspector" hidden></div>';
  const { peer, basis, owner } = edge;
  const place = basis?.object_type === 'business_module_presentation' ? '模块目录' : '模块定义';
  const exactPeer = historical && (exactRef(peer.ref, peer.id, 'business_module') ||
    exactRef(peer.presentationRef, peer.id, 'business_module_presentation'));
  const [from, to] = DIRECTIONS[edge.kind].incoming ? [peer, center] : [center, peer];
  return '<section class="project-relations-inspector" id="project-relations-inspector" aria-labelledby="project-relations-edge-title">' +
    '<div><h3 id="project-relations-edge-title" tabindex="-1" data-atlas-focus="' + escape(edge.key) + '">' + escape(edgeText(center, edge)) + '</h3>' +
    '<div class="project-relations-identity"><code>' + escape(from.id) + '</code><span aria-label="指向">→</span><code>' + escape(to.id) + '</code></div>' +
    '<p class="project-relations-caption">' + (basis ? escape(foundTitle(owner)) + ' · ' + place +
      ' · 固定版本 <code title="' + escape(basis.digest) + '">' + escape(basis.revision_id) + '</code>' :
      '可见记录中缺少这条关系的精确来源版本。') + '</p></div>' +
    '<div class="project-relations-inspector-actions">' +
      (basis && typeof readBasis === 'function' ? readBasis(basis, foundTitle(owner) + ' · ' + place, '阅读关系依据') : '') +
      (exactPeer && typeof readBasis === 'function' ? readBasis(exactPeer, foundTitle(peer), '阅读端点固定版本') : '') +
      (openCurrent(peer) ? button(stale ? '打开当前小组' : '打开小组', 'relation-module', peer.id, 'btn') : '') +
      (!peer.unknown || openCurrent(peer) ? button('以此模块为中心', 'relation-focus', peer.id, 'btn') : '') +
    '</div></section>';
}

export function renderProjectRelations({
  modules, requestedId = '', presentation = 'auto', direction = 'all', selectedEdge = '', coverage, notice = '',
  sourceReady = false, relations = {}, directoryModules, search = '', searchEnabled = true, searchNotice = '',
  expanded = [], readBasis, asOf, stale = false, historical = false,
} = {}) {
  const moduleById = new Map(entities(modules).map(module => [module.id, module]));
  const ordered = [...moduleById.values()];
  const requested = requestedId || ordered.find(module =>
    !module.archived && (module.parentId || module.dependencies?.length))?.id ||
    ordered.find(module => !module.archived)?.id || ordered[0]?.id;
  const kinds = Object.keys(DIRECTIONS);
  const watermark = asOf ?? kinds.map(kind => matchedPage(relations[kind], requested, kind)).find(Boolean)?.asOf;
  const pages = Object.fromEntries(kinds.map(kind => [kind, matchedPage(relations[kind], requested, kind, watermark)]));
  const sources = Object.values(pages).filter(Boolean).map(page => page.source);
  const local = !historical && moduleById.get(requested);
  const unavailableScope = kinds.some(kind => denied(relations[kind]?.status));
  const blocked = unavailableScope || kinds.some(kind => relations[kind]?.status === 'missing');
  const center = sources[0] ? endpoint(sources[0], requested) : local && !blocked ? endpoint(local, requested) : null;
  const candidates = directoryModules === undefined ? ordered.filter(module =>
    !search || [module.name, module.id].some(value => String(value ?? '').toLowerCase().includes(search.toLowerCase()))) :
    entities(directoryModules);
  const byId = new Map(candidates.map(module => [module.id, endpoint(module, module.id)]));
  if (center) byId.set(center.id, center);
  if (blocked && !center) byId.delete(requested);
  const controls = moduleControls({ byId, center, requestedId, search, searchEnabled, searchNotice });
  const checking = kinds.some(kind => relations[kind]?.status === 'loading');
  const outcome = requestedId ? '<div class="project-relations-unavailable"><h2 id="project-relation-center" tabindex="-1">' +
    (checking ? '正在读取指定模块' : '指定模块暂不可读') + '</h2>' +
    '<p>请求模块 <code>' + escape(requestedId) + '</code>。' +
    (unavailableScope ? '请核对当前项目连接。' : checking ? '' : '可以返回原位置或重新读取同一模块。') + '</p>' +
    (checking || unavailableScope ? '' : button('重新读取该模块', 'relation-retry', 'all', 'btn')) + '</div>' : '<p class="project-relations-caption">' +
    (sourceReady && Array.isArray(modules) && Array.isArray(coverage?.truncated) && !coverage.truncated.includes('businessModules') ?
      '此项目尚未登记业务模块。' : '等待可读的业务模块。') + '</p>';
  if (!center) return '<div class="project-relations-view">' + notice + controls + outcome + '</div>';

  const filter = kinds.includes(direction) ? direction : 'all';
  const groups = (filter === 'all' ? kinds : [filter]).map(kind =>
    groupData({ kind, center, page: pages[kind], request: relations[kind], moduleById, coverage, historical }));
  const selected = groups.flatMap(group => group.edges).find(edge => edge.key === selectedEdge);
  const { drawn, selectedOverflow } = coveredGraph(groups, center, selected);
  const mode = presentation === 'list' || selectedOverflow || (historical && !drawn.size) ? 'list' :
    presentation === 'graph' ? 'graph' : 'auto';
  const openCurrent = peer => moduleById.has(peer.id) || (!historical && !peer.unknown && Boolean(peer.ref || peer.presentationRef));
  const names = new Map();
  const nameCandidates = [...ordered.map(module => endpoint(module, module.id)), center, ...groups.flatMap(group => group.edges.map(edge => edge.peer))];
  for (const { id, title } of nameCandidates) {
    if (!title) continue;
    if (!names.has(title)) names.set(title, new Set());
    names.get(title).add(id);
  }
  const refMatches = !sources.length || local && sources[0].ref &&
    sources[0].ref.digest === (local.semanticRef ?? local.ref)?.digest;
  const readStamp = watermark != null && /^\d+$/.test(String(watermark)) ? ' · 水位 #' + escape(watermark) : '';
  const downward = kind => groups.some(group => group.kind === kind && group.edges.some(edge => drawn.has(edge.key)));
  const chartOverflow = groups.reduce((total, group) => total + group.edges.length, 0) - drawn.size;
  return '<div class="project-relations-view" data-presentation="' + mode + '" data-direction="' + filter + '">' +
    notice + controls + modeControls(mode, filter) + '<div class="project-relations-content"><div class="project-relations-canvas">' +
    '<header class="project-relations-subject"' + (downward('parent') ? ' data-from-parent' : '') +
    (downward('children') ? ' data-to-children' : '') + '><div class="project-relations-subject-body"><p class="project-relations-caption">' +
    (stale ? '上次快照' : historical ? '固定水位' : '中心模块') + readStamp +
    '</p><h2 id="project-relation-center" tabindex="-1">' + escape(foundTitle(center)) +
    '</h2><div class="project-relations-identity"><code>' + escape(center.id) + '</code>' +
    (center.archived ? '<span>已归档</span>' : '') + (center.unknown ? '<span>部分记录暂不可读</span>' : '') + '</div>' +
    (refMatches && local?.responsibility ? '<p class="project-relations-responsibility">' + escape(local.responsibility) + '</p>' : '') +
    (openCurrent(center) ? button(stale || historical ? '打开当前模块' : '打开模块', 'module', center.id) : '') + '</div></header>' +
    groups.map(group => groupView(group, center, { drawn, selected: selected?.key, nameCounts: names, openCurrent,
      expanded: Array.isArray(expanded) ? expanded : [] })).join('') + '</div>' +
    (chartOverflow ? '<p class="project-relations-chart-overflow project-relations-caption">图中另有 ' + chartOverflow +
      ' 条已读取的关系可在列表展开。' + button('查看列表', 'relation-view', 'list') + '</p>' : '') +
    inspector(center, selected, { openCurrent, readBasis, stale: stale || historical, historical }) + '</div></div>';
}
