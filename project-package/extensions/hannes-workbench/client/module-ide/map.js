import { encode, escape, list, modulePath, sameRef } from './format.js';
import { businessDependencyIndex } from './data.js';
import { cleanBusinessTitle } from './vm.js';
import { selectVersionImpact } from './versions.js';
import { bindArchitectureOverview, dependencyDiagram, hierarchyDiagram, maintenanceTitle, renderHome, requirementRows } from './home.js';
import { bindProductSpotlight, homeMapShowsProduct, productProgressState, renderProductProgress } from './product-progress.js';
import { renderModuleLanes } from './execution.js';

const bindings = new WeakMap();
const relationBindings = new WeakMap();
const routeCache = new WeakMap();
const nodeWidth = 240;
const nodeHeight = 136;
const rowGap = nodeHeight + 30;
const inset = 28;
const domainHeader = 43;
const domainGap = 84;
const domainWidth = nodeWidth + inset * 2;
const spotlightHint = '悬停或聚焦模块，查看上下游依赖 · Shift + Enter 固定';

// Continuity records expose name; directory pages expose the presentation title.
const mapModuleName = row => cleanBusinessTitle(row.name || row.title, '未命名模块');

function businessIndex(ui) {
  const index = ui.data.moduleIndex(), projection = ui.data.projection?.();
  const truncated = projection?.coverage?.truncated;
  const coverageUnknown = !Array.isArray(projection?.businessModules) ||
    (!Array.isArray(truncated) && typeof truncated !== 'boolean');
  return { ...index, relations: index.relations ?? businessDependencyIndex(index.rows, projection?.portableProject), coverageUnknown };
}

// Dependencies point from the module providing an input to the module consuming it.
export function edgesOf(modules) {
  const all = list(modules?.rows ?? modules).filter(mod => mod?.id);
  const rows = all.filter(mod => !mod.archived);
  const ids = new Set(rows.map(mod => mod.id));
  const relations = modules?.relations ?? businessDependencyIndex(all, modules?.portableProject);
  return rows.flatMap(mod => [
    mod.parentId && ids.has(mod.parentId) && mod.parentId !== mod.id
      ? { from: mod.parentId, to: mod.id, kind: 'parent', label: '归属' } : null,
    ...[...relations.byConsumer.get(mod.id).values()].filter(edge => ids.has(edge.from)),
  ].filter(Boolean));
}

function bounds(nodes, extra = {}) {
  const left = Math.min(...nodes.map(node => node.x)) - (extra.x ?? inset);
  const top = Math.min(...nodes.map(node => node.y)) - (extra.top ?? inset);
  const right = Math.max(...nodes.map(node => node.x + node.w)) + (extra.x ?? inset);
  const bottom = Math.max(...nodes.map(node => node.y + node.h)) + (extra.bottom ?? inset);
  return { x: left, y: top, w: right - left, h: bottom - top };
}

function layoutRootBranches(tree, columns, titleFor, singleTrack) {
  const [root, ...members] = tree.nodes;
  root.h = 94;
  root.y = 8;
  const rootDomain = { ...tree, nodes: [root] };
  const branches = [];
  for (const node of members) {
    if (node.depth === 1) {
      branches.push({ id: node.id, tone: branches.length % 3, label: titleFor(node.module), nodes: [] });
    }
    const branch = branches.at(-1);
    node.tone = branch.tone;
    branch.nodes.push(node);
  }

  const memberColumnGap = 62;
  const branchLayouts = branches.map(branch => {
    const levels = new Map();
    for (const node of branch.nodes) {
      if (!levels.has(node.depth)) levels.set(node.depth, []);
      levels.get(node.depth).push(node);
    }
    const layers = [...levels.keys()].sort((a, b) => a - b).map(depth => levels.get(depth));
    const tracks = !singleTrack && layers.some(layer => layer.length >= 5) ? 2 : 1;
    const width = tracks * nodeWidth + (tracks - 1) * memberColumnGap + 2 * inset;
    return { layers, tracks, width };
  });
  let branchTop = root.y + root.h + 24;
  let widest = 0;
  for (let start = 0; start < branchLayouts.length; start += columns) {
    let left = 0, nextTop = branchTop;
    for (const { layers, tracks, width } of branchLayouts.slice(start, start + columns)) {
      let top = branchTop + domainHeader;
      for (const layer of layers) {
        for (let index = 0; index < layer.length; index++) {
          const node = layer[index];
          const position = index % tracks;
          node.x = left + inset + (layer.length === 1 ? (width - 2 * inset - nodeWidth) / 2 :
            position * (nodeWidth + memberColumnGap));
          node.y = top + Math.floor(index / tracks) * rowGap;
        }
        top += Math.ceil(layer.length / tracks) * rowGap;
      }
      left += width + domainGap;
      nextTop = Math.max(nextTop, top + inset);
    }
    widest = Math.max(widest, left - domainGap);
    branchTop = nextTop;
  }
  root.x = (widest - nodeWidth) / 2;
  return [{ ...rootDomain, root: true }, ...branches];
}

export function layoutModules(moduleIndex, { saved = {}, columns = 3, titleFor = mapModuleName, singleTrack = false } = {}) {
  const rows = list(moduleIndex?.rows ?? moduleIndex).filter(mod => mod?.id && !mod.archived);
  const ids = new Set(rows.map(mod => mod.id));
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.parentId)) children.set(row.parentId, []);
    children.get(row.parentId).push(row);
  }
  const placed = new Set();
  let domains = [];
  for (const root of [...rows.filter(row => !ids.has(row.parentId)), ...rows]) {
    if (placed.has(root.id)) continue;
    const domain = { id: root.id, tone: domains.length % 3, label: titleFor(root), nodes: [] };
    const stack = [{ module: root, depth: 0 }];
    while (stack.length) {
      const { module, depth } = stack.pop();
      if (placed.has(module.id)) continue;
      placed.add(module.id);
      domain.nodes.push({ id: module.id, module, tone: domain.tone, depth, w: nodeWidth, h: nodeHeight });
      for (const child of [...(children.get(module.id) ?? [])].reverse()) {
        stack.push({ module: child, depth: depth + 1 });
      }
    }
    domains.push(domain);
  }
  const columnLimit = Math.max(1, columns);
  // Keep small trees and disconnected records in their established arrangement.
  const root = domains[0]?.nodes[0]?.module;
  if (domains.length === 1 && !root.parentId && (children.get(root.id)?.length ?? 0) > 1) {
    domains = layoutRootBranches(domains[0], columnLimit, titleFor, singleTrack);
  } else {
    const slots = Array(columnLimit).fill(0);
    for (const domain of domains) {
      const column = slots.indexOf(Math.min(...slots));
      for (const [index, node] of domain.nodes.entries()) {
        node.x = column * (domainWidth + domainGap) + inset;
        node.y = slots[column] + domainHeader + index * rowGap;
      }
      slots[column] += domainHeader + (domain.nodes.length - 1) * rowGap + nodeHeight + inset + 38;
    }
  }
  const nodes = domains.flatMap(domain => domain.nodes);
  for (const node of nodes) {
    const position = Object.hasOwn(saved, node.id) ? saved[node.id] : null;
    if (Number.isFinite(position?.x)) node.x = position.x;
    if (Number.isFinite(position?.y)) node.y = position.y;
  }
  return { nodes, domains, byId: new Map(nodes.map(node => [node.id, node])) };
}

export function fitToView(nodes, width, height) {
  if (!nodes.length || width <= 0 || height <= 0) return { x: 0, y: 0, zoom: 1 };
  const { x, y, w, h } = bounds(nodes, { x: inset + 12, top: domainHeader + 11, bottom: inset + 12 });
  const zoom = Math.min(1, width / w, height / h);
  return { x: (width - w * zoom) / 2 - x * zoom, y: (height - h * zoom) / 2 - y * zoom, zoom };
}

