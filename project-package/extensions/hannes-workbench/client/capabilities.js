// Phase 0 capability gate — execution package 20261026-phase0-trust-guardrails.
// F0 (20261028-frontend-design-vs-wiring) adds reason codes on top of the same
// three-state gate: `state` still decides whether a control is usable, while
// `reason_code` explains why and drives the wiring page + collapsed panels.
// Six codes are fixed by the design: ok / not_registered / not_configured /
// not_authorized / no_writer / experimental.
const CAPABILITY_STATES = new Set(['available', 'preview', 'unavailable']);

export const REASON_CODES = Object.freeze(['ok','not_registered','not_configured','not_authorized','no_writer','experimental']);
export const REASON_LABELS = Object.freeze({
  ok:'可用', not_registered:'未登记', not_configured:'未配置', not_authorized:'需人工',
  no_writer:'无写入方', experimental:'实验',
});

// Transitional declarations allowed by frontend-design.md §4.2: used only when
// the deployment has not supplied a `capabilities.describe` handshake. Once the
// handshake is present these two panels are answered by the Kernel instead.
const TRANSITIONAL = {
  knowledge: { reason_code:'no_writer', state:'unavailable',
    reason:'知识库读侧已接入，写侧没有入口（核查 A1）；搜索结果恒为空',
    remediation:'等待 knowledge.record / 外部导入，或由 G2 声明只由外部导入；在此之前不画空列表' },
  module: { reason_code:'no_writer', state:'unavailable',
    reason:'module.describe / adopt 已注册，register / propose 没有入口（核查 A6）',
    remediation:'等待 module.register / module.propose；模块版本面板先折叠为一行说明' },
};

// Panels map to the Kernel command that represents their write side. With G2
// the handshake, not this table, decides whether the panel is usable.
const PANEL_COMMANDS = {
  knowledge: ['knowledge.record','knowledge.revise','knowledge.search'],
  module: ['module.register','module.propose','module.describe'],
};
// Host configuration facts stay outside the Kernel handshake.
const HOST_FACTS = new Set(['workflow.write','records.reader','conversation.gates','project.reader']);

// Facts a deployment may already expose through the catalog service. They are
// not a capability negotiation; they are host configuration booleans.
const CATALOG_FACTS = {
  'workflow.write': catalog => catalog?.workflow === true
    ? { state:'preview', reason_code:'experimental', reason:'受信 workflow 服务已注入；写入仍受模板、CAS 与幂等键约束', remediation:'仅 trust 部署可用；预览不写内核' }
    : { state:'unavailable', reason_code:'not_configured', reason:'受信部署未注入 workflow 服务', remediation:'由部署代码显式注入后才出现可点的冻结 / 建批 / 发送 / 对账' },
  'lifecycle.records': catalog => catalog?.lifecycleRecords === true
    ? { state:'available', reason_code:'ok', reason:'宿主已提供生命周期 collector', remediation:'' }
    : { state:'unavailable', reason_code:'not_configured', reason:'宿主未配置生命周期记录', remediation:'部署 createLifecycleStore 与 readLifecycle 后可读' },
  'conversation.gates': catalog => catalog?.conversationStatus === 'hooks-registered'
    ? { state:'available', reason_code:'ok', reason:'对话约束 hook 已注册；绑定仍需逐会话核实', remediation:'' }
    : { state:'unavailable', reason_code:'not_configured', reason:'宿主未注册对话约束', remediation:'部署 resolvePolicy 后才启用门控' },
  'records.reader': catalog => catalog?.records === true
    ? { state:'available', reason_code:'ok', reason:'宿主已提供项目记录 reader', remediation:'' }
    : { state:'unavailable', reason_code:'not_configured', reason:'宿主未配置项目记录 reader', remediation:'部署 createFileRecordsReader({base,roots}) 后传入 readRecords' },
  'project.reader': catalog => catalog?.configured === true
    ? { state:'available', reason_code:'ok', reason:'宿主已配置项目连接', remediation:'' }
    : { state:'unavailable', reason_code:'not_configured', reason:'尚未连接项目', remediation:'由宿主配置 PK_WORKBENCH_CONFIG 或注入连接' },
};

