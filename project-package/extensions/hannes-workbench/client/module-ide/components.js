// Five Rigid Shared Primitives for the Module IDE.
//
// ALL six surfaces MUST render through these locked containers instead of
// inventing ad-hoc page heads, empty gray boxes, raw machine ID rows, or
// nested rounded card walls:
//   1. renderWorkStageHeader  (<WorkStageHeader>)   - 4 first-screen questions, title-adjacent primary CTA
//   2. renderHonestGapRow     (<HonestGapRow>)      - rigid <=36px single-line honest gap + reason + exit
//   3. renderMachineIdCapsule (<MachineIdCapsule>)  - secondary collapsible/copyable technical ID pill
//   4. renderDeepVerificationDrawer (<DeepVerificationDrawer>) - Layer 3 lazy drawer for raw refs/receipts/texts
//   5. renderSemanticButton + renderBasisDiffTable  - editorial typography & semantic action separation
import { escape, list, truncate, versionTag } from './format.js';
import { breadcrumb, icon } from './shell.js';

export function signalLabel(label, tone) {
  return `<span class="desk-signal" data-tone="${escape(tone)}">${escape(label)}</span>`;
}

export function renderSemanticButton({ label, action, semantic = 'navigate', iconName = null, extra = '', disabled = false } = {}) {
  const safeSemantic = ['primary', 'adjudicate', 'navigate', 'subtle'].includes(semantic) ? semantic : 'navigate';
  const glyph = iconName ? icon(iconName) : (safeSemantic === 'navigate' ? icon('arrow') : '');
  return `<button type="button" class="ide-sem-btn" data-semantic="${safeSemantic}" data-action="${escape(action ?? '')}"${disabled ? ' disabled' : ''} ${extra}>${glyph}<span>${escape(label)}</span></button>`;
}

/**
 * Primitive 1: <WorkStageHeader>
 * Answers 4 questions above the fold within 3 seconds:
 *   Q1: Primary object business name + immediately adjacent [上级模块名] tag
 *   Q2: Version watermark safety (amber inline conflict bar + 1-click compare vs quiet muted gray)
 *   Q3: Explicit blocker & waiting owner ("等待 [角色/模块] 确认 [具体事项]") + separated status axes
 *   Q4: Single primary next action adjacent to title & description (NEVER flung to far right edge)
 */