export function readingView(nodes, width, height) {
  const whole = fitToView(nodes, width, height);
  if (whole.zoom >= .9) return whole;
  const top = nodes.reduce((first, node) => node.depth < first.depth ? node : first);
  return { x: (width - top.w) / 2 - top.x, y: domainHeader + 8 - top.y, zoom: 1 };
}

function distance(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1]);
}

function mix(a, b, t) {
  return a.map((n, i) => n + (b[i] - n) * t);
}

function curvePoint([a, b, c, d], t) {
  const u = 1 - t;
  return a.map((n, i) => u ** 3 * n + 3 * u * u * t * b[i] + 3 * u * t * t * c[i] + t ** 3 * d[i]);
}

// A route is a series of straight segments or cubic Béziers. Its samples are
// also used to place the caption on the actual path after a card is moved.
function pathGeometry(segments) {
  const samples = [segments[0][0]];
  const commands = ['M' + samples[0].join(',')];
  for (const segment of segments) {
    const end = segment.at(-1);
    const length = segment.slice(1).reduce((sum, p, i) => sum + distance(segment[i], p), 0);
    const steps = Math.min(512, Math.max(1, Math.ceil(length / 9)));
    for (let i = 1; i <= steps; i++) {
      samples.push(segment.length === 2 ? mix(segment[0], end, i / steps) : curvePoint(segment, i / steps));
    }
    commands.push((segment.length === 2 ? 'L' : 'C') + segment.slice(1).map(p => p.join(',')).join(' '));
  }
  return { path: commands.join(' '), samples };
}

function roundedRoute(vertices) {
  const points = vertices.filter((p, i) => !i || distance(p, vertices[i - 1]) > .01);
  const turns = points.filter((p, i) => {
    if (!i || i === points.length - 1) return true;
    const a = points[i - 1], b = points[i + 1];
    return !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1]));
  });
  let last = turns[0];
  const segments = [];
  for (let i = 1; i < turns.length - 1; i++) {
    const a = turns[i - 1], corner = turns[i], b = turns[i + 1];
    const radius = Math.min(34, distance(a, corner) / 2, distance(corner, b) / 2);
    const start = mix(corner, a, radius / distance(a, corner));
    const end = mix(corner, b, radius / distance(corner, b));
    segments.push([last, start], [start, mix(start, corner, .55), mix(end, corner, .55), end]);
    last = end;
  }
  segments.push([last, turns.at(-1)]);
  return pathGeometry(segments);
}

function overlaps(a, b, pad = 0) {
  return a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad;
}

function labelBox(samples, width, layout, occupied, tracks) {
  // A label may sit in a domain or in a gutter, but cannot straddle its border.
  let best = null, bestScore = Infinity;
  for (let i = 1; i < samples.length - 1; i++) {
    const p = samples[i], next = samples[i + 1];
    const box = { x: p[0] - width / 2, y: p[1] - 9, w: width, h: 18 };
    if (layout.nodes.some(node => overlaps(box, node, 4)) || occupied.some(other => overlaps(box, other, 5))) continue;
    if (layout.frames.some(frame => overlaps(box, frame, 4) && !(box.x > frame.x + 5 && box.y > frame.y + 5 &&
        box.x + width < frame.x + frame.w - 5 && box.y + box.h < frame.y + frame.h - 5))) continue;
    if (layout.frames.some(frame => overlaps(box, { x: frame.x, y: frame.y, w: frame.w, h: domainHeader - 7 }))) continue;
    const slope = Math.abs(next[1] - p[1]) / Math.max(1, distance(p, next));
    const crossesTrack = tracks.some(t => t.left < box.x + box.w + 4 && t.right > box.x - 4 &&
      t.y > box.y - 5 && t.y < box.y + box.h + 5);
    const score = Math.abs(i / (samples.length - 1) - .5) + .12 * slope + (crossesTrack ? 2 : 0);
    if (score < bestScore) { best = box; bestScore = score; }
  }
  return best;
}

function edgeRoute(edge, layout, occupied, tracks) {
  const from = layout.byId.get(edge.from), to = layout.byId.get(edge.to);
  const dependency = edge.kind === 'dependency';
  const lane = edge.reciprocal ? 16 * (Math.sign(to.x - from.x) || Math.sign(to.y - from.y)) : 0;
  const others = layout.nodes.filter(node => node !== from && node !== to);
  let winner = null, bestCost = Infinity;
  function consider(geometry, cost) {
    if (cost >= bestCost) return;
    if (geometry.samples.some(([x, y]) => others.some(n => x > n.x - 4 && x < n.x + n.w + 4 && y > n.y - 4 && y < n.y + n.h + 4))) return;
    if ([from, to].some(n => geometry.samples.some(([x, y]) =>
      x > n.x + .5 && x < n.x + n.w - .5 && y > n.y + .5 && y < n.y + n.h - .5))) return;
    const box = dependency ? labelBox(geometry.samples, edge.labelWidth, layout, occupied, tracks) : null;
    const crossesLabel = occupied.some(label => geometry.samples.some(([x, y]) =>
      x > label.x - 3 && x < label.x + label.w + 3 && y > label.y - 3 && y < label.y + label.h + 3));
    const score = cost + (dependency && !box ? 100000 : 0) + (crossesLabel ? 1500 : 0);
    if (score >= bestCost) return;
    winner = { path: geometry.path, box, samples: geometry.samples, crossesLabel };
    bestCost = score;
  }
  if (from === to) {
    for (const side of [1, -1]) {
      const x = from.x + (side > 0 ? from.w : 0);
      const top = from.y + from.h * .26, bottom = from.y + from.h * .74;
      const outside = x + side * 46;
      consider(roundedRoute([[x, top], [outside, top], [outside, bottom], [x, bottom]]), 100);
    }
    return winner;
  }
  const compactRoot = layout.domains[0].root && layout.domains[0].nodes[0];
  if (!dependency && from === compactRoot && to.depth === 1 && to.y > from.y + from.h) {
    const a = [from.x + from.w / 2, from.y + from.h];
    const b = [to.x + to.w / 2, to.y];
    const middle = (a[1] + b[1]) / 2;
    consider(roundedRoute([a, [a[0], middle], [b[0], middle], b]), distance(a, b));
    if (winner) return winner;
  }
  if (Math.abs(to.x - from.x) < from.w / 2 && (to.y >= from.y + from.h || from.y >= to.y + to.h)) {
    const sign = Math.sign(to.y - from.y);
    const port = dependency ? from.w * (edge.reciprocal && sign < 0 ? .37 : .66) : 21;
    const a = [from.x + port, from.y + (sign > 0 ? from.h : 0)];
    const b = [to.x + port, to.y + (sign < 0 ? to.h : 0)];
    const middle = (a[1] + b[1]) / 2;
    consider(roundedRoute([a, [a[0], middle], [b[0], middle], b]), distance(a, b));
    if (winner && !winner.crossesLabel && (!dependency || winner.box)) return winner;
  }
  if (Math.abs(to.x - from.x) > from.w + 12) {
    const sign = Math.sign(to.x - from.x), shift = Math.sign(to.y - from.y) * 14;
    const a = [from.x + (sign > 0 ? from.w : 0), from.y + from.h / 2 + shift + lane];
    const b = [to.x + (sign < 0 ? to.w : 0), to.y + to.h / 2 - shift + lane];
    const middle = (a[0] + b[0]) / 2 + lane;
    consider(roundedRoute([a, [middle, a[1]], [middle, b[1]], b]), distance(a, b));
    if (winner?.box && !winner.crossesLabel) return winner;
  }

  // Route longer edges through clear channels between rows. Reserve a channel
  // where two cross-domain dependencies would otherwise lie on the same line.
  const routingNodes = compactRoot && from !== compactRoot && to !== compactRoot ? layout.nodes.slice(1) : layout.nodes;
  const levels = [...new Set(routingNodes.flatMap(n => [n.y - 12, n.y - 26, n.y + n.h + 12, n.y + n.h + 26]))];
  for (const fromSide of [-1, 1]) for (const toSide of [-1, 1]) {
    const a = [from.x + (fromSide > 0 ? from.w : 0), from.y + from.h / 2 + lane];
    const b = [to.x + (toSide > 0 ? to.w : 0), to.y + to.h / 2 + lane];
    const start = [a[0] + fromSide * 20, a[1]], end = [b[0] + toSide * 20, b[1]];
    for (const y of levels) {
      const left = Math.min(start[0], end[0]), right = Math.max(start[0], end[0]);
      if ([from, to, ...others].some(n => y > n.y - 5 && y < n.y + n.h + 5 && left < n.x + n.w && n.x < right)) continue;
      const shared = tracks.some(track => Math.abs(track.y - y) < 10 && track.left < right && left < track.right);
      const cost = 40 + Math.abs(start[1] - y) + right - left + Math.abs(end[1] - y) + (shared ? 110 : 0);
      if (cost >= bestCost) continue;
      const geometry = roundedRoute([a, start, [start[0], y], [end[0], y], end, b]);
      consider(geometry, cost);
    }
    // A hierarchy rail down the inside of a domain joins non-adjacent children.
    if (from.x === to.x && fromSide === toSide) {
      consider(roundedRoute([a, start, end, b]), 40 + distance(start, end));
    }
  }
  return winner;
}

