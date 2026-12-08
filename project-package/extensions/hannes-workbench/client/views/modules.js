import { ROLES } from '../fixtures.js';
import { LABELS } from './registry.js';
import { esc, btn, facts, tabs, empty } from '../ui/shell-html.js';

export function render(ctx) {
  const {
    state,
    workspace,
    title,
    unavailable,
    sampleOnly,
    projectionRange,
    rawData,
    capability,
    capabilityCatalog,
    SCENARIOS,
    boardContext,
    boardBinding,
  } = ctx;
  function inspector(id) {
    const n = state.catalog?.nodes.find((x) => x.node_id === id);
    const role = ROLES[id];
    return (
      '<aside class="inspector"><div class="eyebrow">' +
      esc(id) +
      '</div><h2>' +
      esc(role?.[0] ?? id) +
      '</h2><p>' +
      esc(role?.[1] ?? '') +
      '</p>' +
      facts([
        ['归属', esc(n?.navigation_parent ?? '项目')],
        ['读取来源', '模块文档目录'],
        [
          '能力类型',
          n?.node_kind === 'workflow' ? '文档工作流' : n?.node_kind === 'aggregate' ? '导航分组' : '内核模块',
        ],
        ['实现入口', '<code>' + esc(role?.[2]) + '</code>'],
      ]) +
      '<h3>直接依赖</h3>' +
      ((n?.depends_on ?? [])
        .map((x) =>
          btn('' + esc(x) + ' <span>' + esc(ROLES[x]?.[0]) + '</span>', 'module:' + x + '', 'class="chain"'),
        )
        .join('') || '<p>无直接依赖</p>') +
      '<div class="section-title">' +
      btn('进入模块 →', 'enter-module:' + id + '', 'class="btn primary"') +
      '</div><div class="section-title"><h3>关联</h3></div><div class="tabs-inline">' +
      (n?.related_to ?? []).map((x) => btn(esc(x), 'module:' + x + '')).join('') +
      '</div></aside>'
    );
  }
  function graph(nodes, edges, { width = 760, height = 420, selected = state.selected, groups = [] } = {}) {
    const byId = Object.fromEntries(nodes.map((n) => [n.id, n]));
    const edgePath = (a, b) => {
      const ay = a.y + a.h / 2,
        by = b.y + b.h / 2;
      if (Math.abs(by - ay) < 10) {
        const right = b.x > a.x,
          sx = a.x + (right ? a.w : 0),
          tx = b.x + (right ? 0 : b.w),
          lift = Math.min(36, 18 + Math.abs(tx - sx) * 0.035);
        return (
          'M' +
          sx +
          ',' +
          ay +
          ' C' +
          (sx + (tx - sx) * 0.34) +
          ',' +
          (ay - lift) +
          ' ' +
          (sx + (tx - sx) * 0.66) +
          ',' +
          (by - lift) +
          ' ' +
          tx +
          ',' +
          by +
          ''
        );
      }
      if (b.y > a.y) {
        const sx = a.x + a.w / 2,
          sy = a.y + a.h,
          tx = b.x + b.w / 2,
          ty = b.y,
          gap = Math.max(18, ty - sy);
        return (
          'M' +
          sx +
          ',' +
          sy +
          ' C' +
          sx +
          ',' +
          (sy + gap * 0.46) +
          ' ' +
          tx +
          ',' +
          (ty - gap * 0.46) +
          ' ' +
          tx +
          ',' +
          ty +
          ''
        );
      }
      const right = b.x > a.x,
        sx = a.x + (right ? a.w : 0),
        tx = b.x + (right ? 0 : b.w),
        lane = right ? Math.max(a.x + a.w, b.x + b.w) + 22 : Math.min(a.x, b.x) - 22;
      return 'M' + sx + ',' + ay + ' C' + lane + ',' + ay + ' ' + lane + ',' + by + ' ' + tx + ',' + by + '';
    };
    return (
      '<div class="visual module-visual"><div class="graph-tools">' +
      btn('−', 'zoom:out', 'aria-label="缩小"') +
      '' +
      btn('' + Math.round(state.zoom * 100) + '%', 'zoom:reset', 'aria-label="重置缩放"') +
      '' +
      btn('+', 'zoom:in', 'aria-label="放大"') +
      '</div><svg class="relation-graph" viewBox="0 0 ' +
      width +
      ' ' +
      height +
      '" role="img" aria-label="' +
      esc(LABELS[state.view]) +
      '关系图"><title>' +
      esc(LABELS[state.view]) +
      '关系图；悬停查看直接关系，单击选择，双击进入模块</title><defs><marker id="arrow-muted" markerWidth=' +
      '"7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,' +
      '6" fill="var(--kw-edge)"/></marker><marker id="arrow-related" markerWidth="' +
      '7" markerHeight="7" refX="6" refY="3" orient="auto"><path d="M0,0 L6,3 L0,6' +
      '" fill="var(--kw-accent)"/></marker></defs><g transform="translate(' +
      (width - width * state.zoom) / 2 +
      ',' +
      (height - height * state.zoom) / 2 +
      ') scale(' +
      state.zoom +
      ')"><g class="module-groups" aria-hidden="true">' +
      groups
        .map(
          (g) =>
            '<rect class="group-band group-' +
            g.id +
            '" x="' +
            g.x +
            '" y="' +
            g.y +
            '" width="' +
            g.w +
            '" height="' +
            g.h +
            '" rx="14"/><text class="group-label" x="' +
            (g.x + 14) +
            '" y="' +
            (g.y + 23) +
            '">' +
            esc(g.label) +
            '</text>',
        )
        .join('') +
      '</g><g class="graph-edges">' +
      edges
        .map((edge) => {
          const a = byId[edge.from],
            b = byId[edge.to];
          if (!a || !b) return '';
          const related = edge.from === selected || edge.to === selected,
            direction = b.y > a.y ? 'down' : b.y < a.y ? 'up' : 'side';
          return (
            '<path class="edge ' +
            (related ? 'related' : '') +
            ' edge-' +
            direction +
            '" data-from="' +
            esc(edge.from) +
            '" data-to="' +
            esc(edge.to) +
            '" d="' +
            edgePath(a, b) +
            '" marker-end="url(#arrow-' +
            (related ? 'related' : 'muted') +
            ')"><title>' +
            esc(edge.from) +
            ' → ' +
            esc(edge.to) +
            '</title></path>'
          );
        })
        .join('') +
      '</g><g class="graph-nodes">' +
      nodes
        .map(
          (n, index) =>
            '<g class="node group-' +
            (n.group ?? 'root') +
            ' ' +
            (n.id === selected ? 'selected' : '') +
            '" style="--node-index:' +
            index +
            '" data-node="' +
            esc(n.id) +
            '" data-action="' +
            (n.action ?? 'module:' + n.id) +
            '" role="button" tabindex="0" aria-label="' +
            esc(n.label) +
            ' ' +
            esc(n.id) +
            '"><rect class="node-card" x="' +
            n.x +
            '" y="' +
            n.y +
            '" width="' +
            n.w +
            '" height="' +
            n.h +
            '" rx="8"/><rect class="node-marker" x="' +
            n.x +
            '" y="' +
            (n.y + 12) +
            '" width="3" height="' +
            (n.h - 24) +
            '" rx="2"/><text x="' +
            (n.x + 13) +
            '" y="' +
            (n.y + 23) +
            '">' +
            esc(n.label) +
            '</text><text class="minor" x="' +
            (n.x + 13) +
            '" y="' +
            (n.y + 41) +
            '">' +
            esc(n.sub ?? n.id) +
            '</text><title>' +
            esc(n.label) +
            ' · ' +
            esc(n.id) +
            '；单击查看直接关系，双击进入</title></g>',
        )
        .join('') +
      '</g></g></svg></div>'
    );
  }
  function moduleGraph() {
    if (!state.catalog) return empty('正在读取模块目录', '');
    const columns = [
      ['K-CORE', 'K-BOOTSTRAP', 'K-CONTRACTS', 'K-RPC', 'K-BRIDGE', 'K-ORCHESTRATION'],
      ['K-DESIGN', 'K-RULES', 'K-ENVIRONMENT', 'K-EXECUTION', 'K-DELIVERY'],
      ['K-DATA', 'K-STORAGE', 'K-LEDGER', 'K-IDENTITY', 'K-EVIDENCE', 'K-RECOVERY', 'K-QUERIES'],
      ['K-EXTENSIONS', 'K-LEGACY', 'K-KNOWLEDGE', 'K-CORPUS', 'K-RECORDS'],
    ];
    const groups = [
      { id: 'core', label: 'CORE / 核心用例与调用接口', x: 5, y: 100, w: 364, h: 490 },
      { id: 'data', label: 'DATA / 项目事实与数据', x: 385, y: 100, w: 176, h: 570 },
      { id: 'extensions', label: 'EXTENSIONS / 可选能力', x: 575, y: 100, w: 176, h: 370 },
    ];
    const nodes = [
      {
        id: 'K-ROOT',
        label: '项目内核',
        sub: '执行流 · 项目事实',
        group: 'root',
        x: 291,
        y: 22,
        w: 178,
        h: 58,
      },
    ];
    columns.forEach((list, c) =>
      list.forEach((id, r) => {
        const source = state.catalog.nodes.find((n) => n.node_id === id),
          group = c < 2 ? 'core' : c === 2 ? 'data' : 'extensions';
        nodes.push({
          id,
          label: ROLES[id]?.[0] ?? source?.title ?? id,
          group,
          x: 15 + c * 190,
          y: 146 + r * 73,
          w: 166,
          h: 56,
          sub: id,
        });
      }),
    );
    const key = state.moduleMode === 'hierarchy' ? 'navigation_parent' : 'depends_on';
    const edges = state.catalog.nodes.flatMap((n) =>
      key === 'navigation_parent'
        ? n[key]
          ? [{ from: n[key], to: n.node_id }]
          : []
        : (n[key] ?? []).map((d) => ({ from: n.node_id, to: d })),
    );
    return graph(nodes, edges, { height: 700, groups });
  }
  function moduleView() {
    return (
      '' +
      title(
        '模块关系',
        '从职责进入，沿依赖追到实现。',
        btn(
          '目录树',
          'modulemode:hierarchy',
          'class="btn" aria-pressed="' + (state.moduleMode === 'hierarchy') + '"',
        ) +
          btn(
            '依赖图',
            'modulemode:dependencies',
            'class="btn" aria-pressed="' + (state.moduleMode === 'dependencies') + '"',
          ),
      ) +
      '<div class="split"><div>' +
      moduleGraph() +
      '<div class="legend"><span><i class="dot"></i>当前选择</span><span>' +
      (state.moduleMode === 'hierarchy' ? '父节点 → 子节点' : '使用方 → 依赖方') +
      '</span><span>' +
      (state.catalog?.nodes?.length ?? '未知') +
      ' 个节点 · 正式模块目录快照</span><span>目录 freshness：' +
      esc(state.catalog?.projection_freshness?.state ?? 'unknown') +
      '</span></div></div>' +
      inspector(state.selected) +
      '</div>'
    );
  }
  return moduleView();
}