export function renderWorkStageHeader(stage) {
  if (!stage) return '';
  const version = stage.version ?? null;
  const blocker = stage.blocker ?? null;
  const primary = stage.primaryAction ?? null;
  const secondaries = list(stage.secondaryActions).filter(Boolean);
  const trackBadge = stage.trackBadge ?? null;

  const versionMarkup = version
    ? (version.changed
      ? `<div class="wsh-version-bar" data-state="conflict" role="status">
          <span class="wsh-version-flag" aria-hidden="true">${icon('warning')}</span>
          <span class="wsh-version-copy"><strong>${version.creationOnly ? '项目需求已有新版' : '当前工作沿用旧版需求'}</strong><span class="wsh-version-nums">${version.creationOnly ? '创建时' : '固定'} <code>${escape(version.fixedTag)}</code>${version.creationOnly ? '（实际固定版待核对）' : ''} · 最新 <code>${escape(version.currentTag)}</code></span></span>
          ${version.compareAction ? renderSemanticButton({
            label: version.compareLabel || '新旧版本逐条对比',
            action: version.compareAction,
            semantic: 'adjudicate',
            iconName: 'versions',
            extra: 'data-wsh-compare',
          }) : ''}
        </div>`
      : `<div class="wsh-version-bar" data-state="aligned">
          <span class="wsh-version-quiet">${version.creationOnly ? '创建时需求版本' : version.fixedTag ? '固定需求版本' : '当前需求版本'} <code>${escape(version.fixedTag || version.currentTag || '待核对')}</code>${version.creationOnly ? '（实际固定版待核对）' : ''}</span>
        </div>`)
    : '';

  const axesMarkup = blocker?.axes?.length
    ? `<div class="wsh-axes" role="list" aria-label="独立执行状态轴">${blocker.axes.map(axis =>
      `<span class="wsh-axis" role="listitem" data-tone="${escape(axis.tone || 'muted')}" data-axis="${escape(axis.key || '')}">
        <span class="wsh-axis-label">${escape(axis.label)}</span>
        <strong class="wsh-axis-val">${escape(axis.value)}</strong>
      </span>`).join('')}</div>`
    : '';

  const blockerMarkup = blocker
    ? `<div class="wsh-blocker" data-kind="${escape(blocker.kind || 'decision')}">
        <span class="wsh-blocker-tag">当前等待</span>
        <span class="wsh-blocker-text">等 <strong class="wsh-blocker-owner">${escape(blocker.owner || '负责方')}</strong> 确认 <span class="wsh-blocker-action">${escape(blocker.action || '下一步事项')}</span></span>
      </div>${axesMarkup}`
    : '';

  return `<header class="ide-work-stage-header" data-component="WorkStageHeader" data-object-kind="${escape(stage.objectKind || 'work')}">
    ${stage.crumbs?.length ? `<div class="wsh-crumbs">${breadcrumb(stage.crumbs)}</div>` : ''}
    <div class="wsh-identity-row">
      <h1 class="wsh-title" tabindex="-1">${escape(stage.title || '未命名对象')}</h1>
      ${stage.parentTag ? `<span class="wsh-parent-tag" title="上级归属路径">[${escape(stage.parentTag)}]</span>` : ''}
      ${trackBadge ? `<span class="wsh-track-badge" data-mode="${escape(trackBadge.mode || 'light')}" data-tone="${escape(trackBadge.tone || 'ok')}">${escape(trackBadge.label)}</span>` : ''}
    </div>
    ${versionMarkup}
    ${stage.lead ? `<p class="wsh-lead">${escape(stage.lead)}</p>` : ''}
    ${blockerMarkup}
    ${(primary || secondaries.length) ? `<div class="wsh-actions" data-wsh-actions>
      ${primary ? renderSemanticButton({ ...primary, extra: `${primary.extra || ''} data-wsh-primary` }) : ''}
      ${secondaries.map(item => renderSemanticButton(item)).join('')}
    </div>` : ''}
  </header>`;
}

/**
 * Primitive 2: <HonestGapRow>
 * Describes a missing fact, its current read status, and how to follow up.
 */
export function renderHonestGapRow(gap) {
  if (!gap) return '';
  const rawCode = gap.reasonCode || '暂未同步';
  const code = {
    未投影:'暂未同步', 待投影:'暂未同步', 宿主未接入:'当前环境暂未开启此能力',
    宿主未提供:'当前连接暂时无法读取', 未登记:'暂无记录', 未授权:'当前会话无查看权限',
  }[rawCode] ?? rawCode;
  const needsAccess = /未授权|宿主|连接|权限|环境/.test(rawCode);
  const status = needsAccess ? 'access' : /待读|读取中|部分|加载/.test(code) ? 'pending' : 'missing';
  const condition = gap.condition || gap.reason;
  const action = gap.action || (needsAccess ? 'module-ide:ide:host-connection' : 'module-ide:ide:refresh');
  const label = gap.actionLabel || (needsAccess ? '查看项目连接' : '重新读取');
  return `<div class="ide-honest-gap" data-component="HonestGapRow" data-gap-state="${status}" data-reason-code="${escape(code)}" role="status" title="${escape(condition)}">
    <span class="hgr-tick" aria-hidden="true"></span>
    <span class="hgr-fact">${escape(gap.fact || '暂无可读记录')}</span>
    ${gap.fact === code || (status === 'missing' && gap.fact) ? '' : `<span class="hgr-reason">${escape(code)}</span>`}
    ${condition ? `<span class="hgr-condition">${escape(condition)}</span>` : ''}
    <button type="button" class="hgr-exit" data-action="${escape(action)}">${escape(label)}${icon('arrow')}</button>
  </div>`;
}

export function renderHonestGapList(gaps) {
  const items = list(gaps).filter(Boolean);
  if (!items.length) return '';
  return `<div class="ide-honest-gap-list" aria-label="待读取的信息">${items.map(renderHonestGapRow).join('')}</div>`;
}