function routeEdges(data, edges, layout) {
  // Repainting a busy workspace should only solve routes again when its geometry changes.
  const key = JSON.stringify([layout.domains.map(domain => domain.nodes.map(node => [node.id, node.x, node.y, node.w, node.h])),
    edges.map(edge => [edge.from, edge.to, edge.kind, edge.label, edge.hasHardDependency])]);
  const cache = routeCache.get(data) ?? new Map();
  const cached = cache.get(key);
  if (cached) return edges.map((edge, i) => ({ ...edge, ...cached[i] }));
  layout.frames = layout.domains.filter(domain => !domain.root).map(domain => bounds(domain.nodes, { top: domainHeader }));
  const occupied = [], tracks = [];
  const directions = new Set(edges.filter(edge => edge.kind === 'dependency').map(edge => JSON.stringify([edge.from, edge.to])));
  const paintOrder = [...edges.keys()];
  const documentary = paintOrder.filter(i => edges[i].hasHardDependency === false);
  // Place persistent captions first. Repeated source captions appear on individual edges only on demand.
  const routeOrder = documentary.length > 1
    ? [...paintOrder.filter(i => edges[i].hasHardDependency !== false), ...documentary] : paintOrder;
  const geometry = [];
  for (const index of routeOrder) {
    const edge = edges[index];
    const text = [...String(edge.label)];
    const label = text.length > 7 ? text.slice(0, 7).join('') + '…' : text.join('');
    const labelWidth = 14 + [...label].length * 10.5;
    const reciprocal = edge.kind === 'dependency' && edge.to !== edge.from && directions.has(JSON.stringify([edge.to, edge.from]));
    const route = edgeRoute({ ...edge, labelWidth, reciprocal }, layout, occupied, tracks);
    if (route?.box) occupied.push(route.box);
    if (route && edge.kind === 'dependency' && !route.box) {
      route.box = labelBox(route.samples, labelWidth, layout, [], tracks);
      if (!route.box) {
        const point = route.samples.find(([x, y]) =>
          layout.nodes.every(node => !overlaps({ x:x - labelWidth / 2, y:y - 9, w:labelWidth, h:18 }, node, 3)));
        if (point) route.box = { x:point[0] - labelWidth / 2, y:point[1] - 9 };
      }
    }
    if (route && edge.kind === 'dependency') {
      const points = route.samples;
      let start = 0;
      for (let i = 1; i <= points.length; i++) {
        if (i < points.length && Math.abs(points[i][1] - points[start][1]) < 1) continue;
        const [a, b] = [points[start], points[i - 1]];
        if (Math.abs(a[0] - b[0]) > 45) tracks.push({ left:Math.min(a[0], b[0]), right:Math.max(a[0], b[0]), y:a[1] });
        start = i;
      }
    }
    geometry[index] = { displayLabel: label, labelWidth, route: route && { path: route.path, box: route.box } };
  }
  if (cache.size >= 4) cache.delete(cache.keys().next().value);
  cache.set(key, geometry);
  routeCache.set(data, cache);
  return edges.map((edge, i) => ({ ...edge, ...geometry[i] }));
}

function edgeMarkup(edge, nameFor, edgeAction, kind) {
  const { route, displayLabel, labelWidth } = edge;
  const box = route?.box;
  const dependency = edge.kind === 'dependency';
  const label = dependency ? `查看依据，${nameFor(edge.to)}依赖${nameFor(edge.from)} · ${edge.label}` : edge.label;
  const witness = dependency ? `${nameFor(edge.from)} → ${nameFor(edge.to)} · ${edge.label}` : edge.label;
  const control = dependency ? `role="button" tabindex="0"${kind === 'business' ? ' aria-haspopup="dialog"' : ''} aria-label="${escape(label)}"
    data-action="${escape(edgeAction(edge.to, edge.from))}"` : 'aria-hidden="true"';
  return `<g data-graph-edge="${edge.kind}" data-from="${escape(edge.from)}" data-to="${escape(edge.to)}" ${control} ${edge.hasHardDependency === false ? 'data-graph-documentary' : ''} ${route ? '' : 'visibility="hidden"'}>
    <title>${escape(witness)}</title>
    <path class="desk-graph-line" d="${route?.path ?? ''}" ${edge.kind === 'dependency' ? `pathLength="100" marker-end="url(#desk-module-arrow-${kind})"` : ''}/>
    ${dependency ? `<path class="desk-graph-hit" d="${route?.path ?? ''}"/>
      <g class="desk-graph-verb" ${box ? '' : 'visibility="hidden"'} transform="translate(${box?.x ?? 0},${box?.y ?? 0})">
        <rect width="${labelWidth}" height="18"/>
        <text text-anchor="middle" x="${labelWidth / 2}" y="12.5">${escape(displayLabel)}</text>
      </g>` : ''}
  </g>`;
}

function businessCardState(ui, node) {
  const { module } = node;
  const works = ui.data.worksOfModule(node.id);
  const active = works.filter(work => work.disposition === 'open');
  const head = module.semanticRef ?? module.ref;
  const stale = active.some(work => ui.data.workVersion(work).changed && !selectVersionImpact(ui.data, work)?.decision);
  const olderModule = active.some(work => work.moduleRef && head &&
    work.moduleRef.object_id === head.object_id && !sameRef(work.moduleRef, head));
  const waiting = active.some(work => {
    const outcome = ui.data.workOutcome(work);
    return outcome.reviewable || outcome.formal?.phase === 'approval_pending';
  });
  const status = stale || olderModule ? 'stale' : waiting ? 'decision' : active.length ? 'active' : 'idle';
  const statusLabel = {stale:'有待处理变更',decision:'等待确认',active:'正常推进',idle:'空闲'}[status];
  return { status, statusLabel, workLabel: `${active.length} 项工作` };
}

const responsibilityOf = module => module.responsibility || module.goal || '';