const defaultEsc = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function resolveCapability(capabilities, key) {
  const entry = capabilities?.items?.[key];
  if (!entry || !CAPABILITY_STATES.has(entry.state)) {
    return {key, state:'unavailable', reason:'能力清单未提供此能力状态（清单缺失或未登记）', remediation:'等待宿主提供能力清单后重试；当前不执行写入', missing:true, reason_code:'not_registered'};
  }
  return {key, ...entry, missing:false, reason_code:entry.reason_code ?? (entry.state === 'available' ? 'ok' : entry.state === 'preview' ? 'experimental' : 'not_configured')};
}

// `catalog` is the object returned by kernel.workbench.catalog. `key` may be a
// capability key (delivery.human_review) or a domain panel (knowledge/module).
function handshakeIndex(handshake) {
  if (!handshake || !Array.isArray(handshake.capabilities)) return null;
  const map = new Map();
  for (const item of handshake.capabilities) if (item && typeof item.name === 'string') map.set(item.name, item);
  return map;
}

function fromHandshake(catalog, key) {
  const map = handshakeIndex(catalog?.handshake);
  if (!map || HOST_FACTS.has(key)) return null;
  const candidates = PANEL_COMMANDS[key] ?? [key];
  if (!PANEL_COMMANDS[key] && !map.has(key)) return null;
  const found = candidates.map(name => map.get(name)).find(Boolean);
  if (!found) return normalize(key, { state:'unavailable', reason_code:'not_registered', reason:`当前协议版本没有登记 ${candidates[0]}`, remediation:'升级协议或等待该命令登记' }, 'handshake');
  const state = found.state === 'available' ? 'available' : 'unavailable';
  return normalize(key, { state, reason_code:found.reason_code, reason:found.reason ?? '', remediation:found.reason_code === 'ok' ? '' : (found.reason ?? ''), experimental:found.experimental === true }, 'handshake');
}

export function capabilityStatus(catalog, key) {
  const handshake = fromHandshake(catalog, key);
  if (handshake) return handshake;
  const items = catalog?.capabilities?.items;
  if (items && Object.hasOwn(items, key)) {
    const base = resolveCapability(catalog.capabilities, key);
    return normalize(key, base, 'catalog');
  }
  if (Object.hasOwn(TRANSITIONAL, key)) return normalize(key, TRANSITIONAL[key], 'transitional');
  if (Object.hasOwn(CATALOG_FACTS, key)) return normalize(key, CATALOG_FACTS[key](catalog), 'catalog-fact');
  return normalize(key, {state:'unavailable', reason_code:'not_registered', reason:'能力清单未提供此能力状态（清单缺失或未登记）', remediation:'等待宿主提供能力清单后重试；当前不执行写入'}, 'missing');
}

function normalize(key, entry, source) {
  const state = CAPABILITY_STATES.has(entry?.state) ? entry.state : 'unavailable';
  let reason_code = REASON_CODES.includes(entry?.reason_code) ? entry.reason_code : null;
  if (!reason_code) reason_code = state === 'available' ? 'ok' : state === 'preview' ? 'experimental' : 'not_configured';
  // A no_writer panel is always unusable, whatever a stale manifest claims.
  const finalState = reason_code === 'no_writer' ? 'unavailable' : state;
  return {
    key,
    state: finalState,
    reason_code,
    label: REASON_LABELS[reason_code],
    reason: String(entry?.reason ?? '').trim(),
    remediation: String(entry?.remediation ?? '').trim(),
    source,
    experimental: entry?.experimental === true,
    collapsed: reason_code === 'no_writer',
  };
}