/**
 * Primitive 4: <MachineIdCapsule>
 * Demotes raw bm_xxxx / UUID / SHA-256 out of primary lists/titles into a
 * collapsible, 1-click copyable secondary capsule.
 */
export function renderMachineIdCapsule({ id, label = '技术编号', ref = null, exact = false } = {}) {
  if (!id && !ref) return '';
  const rawId = id || ref?.object_id || '';
  const digest = ref?.digest ? String(ref.digest) : '';
  const copyPayload = ref
    ? exact ? JSON.stringify(ref) : `${ref.object_type}:${ref.object_id}@${ref.revision_id}${digest ? '#' + digest : ''}`
    : String(rawId);
  const encodedCopy = encodeURIComponent(copyPayload);
  return `<details class="ide-id-capsule" data-component="MachineIdCapsule" data-tech-id-drawer>
    <summary class="idc-summary">
      <span class="idc-label">${escape(label)}</span>
      <span class="idc-hint">查看技术编号</span>
    </summary>
    <div class="idc-body">
      <code class="idc-code">${escape(rawId)}</code>
      ${ref?.revision_id ? `<code class="idc-rev">@${escape(ref.revision_id)}</code>` : ''}
      ${digest ? `<code class="idc-digest" title="SHA-256 摘要">sha256:${escape(digest.slice(0, 16))}…</code>` : ''}
      <button type="button" class="idc-copy" data-action="module-ide:ide:copy-id:${escape(encodedCopy)}">复制引用</button>
    </div>
  </details>`;
}

/**
 * Layer 3: <DeepVerificationDrawer>
 * Folded by default. Full historical revision texts, raw audit receipts, exact
 * 5-field pins, and machine IDs render ONLY after user clicks "查证源码 / 原始引用".
 */
export function renderDeepVerificationDrawer({ objectKey, layer3, title = '查看原始记录与技术编号' } = {}) {
  if (!layer3) return '';
  const open = Boolean(layer3.open);
  const toggleAction = 'module-ide:ide:toggle-l3:' + encodeURIComponent(objectKey || 'global');
  const counts = [
    layer3.refCount ? `${layer3.refCount} 条精确引用` : '',
    layer3.receiptCount ? `${layer3.receiptCount} 条回执` : '',
    layer3.idCount ? `${layer3.idCount} 个技术编号` : '',
  ].filter(Boolean).join(' · ');

  return `<section class="ide-l3-drawer" data-component="DeepVerificationDrawer" data-open="${open}">
    <button type="button" class="l3-toggle" data-action="${escape(toggleAction)}" aria-expanded="${open}">
      <span class="l3-toggle-left">
        <strong class="l3-title">${escape(title)}</strong>
        ${counts ? `<span class="l3-counts">${escape(counts)}</span>` : ''}
      </span>
      <span class="l3-toggle-right">${open ? '收起' : '展开'}</span>
    </button>
    ${open ? `<div class="l3-content" data-l3-content>
      ${layer3.machineIds?.length ? `<div class="l3-block">
        <h3 class="l3-subhead">对象编号与引用</h3>
        <div class="l3-capsule-grid">${layer3.machineIds.map(renderMachineIdCapsule).join('')}</div>
      </div>` : ''}
      ${layer3.records?.length ? `<div class="l3-block">
        <h3 class="l3-subhead">原始记录</h3>
        <div class="l3-records">${layer3.records.map(rec => `<article class="l3-record">
          <header class="l3-record-head">
            <strong>${escape(rec.label)}</strong>
            <span class="l3-record-meta">${escape(rec.ref.object_type)} · <code>${escape(rec.ref.object_id)}@${escape(rec.ref.revision_id)}</code>${rec.commitSeq ? ` · #${escape(rec.commitSeq)}` : ''}</span>
            <button type="button" class="idc-copy" data-action="module-ide:ide:copy-id:${escape(encodeURIComponent(`${rec.ref.object_type}:${rec.ref.object_id}@${rec.ref.revision_id}#${rec.ref.digest || ''}`))}">复制五字段</button>
          </header>
          <p class="l3-digest">SHA-256: <code>${escape(rec.ref.digest || '未提供')}</code></p>
          ${rec.status === 'loading'
            ? '<p class="l3-loading">正在按需拉取精确原文…</p>'
            : rec.text
              ? `<pre class="l3-pre" tabindex="0">${escape(truncate(rec.text, 3200))}</pre>`
              : `<p class="l3-gap">当前读取未返回该引用的展开正文（状态：${escape(rec.status)}）。</p>`}
        </article>`).join('')}</div>
      </div>` : ''}
      ${layer3.receipts?.length ? `<div class="l3-block">
        <h3 class="l3-subhead">原始来源与审计回执</h3>
        <ul class="l3-receipt-list">${layer3.receipts.map(item => `<li class="l3-receipt">
          <span class="l3-receipt-kind">${escape(item.kind || '回执')}</span>
          <div class="l3-receipt-main">
            <strong>${escape(item.label || '')}</strong>
            ${item.detail ? `<p>${escape(item.detail)}</p>` : ''}
            ${item.digest ? `<code class="l3-receipt-digest">sha256:${escape(String(item.digest).slice(0, 20))}…</code>` : ''}
          </div>
        </li>`).join('')}</ul>
      </div>` : ''}
    </div>` : ''}
  </section>`;
}