function nodeMarkup(node, title, {status, statusLabel, workLabel}, counts, action, kind) {
  const responsibility = responsibilityOf(node.module);
  const metrics = [workLabel, `上游 ${counts.incoming}`, `下游 ${counts.outgoing}`].filter(Boolean).join(' · ');
  return `<button type="button" class="desk-graph-node" data-canvas-card="${escape(node.id)}" data-overview-module="${escape(node.id)}" data-node-status="${status}" data-domain-tone="${node.tone}"
    title="${escape(title)} · Shift + Enter 固定关系" aria-keyshortcuts="Shift+Enter" aria-describedby="desk-map-spotlight-${kind}"
    style="left:${node.x}px;top:${node.y}px;width:${node.w}px;height:${node.h}px" data-canvas-module="${escape(node.id)}" data-action="${escape(action)}" aria-label="${escape(kind === 'registered' ? title : '进入' + title)}">
      <span class="desk-node-title"><strong title="${escape(title)}">${escape(title)}</strong><small class="desk-node-code" title="${escape(node.id)}">${escape(node.id)}</small><small data-node-direction></small></span>
      <span class="desk-node-summary" title="${escape(responsibility)}">${escape(responsibilityPreview(responsibility) || '职责待补充')}</span>
      <span class="desk-node-metrics" title="${escape(statusLabel + ' · ' + metrics)}"><span data-node-version-status>${escape(statusLabel)}</span> · ${escape(metrics)}</span>
  </button>`;
}

function domainMarkup(domain, cardFor) {
  if (domain.root) {
    const [root] = domain.nodes;
    return `<div data-overview-member="${escape(root.id)}" data-graph-root>${cardFor(root)}</div>`;
  }
  const frame = bounds(domain.nodes, { top: domainHeader });
  const [head, ...members] = domain.nodes;
  return `<section class="desk-graph-lane" data-overview-group="${escape(domain.id)}" data-domain-tone="${domain.tone}">
    <h3 class="desk-graph-lane-title" style="left:${frame.x + 12}px;top:${frame.y + 8}px;max-width:${frame.w - 24}px" title="${escape(domain.label)}">${escape(domain.label)}</h3>
    ${responsibilityOf(head.module) ? `<p class="desk-overview-duty ide-visually-hidden">${escape(responsibilityOf(head.module))}</p>` : ''}
    <div class="desk-graph-domain" data-canvas-domain="${escape(domain.id)}"
      style="left:${frame.x}px;top:${frame.y}px;width:${frame.w}px;height:${frame.h}px"></div>
    ${cardFor(head)}
    ${members.map(node => `<div data-overview-member="${escape(node.id)}">${cardFor(node)}</div>`).join('')}
  </section>`;
}

export function businessMapTitles(index, rows) {
  const names = new Set(), duplicates = new Set();
  for (const row of rows) {
    const name = mapModuleName(row);
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const labels = new Map(rows.map(row => [row.id, duplicates.has(mapModuleName(row)) ?
    modulePath(row, index.byId).map(mapModuleName).join(' › ') : mapModuleName(row)]));
  const counts = new Map();
  for (const label of labels.values()) counts.set(label, (counts.get(label) ?? 0) + 1);
  return row => {
    const label = labels.get(row.id);
    return counts.get(label) > 1 ? label + ' · ' + row.id : label;
  };
}

function businessRelations(index, rows, edges, hasDirectory) {
  const byId = new Map(rows.map(row => [row.id, row]));
  const visibleEdges = edges.filter(edge => edge.kind === 'dependency');
  const incoming = new Map(), outgoing = new Map();
  for (const edge of visibleEdges) {
    if (!incoming.has(edge.to)) incoming.set(edge.to, new Map());
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, new Map());
    incoming.get(edge.to).set(edge.from, edge.label);
    outgoing.get(edge.from).set(edge.to, edge.label);
  }
  const defaultModule = rows.find(row => incoming.has(row.id) && outgoing.has(row.id)) ??
    byId.get(visibleEdges[0]?.to) ?? rows[0];
  const titleFor = businessMapTitles(index, rows);
  const incompleteDependencies = rows.some(row => !Array.isArray(row.dependencies));
  const unmappedDependencies = rows.some(row => index.relations.unresolved.has(row.id));
  const incompleteHierarchy = index.truncated || index.coverageUnknown || rows.some(row => row.parentId === undefined);

  function detail(module, inModule = false) {
    const inEdges = incoming.get(module.id);
    const outEdges = outgoing.get(module.id);
    const providers = [...(inEdges?.keys() ?? [])].map(id => byId.get(id));
    const consumers = [...(outEdges?.keys() ?? [])].map(id => byId.get(id));
    const partial = index.truncated || index.coverageUnknown || incompleteDependencies || unmappedDependencies;
    const unresolvedSource = index.relations.unresolved.has(module.id);
    const missingTarget = [...index.relations.byConsumer.get(module.id).keys()].some(id => !byId.has(id));
    const missingParent = module.parentId && !byId.has(module.parentId);
    const note = [
      index.truncated && '模块或关系只读到一部分，更多上下游与子模块待核对。',
      !index.truncated && index.coverageUnknown && '模块目录的读取范围待核对。',
      !index.truncated && incompleteDependencies && '部分模块的依赖清单未读，上下游按已知关系显示。',
      !index.truncated && !index.coverageUnknown && incompleteHierarchy && '部分模块的上级未读，子模块按当前可见归属显示。',
      missingTarget && '有已登记依赖的模块未在当前图中显示。',
      unresolvedSource && '有资料记载的依赖未能对应到唯一的模块。',
      missingParent && '此模块的上级不在当前图中。',
    ].filter(Boolean).join(' ');
    const nodeAttributes = row => inModule
      ? `data-action="module-ide:ide:open-module:${encode(row.id)}"`
      : `data-business-map-module="${escape(row.id)}"`;
    const readRelations = (...ids) => 'module-ide:ide:business-map-relations:' + encodeURIComponent(JSON.stringify(ids));
    const topology = dependencyDiagram(module, providers, consumers, {
      titleFor, nodeAttributes, hook:'data-business-topology', providerFirst:true, showExtraEdges:true, inlineEvidence:inModule,
      leftLabel:'提供依据的上游', rightLabel:'使用本模块的下游',
      emptySide:partial || missingTarget || index.archived ? '当前未显示' : '无',
      empty:partial || missingTarget ? '当前读取范围未显示直接依赖。' : '没有登记直接依赖，也没有其他已显示模块直接依赖它。',
      edgeAction:(consumer, provider) => readRelations(consumer.id, provider.id),
      edgeCaption:(consumer, provider) => outgoing.get(provider.id)?.get(consumer.id),
    });
    if (inModule) return `<section class="desk-module-relations" aria-label="模块上下游">
      <h2>模块上下游</h2>${topology}${note ? `<p class="desk-module-empty">${note}</p>` : ''}</section>`;
    return `<div class="desk-business-relationships">
      <header class="desk-business-relation-header">
        <h3 tabindex="-1" data-business-relation-title>${escape(titleFor(module))}</h3>
        <div><button type="button" class="desk-text-button" data-action="module-ide:ide:open-module:${encodeURIComponent(module.id)}">打开模块</button>
        ${hasDirectory ? `<button type="button" class="desk-text-button" data-action="${readRelations(module.id)}">查看项目库关系</button>` : ''}</div>
      </header>
      ${note ? `<p class="desk-business-relation-scope" data-business-relation-coverage="partial">${note}</p>` : ''}
      ${hierarchyDiagram(rows, module, { titleFor, nodeAttributes, hook: 'data-business-hierarchy', heading: '模块层级',
        showParent: true, parentKnown: row => row.parentId !== undefined, childrenComplete: !incompleteHierarchy })}
      <div class="desk-diagram-caption"><h3>直接依赖</h3>${providers.length || consumers.length ? '<small>箭头从提供方指向使用方，选中连线可查依据。</small>' : ''}</div>
      ${topology}
    </div>`;
  }
  return { byId, defaultModule, detail, titleFor };
}

export function businessModuleRelations(ui, module) {
  const index = businessIndex(ui);
  const rows = index.rows.filter(row => !row.archived || row.id === module.id);
  if (!rows.some(row => row.id === module.id)) return '';
  return businessRelations(index, rows, edgesOf(index), !!ui.ctx.readDirectory).detail(module, true);
}

function relationState(ui, scope = ui.data.scope()) {
  const current = ui.state.businessMapRelation;
  return scope && current?.projectId === scope.projectId && current.storeId === scope.storeId ? current : null;
}

