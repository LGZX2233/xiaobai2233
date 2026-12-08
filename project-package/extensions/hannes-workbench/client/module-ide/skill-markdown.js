export const skillIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const skillBodyLimit = 128 * 1024;
export const governanceSourceDocs = Object.freeze({
  skills: 'project-package/docs/integration/skill-growth.md',
  rules: 'project-package/docs/architecture/pluggable-rules.md',
  errors: 'kernel-management/errors/README.md',
});

export function validGovernanceSource(path) {
  return typeof path === 'string' && (
    /^(?:kernel-management\/skills\/(?:project|shared)|project-package\/skills|\.xiaobai\/skills)\/[a-z0-9-]+\/SKILL\.md$/u.test(path) ||
    /^(?:\.(?:agents|claude)|kernel-management\/\.agents)\/skills\/(?!\.{1,2}\/)[^/\\:*?"<>|\u0000-\u001f]+\/SKILL\.md$/u.test(path) ||
    /^(?:kernel-management\/executions|project-package\/docs)\/(?:[\p{L}\p{N}_-]+\/)+[\p{L}\p{N}_.-]+\.md$/u.test(path) ||
    /^kernel-management\/errors\/ERR-[\w-]+\.md$/u.test(path) || Object.values(governanceSourceDocs).includes(path));
}

function scalar(text) {
  const value = text.trim();
  if (value.startsWith('"')) {
    const quoted = value.match(/^"(?:[^"\\]|\\.)*"/u)?.[0];
    try { return JSON.parse(quoted); } catch { return ''; }
  }
  if (value.startsWith("'")) return value.match(/^'((?:[^']|'')*)'/u)?.[1].replace(/''/gu, "'") ?? '';
  return value.replace(/(?:^|\s+)#.*$/u, '').trim();
}

function blockScalar(lines, style, indicator) {
  const indent = Number(indicator.match(/[1-9]/u)?.[0]) || (lines.find(line => line.trim())?.match(/^ */u)[0].length ?? 0);
  const block = lines.map(line => line.slice(indent));
  let end = block.length;
  while (end && !block[end - 1].trim()) end--;
  const value = block.slice(0, end).map((line, index) => {
    if (index === end - 1 || style === '|') return line + (index === end - 1 ? '' : '\n');
    const next = block[index + 1];
    if (!line || /^[ \t]/u.test(line) || /^[ \t]/u.test(next)) return line + '\n';
    if (next) return line + ' ';
    const afterBlank = block.slice(index + 1, end).find(Boolean);
    return line + (/^[ \t]/u.test(afterBlank ?? '') ? '\n' : '');
  }).join('');
  const trailing = indicator.includes('-') ? 0 : indicator.includes('+') ? block.length - end + Number(end > 0) : Number(end > 0);
  return value + '\n'.repeat(trailing);
}

// Read the top-level display strings only. YAML tags, aliases and objects are never evaluated.
export function skillMarkdown(text) {
  const lines = text.replace(/^\uFEFF/u, '').split(/\r?\n/u);
  const end = /^---\s*$/u.test(lines[0]) ? lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)\s*$/u.test(line)) : -1;
  const metadata = {};
  for (let index = 1; index < end; index++) {
    const field = lines[index].match(/^(name|description):[ \t]*(.*)$/u);
    if (!field) continue;
    const [, key, value] = field;
    const header = value.match(/^([|>])([1-9][-+]?|[-+][1-9]?)?[ \t]*(?:#.*)?$/u);
    const continuation = [];
    while (index + 1 < end && /^(?:[ \t]|$)/u.test(lines[index + 1])) continuation.push(lines[++index]);
    if (header) {
      metadata[key] = blockScalar(continuation, header[1], header[2] ?? '');
    } else if (value && !/^["'!&*[{]/u.test(value)) {
      const lines = [value, ...continuation].filter(line => !/^\s*#/u.test(line)).map(scalar);
      metadata[key] = lines.join('\n').trim().replace(/\n+/gu, breaks => breaks.length === 1 ? ' ' : breaks.slice(1));
    } else {
      metadata[key] = scalar(value);
    }
  }
  const firstParagraph = lines.slice(end + 1).join('\n').split(/\n[ \t]*\n/u)
    .map(block => block.split('\n').filter(line => !/^\s*#/u.test(line)).join(' ').trim())
    .find(block => block && !/^`{3}|^~{3}|^---$/u.test(block));
  return { name: metadata.name?.trim() || '', description: metadata.description?.trim() ? metadata.description : firstParagraph || '' };
}

export function suggestedSkillId(...names) {
  return names.map(value => String(value ?? '').normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64).replace(/-+$/u, ''))
    .find(Boolean) ?? '';
}

export function skillFileId(path) {
  const parts = (path ?? '').split('/');
  const filename = parts.pop() ?? '';
  if (/^skill\.md$/iu.test(filename)) return parts.at(-1) ?? 'skill';
  return filename.replace(/\.(?:md|txt)$/iu, '');
}