/**
 * Clean tabular side-by-side diff for Layer 2 basis comparison (rev-1 vs rev-2).
 */
export function renderBasisDiffTable(basisDiff) {
  if (!basisDiff) return '';
  if (basisDiff.status === 'loading') {
    return '<div class="ide-diff-loading" role="status">正在按需读取两版条款正文…</div>';
  }
  if (basisDiff.status === 'gap') {
    return renderHonestGapRow(basisDiff.gap);
  }
  const fixedCaption = basisDiff.fixedCaption ?? '工作固定';
  const currentCaption = basisDiff.currentCaption ?? '项目现行';
  if (basisDiff.clauses?.length) {
    return `<div class="ide-clause-diff" role="table" aria-label="两版条款并排对照">
      <div class="icd-head" role="row">
        <span role="columnheader">条款</span>
        <span role="columnheader">${escape(fixedCaption)} ${escape(basisDiff.fixedTag)}</span>
        <span role="columnheader">${escape(currentCaption)} ${escape(basisDiff.currentTag)}</span>
      </div>
      ${basisDiff.clauses.map(row => `<div class="icd-row" data-kind="${escape(row.kind)}" role="row">
        <span class="icd-key" role="cell">${escape(row.label)}</span>
        <span class="icd-cell${row.leftAbsent ? ' is-absent' : ''}" role="cell">${escape(row.left)}</span>
        <span class="icd-cell${row.rightAbsent ? ' is-absent' : ''}" role="cell">${escape(row.right)}</span>
      </div>`).join('')}
    </div>`;
  }
  if (basisDiff.rows?.length) {
    return `<div class="ide-clause-diff ide-clause-diff--lines" role="table" aria-label="两版正文逐行对照">
      <div class="icd-head" role="row">
        <span role="columnheader">${escape(fixedCaption)} ${escape(basisDiff.fixedTag)}</span>
        <span role="columnheader">${escape(currentCaption)} ${escape(basisDiff.currentTag)}</span>
      </div>
      ${basisDiff.rows.map(row => `<div class="icd-row" data-kind="${escape(row.kind)}" role="row">
        <span class="icd-cell" role="cell">${row.kind === 'added' ? '' : `${row.kind === 'removed' ? '− ' : ''}${escape(row.text || ' ')}`}</span>
        <span class="icd-cell" role="cell">${row.kind === 'removed' ? '' : `${row.kind === 'added' ? '+ ' : ''}${escape(row.text || ' ')}`}</span>
      </div>`).join('')}
    </div>`;
  }
  return renderHonestGapRow({
    fact: '两版条款内容一致或暂无可展开差异',
    reasonCode: '未投影',
    reason: '可在第三层深层查证中查看精确五字段原文。',
  });
}