// Parent IDs determine the branches. A closed parent cycle has no root, even if a
// descendant happens to appear first in the projection.
function businessCoverage(ui, index, rows) {
  const projection = ui.data.projection();
  const truncated = projection?.coverage?.truncated;
  const notes = [
    index.truncated && '模块目录只读到一部分。',
    !index.truncated && index.coverageUnknown && '模块目录的读取范围待核对。',
    rows.some(row => row.parentId === undefined || row.parentId && !index.byId.has(row.parentId)) && '部分上级归属尚未显示。',
    rows.some(row => !Array.isArray(row.dependencies) || index.relations.unresolved.has(row.id) ||
      [...index.relations.byConsumer.get(row.id).keys()].some(id => !index.byId.has(id))) && '部分依赖或依赖端点尚未显示。',
    (!Array.isArray(projection?.works) || truncated === true ||
      list(truncated).some(field => field === 'works' || field === 'project_work')) && '工作目录只读到一部分。',
  ].filter(Boolean);
  return notes.length ? `<p class="desk-map-coverage" role="status">${notes.join(' ')}</p>` : '';
}

function renderBusinessRelations(ui, relations) {
  const saved = relationState(ui);
  const selected = relations.byId.get(saved?.id) ?? relations.defaultModule;
  return `<details class="desk-business-relations" data-business-map-relations${saved?.open ? ' open' : ''}>
    <summary>查看模块关系</summary>
    <button type="button" class="desk-text-button" data-overview-return${saved?.originId && saved?.open ? '' : ' hidden'}>返回整体架构</button>
    <label class="desk-business-map-picker">选择模块 <select data-business-map-picker>${[...relations.byId.values()].map(row =>
      `<option value="${escape(row.id)}"${row === selected ? ' selected' : ''}>${escape(relations.titleFor(row))}</option>`).join('')}</select></label>
    <div data-business-map-detail>${relations.detail(selected)}</div>
  </details>`;
}

function renderModuleCanvas(ui, {layout, edges, titleFor, kind, selected, controls, actionFor, edgeAction, cardState}) {
  const registered = kind === 'registered';
  const offsetX = Math.max(0, inset - Math.min(...layout.nodes.map(node => node.x)));
  const offsetY = Math.max(0, (layout.domains[0].root ? 8 : domainHeader) - Math.min(...layout.nodes.map(node => node.y)));
  for (const node of layout.nodes) { node.x += offsetX; node.y += offsetY; }
  const routes = routeEdges(ui.data, edges, layout);
  const counts = new Map(layout.nodes.map(node => [node.id, {incoming:0, outgoing:0}]));
  for (const edge of edges.filter(edge => edge.kind === 'dependency')) {
    counts.get(edge.from).outgoing++;
    counts.get(edge.to).incoming++;
  }
  const frame = bounds(layout.nodes, { x: inset + 8, top: domainHeader + 8, bottom: inset + 8 });
  const width = frame.w + frame.x + 10;
  const height = frame.h + frame.y + 10;
  const cardFor = node => nodeMarkup(node, titleFor(node.module), cardState(node), counts.get(node.id), actionFor(node.id), kind);
  return `<div class="desk-module-map" data-architecture-overview="${kind}">
    <div class="desk-module-map-tools desk-overview-index">
      <div class="desk-map-locate">
        <label>定位模块 <select data-graph-locate ${registered ? 'data-registered-module-picker' : ''}>
          <option value="">选择模块</option>${layout.nodes.map(({module}) =>
            `<option value="${escape(module.id)}"${module.id === selected ? ' selected' : ''}>${escape(titleFor(module))}</option>`).join('')}
        </select></label>
        <button type="button" class="desk-text-button" data-graph-relations ${registered
          ? `data-registered-module-open aria-controls="desk-registered-module-detail" aria-expanded="${Boolean(selected)}"` : ''}${selected ? '' : ' disabled'}>查看关系</button>
      </div>
      <div class="desk-map-zoom" role="group" aria-label="架构图缩放">
        <button type="button" class="desk-icon-button" data-graph-zoom="out" aria-label="缩小">−</button>
        <output data-graph-scale aria-label="当前缩放">100%</output>
        <button type="button" class="desk-icon-button" data-graph-zoom="in" aria-label="放大">＋</button>
        <button type="button" class="desk-text-button" data-graph-zoom="reset" aria-label="适合视窗">全图</button>
      </div>
      ${controls}
    </div>
    ${edges.some(edge => edge.kind === 'dependency') ? `<p class="desk-map-legend" data-graph-legend="dependency">提供方 → 使用方${edges.some(edge => edge.portableDeclarations?.length) ? ' · 含工程清单记录' : ''}</p>` : ''}
    <p class="desk-spotlight-line" id="desk-map-spotlight-${kind}" data-map-spotlight-line>${spotlightHint}</p>
    <div class="desk-graph" data-arch-canvas data-map-kind="${kind}" ${layout.nodes.length > 10 ? 'data-dense-map' : ''} tabindex="0" role="region" aria-label="模块架构画布">
      <div data-graph-size style="width:${width}px;height:${height}px">
        <div data-graph-viewport style="width:${width}px;height:${height}px">
          <svg class="desk-graph-edges" role="group" aria-label="模块连线与依据" width="100%" height="100%">
            <defs><marker id="desk-module-arrow-${kind}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M0,1 L10,5 L0,9Z"/></marker></defs>
            ${routes.map(edge => edgeMarkup(edge, id => titleFor(layout.byId.get(id).module), edgeAction, kind)).join('')}
          </svg>
          ${layout.domains.map(domain => domainMarkup(domain, cardFor)).join('')}
        </div>
      </div>
    </div>
  </div>`;
}

const businessEdgeAction = (to, from) => 'module-ide:ide:business-map-edge:' + encode(JSON.stringify([to, from]));

export function renderProjectGraph(ui, product = productProgressState(ui)) {
  const index = businessIndex(ui);
  const progress = homeMapShowsProduct(ui, product);
  const layout = layoutModules(index, { saved: ui.personal?.layoutFor?.('arch') });
  const rows = layout.nodes.map(node => node.module);
  const edges = edgesOf(index);
  const clauses = requirementRows(ui.data.requirement(), rows);
  const relations = businessRelations(index, rows, edges, !!ui.ctx.readDirectory);
  const local = rows.length ? renderBusinessRelations(ui, relations) : '';
  const empty = index.truncated || index.coverageUnknown
    ? '业务模块目录部分读取，当前范围没有可绘制的模块。' : index.archived ? '当前项目的业务模块均已归档。' :
      '还没有业务模块。创建模块后，可在这里查看职责、上下游和进行中的工作。';
  const create = ui.capability('save-business-module') && ui.data.requirement()?.ref
    ? '<button type="button" class="desk-text-button" data-action="module-ide:ide:studio:edit-module:">＋ 新建模块</button>' : '';
  const viewChoice = `<div class="desk-map-views" role="group" aria-label="项目图视角">${[
    ['modules', '模块分工'], ['progress', '产品进展'],
  ].map(([view, title]) => `<button type="button" class="desk-text-button"
    data-action="module-ide:ide:home-map:${view}" data-home-map="${view}" aria-pressed="${progress === (view === 'progress')}">${title}</button>`).join('')}</div>`;
  const canvas = rows.length ? renderModuleCanvas(ui, {
    layout, edges, titleFor:relations.titleFor, kind:'business', controls:create, edgeAction:businessEdgeAction,
    actionFor:id => 'module-ide:ide:open-module:' + encode(id), cardState:node => businessCardState(ui, node),
  }) : `<p class="desk-graph-empty">${empty}</p>${create}`;
  return `<section class="desk-architecture" aria-label="模块架构">
    <header class="desk-canvas-toolbar"><h2>模块架构 <small>已显示 ${rows.length} 个未归档模块</small></h2>${viewChoice}</header>
    ${businessCoverage(ui, index, rows)}${canvas}${local}
    ${progress ? `<header class="desk-canvas-toolbar"><h2>产品进展</h2></header>${renderProductProgress(ui, clauses, product)}` : ''}
  </section>`;
}

