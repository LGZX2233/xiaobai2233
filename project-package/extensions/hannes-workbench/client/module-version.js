// F4 module version panel: module.describe head + identity, with explicit
// unknowns for candidates/adoption (no read query is exposed for those).
const e = value => String(value ?? '—').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

export function renderModuleVersion(moduleId, entry, { preview = false } = {}) {
  const head = `<div class="module-version-head"><h2>模块版本</h2><span class="muted mono">${e(moduleId)}</span></div>`;
  if (preview) return `<section class="module-version" data-module-version="preview">${head}<p class="muted">预览不读取模块身份；连接项目后显示 head、身份 digest 与登记状态。</p></section>`;
  if (!entry) return `<section class="module-version" data-module-version="idle">${head}<p class="muted">尚未读取。</p></section>`;
  if (entry.status === 'loading') return `<section class="module-version" data-module-version="loading">${head}<p class="muted">正在读取 module.describe…</p></section>`;
  if (entry.status === 'error') {
    const notRegistered = /not registered|reference_not_found/i.test(entry.error ?? '');
    return `<section class="module-version" data-module-version="error">${head}<p class="${notRegistered ? 'muted' : 'branch-warning'}" role="status">${e(notRegistered ? '模块身份未登记（reference_not_found）；不推断 head 或 digest。' : entry.error ?? '读取失败')}</p></section>`;
  }
  const data = entry.data ?? {};
  const identity = data.identity ?? {};
  const title = identity.title ?? identity.name ?? moduleId;
  return `<section class="module-version" data-module-version="ready">${head}<dl class="ws-facts"><div><dt>head</dt><dd><code>${e(data.head?.revision_id ?? 'unknown')}</code> · v${e(data.head?.head_version ?? 'unknown')}</dd></div><div><dt>身份摘要</dt><dd><code>${e(data.identity_digest ?? 'unknown')}</code></dd></div><div><dt>纳入状态</dt><dd>unknown（module.describe 不返回候选/采用提案；module.adopt 为人类入口）</dd></div></dl><p class="module-version-title">${e(title)}</p><details><summary>身份原文</summary><pre class="code-detail">${e(JSON.stringify(identity, null, 2))}</pre></details></section>`;
}