function list(value) { return Array.isArray(value) ? value : []; }

export function capabilityReport(catalog, {extra = []} = {}) {
  const keys = new Set([
    ...Object.keys(catalog?.capabilities?.items ?? {}),
    ...Object.keys(TRANSITIONAL),
    ...Object.keys(CATALOG_FACTS),
    ...extra.map(item => item?.key).filter(Boolean),
  ]);
  const statuses = [...keys].map(key => capabilityStatus(catalog, key));
  for (const item of list(catalog?.handshake?.capabilities)) {
    if (!item?.name) continue;
    const index = statuses.findIndex(status => status.key === item.name);
    const merged = normalize(item.name, { state:item.state, reason_code:item.reason_code, reason:item.reason ?? '', remediation:item.reason_code === 'ok' ? '' : (item.reason ?? ''), experimental:item.experimental === true }, 'handshake');
    if (index >= 0) statuses[index] = merged; else statuses.push(merged);
  }
  for (const item of extra) {
    if (!item?.key) continue;
    const index = statuses.findIndex(status => status.key === item.key);
    const merged = normalize(item.key, item, 'handshake');
    if (index >= 0) statuses[index] = merged; else statuses.push(merged);
  }
  const order = ['no_writer','not_configured','not_registered','not_authorized','experimental','ok'];
  const groupOf = status => status.experimental === true ? 'experimental' : status.reason_code;
  const groups = order.map(code => ({
    code, label: REASON_LABELS[code],
    items: statuses.filter(status => groupOf(status) === code).sort((a, b) => a.key.localeCompare(b.key)),
  })).filter(group => group.items.length);
  return {statuses, groups, totals:Object.fromEntries(order.map(code => [code, statuses.filter(status => groupOf(status) === code).length]))};
}

export function renderCapabilityStatus(status, {esc = defaultEsc} = {}) {
  const code = status?.experimental === true ? 'experimental' : REASON_CODES.includes(status?.reason_code) ? status.reason_code : 'not_configured';
  const label = status?.label ?? REASON_LABELS[code];
  return `<span class="cap-state cap-${esc(code)}" data-reason-code="${esc(code)}">${esc(label)}</span>`;
}

// no_writer panels render as one explanatory line, never as an empty list (F0).
export function renderCollapsedCapability(status, {esc = defaultEsc, next = null} = {}) {
  if (!status?.collapsed) return '';
  const title = status.key === 'knowledge' ? '知识库尚无写入入口' : status.key === 'module' ? '模块版本尚无写入入口' : `${status.key} 尚无写入入口`;
  return `<div class="cap-collapsed" data-capability="${esc(status.key)}" data-reason-code="no_writer"><strong>${esc(title)}</strong><span>${esc(status.reason)}</span>${next ? `<button type="button" class="text-button" data-action="${esc(next.action)}">${esc(next.label)}</button>` : ''}</div>`;
}

export function renderGateBlock(key, label, cap, {next = null, btn = (l, a, extra = '') => `<button type="button" data-action="${a}" ${extra}>${l}</button>`, esc = defaultEsc} = {}) {
  if (cap.state !== 'unavailable') return '';
  const code = REASON_CODES.includes(cap.reason_code) ? cap.reason_code : 'not_configured';
  const strong = code === 'no_writer' ? '无写入方' : code === 'not_registered' ? '未登记' : code === 'not_authorized' ? '需人工' : '未接入';
  return `<div class="gate-block" data-gate="${esc(key)}" data-gate-state="unavailable" data-reason-code="${esc(code)}"><button type="button" class="btn primary" disabled aria-disabled="true">${esc(label)}</button><span class="gate-reason"><strong>${strong}</strong> · ${esc(cap.reason)}。下一步：${esc(cap.remediation)}${next ? ` ${btn(next.label, next.action, 'class="text-button"')}` : ''}</span></div>`;
}