const boundRegisteredArchitecture = new WeakSet();
const registeredModuleAction = id => 'module-ide:ide:registered-module:' + encode(id);
const registeredDocumentAction = id => 'module-ide:ide:maintenance-document:' + encode(id);
const registeredEdgeAction = (consumer, provider) => 'module-ide:ide:registered-edge:' + encode(JSON.stringify([consumer, provider]));

export function registeredCatalogModel(architecture) {
  const nodes = list(architecture?.nodes);
  if (architecture?.schema !== 'project-architecture/1' || !nodes.length) return null;

  const byId = new Map(nodes.map(node => [node.id, node]));
  const children = new Map(nodes.map(node => [node.id, []]));
  const providers = new Map(nodes.map(node => [node.id, []]));
  const consumers = new Map(nodes.map(node => [node.id, []]));
  const roots = [];
  const names = new Map();
  let edgeCount = 0;
  for (const node of nodes) {
    const name = maintenanceTitle(node);
    names.set(name, (names.get(name) ?? 0) + 1);
    if (children.has(node.parentId)) children.get(node.parentId).push(node);
    else roots.push(node);
    for (const provider of new Set(list(node.dependencies))) {
      if (!byId.has(provider)) continue;
      providers.get(node.id).push(byId.get(provider));
      consumers.get(provider).push(node);
      edgeCount += 1;
    }
  }
  const titleFor = node => {
    const title = maintenanceTitle(node);
    return names.get(title) > 1 ? title + '（' + node.id + '）' : title;
  };
  const groupCount = roots.length === 1 ? children.get(roots[0].id).length : roots.length;
  return { nodes, byId, children, providers, consumers, roots, titleFor, edgeCount, groupCount };
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function responsibilityPreview(text) {
  return text && sentences.segment(text).containing(0)?.segment.trim();
}

function registeredSelectionScope(ui, architecture) {
  const { projectId, storeId } = ui.data.scope?.() ?? {};
  return projectId && storeId
    ? JSON.stringify([projectId, storeId, architecture.version, architecture.source?.sha256 ?? null])
    : null;
}

function registeredTopology(module, model, nodeAttributes, inlineEvidence = false) {
  const { providers, consumers, titleFor } = model;
  return dependencyDiagram(module, providers.get(module.id), consumers.get(module.id), {
    titleFor, nodeAttributes, hook: 'data-registered-topology', providerFirst: true, showExtraEdges: true,
    leftLabel: '提供资料的上游', rightLabel: '使用资料的下游',
    edgePopup: false, inlineEvidence,
    edgeAction: (consumer, provider) => escape(registeredEdgeAction(consumer.id, provider.id)),
  });
}

export function registeredModuleRelations(architecture, module) {
  const model = registeredCatalogModel(architecture);
  const nodeAttributes = node => `data-action="${escape(registeredModuleAction(node.id))}"`;
  return registeredTopology(module, model, nodeAttributes, true);
}

function renderRegisteredModuleDetail(module, model) {
  const { nodes, titleFor } = model;
  const nodeAttributes = node => `data-registered-module-focus="${escape(node.id)}"`;
  return `<div class="desk-business-relationships">
    <header class="desk-business-relation-header">
      <h3 data-registered-module-title tabindex="-1">${escape(titleFor(module))}</h3>
      <div>
        <button type="button" class="desk-text-button" data-action="${escape(registeredDocumentAction(module.id))}">阅读模块原件</button>
        <button type="button" class="desk-text-button" data-registered-module-close>收起关系</button>
      </div>
    </header>
    ${module.responsibility ? `<p class="desk-registered-role">${escape(module.responsibility)}</p>` : ''}
    <p class="desk-business-relation-scope"><code>${escape(module.document)}</code>${module.documentVersion && module.documentVersion !== 'unknown'
      ? ` · 文档版本 ${escape(module.documentVersion)}` : ''}</p>
    ${hierarchyDiagram(nodes, module, { titleFor, nodeAttributes, hook: 'data-registered-hierarchy', heading: '模块归属', showParent: true })}
    <div class="desk-diagram-caption"><h3>直接依赖</h3><small>提供方 → 使用方，选择连线可查资料依据。</small></div>
    ${registeredTopology(module, model, nodeAttributes)}
  </div>`;
}

export function renderRegisteredArchitecture(ui, architecture, workCount = () => null) {
  const model = registeredCatalogModel(architecture);
  if (!model) return '';
  const scope = registeredSelectionScope(ui, architecture);
  const selection = ui.state.registeredArchitectureFocus;
  const selected = scope && selection?.scope === scope ? model.byId.get(selection.id) : null;
  return `<section class="desk-architecture desk-registered-architecture" data-registered-architecture aria-labelledby="desk-registered-architecture-title">
    <header class="desk-canvas-toolbar">
      <h2 id="desk-registered-architecture-title" tabindex="-1">项目资料架构</h2>
      <small>${model.groupCount ? model.groupCount + ' 个职责组 · ' : ''}${model.nodes.length} 个模块 · ${model.edgeCount} 条资料依赖</small>
    </header>
    ${renderModuleCanvas(ui, {
      layout:layoutModules(model.nodes, {titleFor:model.titleFor, singleTrack:true}),
      edges:model.nodes.flatMap(node => model.providers.get(node.id).map(provider =>
        ({from:provider.id, to:node.id, kind:'dependency', label:'资料依赖'}))),
      titleFor:model.titleFor, kind:'registered', selected:selected?.id, actionFor:registeredModuleAction, edgeAction:registeredEdgeAction,
      cardState:({module}) => {
        const count = workCount(module);
        return {status:count > 0 ? 'active' : 'idle', statusLabel:'已登记', workLabel:count === null ? '' : count + ' 项工作'};
      },
      controls:ui.hasProjectImport?.() ? '<button type="button" class="desk-text-button desk-registered-import" data-action="module-ide:ide:project-import">导入为可办工作模块</button>' : '',
    })}
    <div class="desk-business-relations desk-registered-relations" id="desk-registered-module-detail" data-registered-module-detail${selected ? '' : ' hidden'}>${selected ? renderRegisteredModuleDetail(selected, model) : ''}</div>
    <p class="desk-registered-source">资料目录 ${escape(architecture.version)}${architecture.source?.path
      ? ` · <code>${escape(architecture.source.path)}</code>` : ''}</p>
  </section>`;
}

function bindRegisteredArchitecture(ui, section) {
  if (!section || boundRegisteredArchitecture.has(section)) return;
  const architecture = ui.data.workspace?.()?.projectArchitecture;
  const model = registeredCatalogModel(architecture);
  if (!model) return;
  const scope = registeredSelectionScope(ui, architecture);
  const picker = section.querySelector('[data-registered-module-picker]');
  const open = section.querySelector('[data-registered-module-open]');
  const detail = section.querySelector('[data-registered-module-detail]');
  boundRegisteredArchitecture.add(section);
  const locate = id => {
    const module = model.byId.get(id);
    if (!module) return;
    if (scope) ui.state.registeredArchitectureFocus = { id, scope };
    picker.value = id;
    bindings.get(section.querySelector('[data-arch-canvas]'))?.locate(id);
    open.disabled = false;
    open.setAttribute('aria-expanded', 'true');
    detail.innerHTML = renderRegisteredModuleDetail(module, model);
    detail.hidden = false;
    detail.querySelector('[data-registered-module-title]')?.focus();
  };
  picker.addEventListener('change', () => { open.disabled = !model.byId.has(picker.value); });
  open.addEventListener('click', () => locate(picker.value));
  detail.addEventListener('click', event => {
    const next = event.target.closest('[data-registered-module-focus]');
    if (next) return locate(next.dataset.registeredModuleFocus);
    if (!event.target.closest('[data-registered-module-close]')) return;
    if (scope) ui.state.registeredArchitectureFocus = null;
    detail.hidden = true;
    detail.replaceChildren();
    open.setAttribute('aria-expanded', 'false');
    picker.focus();
  });
}

export function renderModules(ui) {
  const focus = ui.state.focus ?? {};
  if (focus.level === 'work') return ui.renderWork();
  if (focus.level === 'module') return renderModuleWorkspace(ui, focus.id);
  return renderHome(ui);
}

export function renderModuleWorkspace(ui, moduleId) {
  return renderModuleLanes(ui, moduleId);
}

export function bindAfterRender(ui, root) {
  bindArchitectureOverview(root);
  bindRegisteredArchitecture(ui, root?.querySelector?.('[data-registered-architecture]'));
  bindProductSpotlight(root?.querySelector?.('[data-home-product]'));
  const panel = root?.querySelector?.('[data-business-map-relations]');
  if (panel && !relationBindings.has(panel)) {
    const index = businessIndex(ui);
    relationBindings.set(panel, bindBusinessRelations(ui, panel, businessRelations(index,
      index.rows.filter(row => !row.archived), edgesOf(index), !!ui.ctx.readDirectory)));
  }
  for (const graph of root?.querySelectorAll?.('[data-arch-canvas]') ?? []) {
    if (!bindings.has(graph)) bindModuleCanvas(ui, graph, relationBindings.get(panel));
  }
}

function bindModuleCanvas(ui, graph, openBusinessRelations) {
  const map = graph.parentElement;
  const canvas = graph.closest('.desk-project-canvas') ?? map;
  const registered = graph.dataset.mapKind === 'registered';
  const cameraKey = registered ? 'registered-arch-camera' : 'arch-camera';
  const viewport = graph.querySelector('[data-graph-viewport]');
  const size = graph.querySelector('[data-graph-size]');
  const width = parseFloat(viewport.style.width);
  const height = parseFloat(viewport.style.height);
  const picker = map.querySelector('[data-graph-locate]');
  const relations = map.querySelector('[data-graph-relations]');
  const readout = map.querySelector('[data-map-spotlight-line]');
  const cards = new Map([...graph.querySelectorAll('[data-canvas-card]')].map(el => [el.dataset.canvasCard, el]));
  const edges = [...graph.querySelectorAll('[data-graph-edge]')];
  const stored = ui.personal?.layoutFor?.(cameraKey);
  let mode = stored?.mode ?? 'reading';
  let scale = 1;
  let pinned = null, active = null, activeEdge = null;
  if (!registered && cards.has(stored?.locatedId)) picker.value = stored.locatedId;
  relations.disabled = !cards.has(picker.value);
  const located = () => cards.get(picker.value);
  const subject = target => target?.closest?.(registered ? '[data-canvas-card]' : '[data-canvas-card],[data-canvas-modules]');
  const localSubject = target => {
    const element = subject(target);
    return element?.dataset.canvasCard && !graph.contains(element) ? null : element;
  };
  function remember() {
    ui.personal?.setLayoutFor?.(cameraKey, {mode, zoom:scale, locatedId:picker.value || null});
  }
  function zoom(value, reset = false) {
    const previous = scale;
    const x = (graph.scrollLeft + graph.clientWidth / 2) / previous;
    const y = (graph.scrollTop + graph.clientHeight / 2) / previous;
    scale = Math.min(2, Math.max(.08, value));
    size.style.width = width * scale + 'px';
    size.style.height = height * scale + 'px';
    viewport.style.transform = `scale(${scale})`;
    map.querySelector('[data-graph-scale]').textContent = Math.round(scale * 100) + '%';
    graph.scrollLeft = reset ? 0 : x * scale - graph.clientWidth / 2;
    graph.scrollTop = reset ? 0 : y * scale - graph.clientHeight / 2;
  }
  function fit() {
    const widthScale = (graph.clientWidth - 8) / width;
    if (widthScale <= 0) return;
    if (mode === 'fit') zoom(Math.min(1, widthScale, (graph.clientHeight - 8) / height), true);
    else if (mode === 'reading') {
      zoom(widthScale >= .72 ? Math.min(1, widthScale) : 1, true);
      const rootCard = registered && widthScale < .72 && graph.querySelector('[data-graph-root] [data-canvas-card]');
      if (rootCard) graph.scrollLeft = rootCard.offsetLeft + rootCard.offsetWidth / 2 + 8 - graph.clientWidth / 2;
    }
  }
  function locate(id) {
    const card = cards.get(id);
    if (!card) return false;
    picker.value = id;
    relations.disabled = false;
    mode = 'manual';
    if (scale < .85) zoom(1);
    graph.scrollLeft = (parseFloat(card.style.left) + (parseFloat(card.style.width) || nodeWidth) / 2) * scale + 8 - graph.clientWidth / 2;
    graph.scrollTop = (parseFloat(card.style.top) + (parseFloat(card.style.height) || nodeHeight) / 2) * scale + 8 - graph.clientHeight / 2;
    spotlight(card);
    remember();
    return true;
  }
  function spotlight(target, edge = null) {
    if (target === active && edge === activeEdge) return;
    active = target;
    activeEdge = edge;
    const moduleId = target?.dataset.canvasCard;
    const matched = new Set(moduleId ? [moduleId] : JSON.parse(target?.dataset.canvasModules ?? '[]'));
    const upstream = new Set(), downstream = new Set();
    for (const line of edges) {
      const { from, to, graphEdge } = line.dataset;
      const related = matched.has(to) || matched.has(from);
      let highlight = related ? 'hit' : 'dim';
      if (moduleId && graphEdge === 'dependency' && related) {
        highlight = to === moduleId ? 'upstream' : 'downstream';
        if (to === moduleId) upstream.add(from);
        if (from === moduleId) downstream.add(to);
      }
      line.dataset.spotlight = matched.size ? highlight : '';
    }
    for (const [id, card] of cards) {
      const direction = upstream.has(id) ? 'upstream' : downstream.has(id) ? 'downstream' : '';
      card.dataset.spotlight = matched.size ? matched.has(id) ? 'self' : direction || 'dim' : '';
      card.querySelector('[data-node-direction]').textContent = upstream.has(id) && downstream.has(id)
        ? '双向' : direction === 'upstream' ? '提供方' : direction === 'downstream' ? '使用方' : '';
    }
    const title = target?.querySelector?.('.desk-node-title strong')?.textContent;
    const summary = moduleId ? `「${title}」 · ${upstream.size} 个上游 · ${downstream.size} 个下游${pinned === target ? ' · 已固定' : ''}` :
      matched.size ? `这项需求关联 ${[...matched].filter(id => cards.has(id)).length} 个已读模块` : spotlightHint;
    readout.textContent = edge?.getAttribute('aria-label') ?? summary;
    readout.title = readout.textContent;
  }
  function pin(target) {
    if (pinned?.hasAttribute('data-canvas-modules')) pinned.setAttribute('aria-pressed', 'false');
    pinned = pinned === target ? null : target;
    if (pinned?.hasAttribute('data-canvas-modules')) pinned.setAttribute('aria-pressed', 'true');
    active = undefined;
    spotlight(pinned ?? located());
  }
  bindings.set(graph, { locate, spotlight });
  if (mode === 'manual' && Number.isFinite(stored?.zoom)) zoom(stored.zoom, true);
  else fit();
  if (located()) locate(picker.value);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(() => {
      if (!graph.isConnected) observer.disconnect();
      else fit();
    });
    observer.observe(graph);
  }
  picker.addEventListener('change', () => {
    if (locate(picker.value)) graph.scrollIntoView({block:'nearest', inline:'nearest'});
    else {
      relations.disabled = true;
      spotlight(pinned);
      remember();
    }
  });
  if (!registered) relations.addEventListener('click', () => openBusinessRelations?.(picker.value));
  const spotlightFor = (target, edge) => spotlight(localSubject(target) ?? pinned ?? located(), edge);
  const edgeOf = target => {
    const edge = target?.closest?.('[data-graph-edge="dependency"]');
    return edge && graph.contains(edge) ? edge : null;
  };
  canvas.addEventListener('pointerover', event => {
    if (event.pointerType !== 'touch') spotlightFor(event.target, edgeOf(event.target));
  });
  canvas.addEventListener('pointerout', event => {
    if (event.pointerType !== 'touch') spotlightFor(event.relatedTarget, edgeOf(event.relatedTarget));
  });
  canvas.addEventListener('focusin', event => {
    const edge = edgeOf(event.target);
    spotlightFor(event.target, edge);
    if (edge?.matches(':focus-visible')) {
      const path = edge.querySelector('.desk-graph-line');
      const point = path?.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM());
      const frame = graph.getBoundingClientRect();
      if (point && (point.x < frame.left || point.x > frame.right || point.y < frame.top || point.y > frame.bottom)) {
        graph.scrollLeft += point.x - frame.left - frame.width / 2;
        graph.scrollTop += point.y - frame.top - frame.height / 2;
      }
    }
  });
  canvas.addEventListener('focusout', event => spotlightFor(event.relatedTarget, edgeOf(event.relatedTarget)));
  graph.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    mode = 'manual';
    zoom(scale * Math.exp(-event.deltaY * .0018));
    remember();
  }, {passive:false});
  canvas.addEventListener('click', event => {
    const target = localSubject(event.target);
    if (target?.hasAttribute('data-canvas-modules')) pin(target);
  });
  map.addEventListener('click', event => {
    const action = event.target.closest('[data-graph-zoom]')?.dataset.graphZoom;
    if (action === 'reset') { mode = 'fit'; fit(); }
    else if (action) { mode = 'manual'; zoom(scale * (action === 'in' ? 1.2 : 1 / 1.2)); }
    else return;
    remember();
  });
  let pan;
  graph.addEventListener('pointerdown', event => {
    if (event.pointerType !== 'mouse' || event.button !== 0 || localSubject(event.target) || edgeOf(event.target)) return;
    pan = {id:event.pointerId, x:event.clientX, y:event.clientY, left:graph.scrollLeft, top:graph.scrollTop};
  });
  graph.addEventListener('pointermove', event => {
    if (pan?.id !== event.pointerId) return;
    const dx = event.clientX - pan.x, dy = event.clientY - pan.y;
    if (!pan.active && Math.hypot(dx, dy) < 6) return;
    if (!pan.active) graph.setPointerCapture?.(event.pointerId);
    pan.active = true;
    graph.dataset.dragging = 'true';
    graph.scrollLeft = pan.left - dx;
    graph.scrollTop = pan.top - dy;
  });
  function finishPan(event) {
    if (pan?.id !== event.pointerId) return;
    pan = null;
    graph.dataset.dragging = 'false';
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) graph.addEventListener(type, finishPan);
  graph.addEventListener('pointerleave', event => { if (!pan?.active) finishPan(event); });
  graph.addEventListener('click', event => {
    const card = localSubject(event.target);
    if (!event.shiftKey || !card) return;
    event.preventDefault();
    event.stopPropagation();
    pin(card);
  }, {capture:true});
  canvas.addEventListener('keydown', event => {
    const target = localSubject(event.target);
    if (event.key === 'Escape' && pinned && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      pin(pinned);
    } else if (event.key === 'Enter' && event.shiftKey && target?.dataset.canvasCard) {
      event.preventDefault();
      if (!event.repeat) pin(target);
    }
  });
}

function bindBusinessRelations(ui, panel, relations) {
  if (!panel) return null;
  const picker = panel.querySelector('[data-business-map-picker]');
  const detail = panel.querySelector('[data-business-map-detail]');
  const back = panel.querySelector('[data-overview-return]');
  const overview = panel.parentElement?.querySelector?.('[data-architecture-overview="business"]');
  const scope = ui.data.scope();
  let originId = relationState(ui, scope)?.originId ?? null;
  function current() {
    const active = ui.data.scope();
    return panel.isConnected && !!scope && active?.projectId === scope.projectId && active.storeId === scope.storeId &&
      active.asOf === scope.asOf;
  }
  function remember() {
    if (!panel.open) originId = null;
    if (back) back.hidden = !originId;
    if (current()) ui.state.businessMapRelation = { ...scope, id: picker.value, open: panel.open, originId };
  }
  function returnToOverview() {
    if (!originId || !current()) return;
    const controls = [...(overview?.querySelectorAll('[data-overview-module]') ?? [])];
    const trigger = controls.find(button => button.dataset.overviewModule === originId) ?? controls[0];
    panel.open = false;
    remember();
    if (trigger) {
      for (let item = trigger.parentElement; item && item !== overview; item = item.parentElement) {
        if (item.tagName === 'DETAILS') item.open = true;
      }
      trigger.focus();
    }
  }
  back?.addEventListener('click', returnToOverview);
  panel.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !originId) return;
    event.preventDefault();
    event.stopPropagation();
    returnToOverview();
  });
  function select(id, moveFocus) {
    const module = relations.byId.get(id);
    if (!module || !current()) return;
    if (detail.querySelector('[data-business-topology] [data-topology-center]')?.dataset.topologyCenter !== id) {
      detail.innerHTML = relations.detail(module);
    }
    picker.value = id;
    panel.open = true;
    remember();
    if (moveFocus) detail.querySelector('[data-business-relation-title]')?.focus();
  }
  panel.addEventListener('toggle', remember);
  picker.addEventListener('change', () => select(picker.value, false));
  detail.addEventListener('click', event => {
    const target = event.target.closest('[data-business-map-module]');
    if (target) select(target.dataset.businessMapModule, true);
  });
  return id => { originId = id; select(id, true); };
}

export function illuminate(target) {
  if (!target) return;
  target.classList?.add('desk-reference-focus');
  setTimeout(() => target.classList?.remove('desk-reference-focus'), 700);
}

export function revealCanvasReference(root, reference) {
  if (!root || !reference) return false;
  const kind = reference.kind ?? reference.object_type ?? '';
  const id = reference.id ?? reference.object_id;
  const refs = [
    ['sample', reference.sampleId ?? (/sample/i.test(kind) ? id : null)],
    ['work', reference.workId ?? (/work_item|project_work|^work$/i.test(kind) ? id : null)],
    ['requirement', /requirement|clause/i.test(kind) ? id : null],
    ['branch', /branch|attempt/i.test(kind) ? id : null],
    ['revision', reference.revision_id ?? (/version|revision/i.test(kind) ? id : null)],
  ];
  for (const [type, value] of refs) {
    if (!value) continue;
    const key = 'canvas' + type[0].toUpperCase() + type.slice(1);
    const target = [...root.querySelectorAll(`[data-canvas-${type}]`)].find(element => element.dataset[key] === value ||
      (type === 'branch' && element.dataset.branchMatches && JSON.parse(element.dataset.branchMatches).includes(value)));
    if (!target) continue;
    if (type === 'sample') target.click();
    if (type === 'branch') target.querySelector?.('[data-branch-pick]')?.click?.();
    target.scrollIntoView?.({ behavior: 'instant', block: 'nearest', inline: 'nearest' });
    const graph = root.querySelector('[data-map-kind="business"]');
    if (type === 'requirement' && target.dataset.canvasModules && graph) bindings.get(graph)?.spotlight(target);
    illuminate(target);
    return true;
  }
  const moduleId = reference.moduleId ?? (/module/i.test(kind) ? id : null);
  return Boolean(moduleId && [...root.querySelectorAll('[data-arch-canvas]')]
    .some(graph => bindings.get(graph)?.locate(moduleId)));
}
