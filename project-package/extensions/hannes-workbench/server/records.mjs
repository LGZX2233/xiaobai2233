// Read-only project records (M4b, frontend-design.md §7.8).
//
// A trusted deployment constructs `createFileRecordsReader({base, roots})` with
// absolute paths and passes it as `readRecords`; the browser only sends a
// project key and (for a body) a record id. Nothing here is a Kernel RPC: the
// records are document projections, not a second source of truth.
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const RECORD_KINDS = Object.freeze(['project_architecture','project_requirement','plan','module_contract','execution']);
export const RECORD_SCOPES = Object.freeze(['project','module','execution']);
const LIFECYCLE = new Set(['draft','candidate','current','superseded','withdrawn','legacy_unclassified','migration_pending','unknown']);
const PROJECTION = new Set(['current','pending_sync','stale','incomplete','unknown']);
const MODES = new Set(['files','entries']);
const SHA256 = /^[a-f0-9]{64}$/;
const text = (value, max = 12000) => typeof value === 'string' && value.length > 0 && value.length <= max;
const slate = (value, max = 12000) => typeof value === 'string' && value.length <= max;
const safeId = value => text(value, 512) && !value.includes('..') && !value.includes('\\') && !value.startsWith('/') && !/^[a-zA-Z]:/.test(value);

export class RecordsConfigError extends TypeError {}

export function createFileRecordsReader({ base, roots, maxFiles = 800, maxBodyBytes = 262144, maxFileBytes = 524288, now = () => new Date() } = {}) {
  if (typeof base !== 'string' || !isAbsolute(base)) throw new RecordsConfigError('records base must be an absolute path');
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > 16) throw new RecordsConfigError('records roots required');
  const config = roots.map(root => {
    if (!root || typeof root !== 'object' || !RECORD_KINDS.includes(root.kind) || !RECORD_SCOPES.includes(root.scope) ||
        !MODES.has(root.mode ?? 'files') || typeof root.dir !== 'string' || !isAbsolute(root.dir)) {
      throw new RecordsConfigError('invalid records root');
    }
    return { kind:root.kind, scope:root.scope, dir:resolve(root.dir), mode:root.mode ?? 'files', label:slate(root.label ?? '', 120) };
  });
  if (!Number.isInteger(maxFiles) || maxFiles < 1 || maxFiles > 2000) throw new RecordsConfigError('invalid maxFiles');
  if (!Number.isInteger(maxBodyBytes) || maxBodyBytes < 1024 || maxBodyBytes > 1048576) throw new RecordsConfigError('invalid maxBodyBytes');

  const sourceOf = file => relative(base, file).split(sep).join('/');
  const inside = (parent, child) => child === parent || child.startsWith(parent + sep);

  async function listRoot(root) {
    const coverage = { kind:root.kind, scope:root.scope, label:root.label, state:'available', count:0,
      enumeration:root.mode === 'files' ? 'top_level_markdown' : 'entry_readme', reason:null };
    let entries;
    try { entries = await readdir(root.dir, { withFileTypes:true }); }
    catch (error) {
      coverage.state = error?.code === 'ENOENT' ? 'missing' : 'unavailable';
      coverage.reason = error?.code === 'ENOENT' ? '目录不存在' : String(error?.message ?? error);
      return { coverage, files:[] };
    }
    const files = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue;
      const target = root.mode === 'files' ? (entry.isFile() && entry.name.endsWith('.md') ? join(root.dir, entry.name) : null)
        : (entry.isDirectory() ? join(root.dir, entry.name, 'README.md') : null);
      if (!target) continue;
      try {
        const info = await stat(target);
        if (!info.isFile()) continue;
        if (info.size > maxFileBytes) { coverage.state = 'partial'; coverage.reason = '部分文件超过单文件上限'; continue; }
        files.push(target);
      } catch { /* missing entry README is a gap, not an invented record */ }
    }
    coverage.count = files.length;
    return { coverage, files };
  }

  async function readRecord(file, root) {
    const bytes = await readFile(file);
    const source = sourceOf(file);
    const parsed = parseMarkdown(bytes.toString('utf8'));
    const fileName = file.split(sep).at(-1);
    const moduleId = parsed.moduleId ?? (root.kind === 'module_contract' && /^K-[A-Z0-9-]+\.md$/.test(fileName) ? fileName.slice(0, -3) : null);
    return {
      id:source, source, title:parsed.title ?? fileName, kind:root.kind, scope:root.scope,
      summary:parsed.summary, lifecycle_state:parsed.lifecycle, projection_state:parsed.projection,
      digest:createHash('sha256').update(bytes).digest('hex'), bytes:bytes.length,
      updated_at:new Date((await stat(file)).mtimeMs).toISOString(), read_at:now().toISOString(),
      ...(moduleId ? { module_id:moduleId } : {}),
      ...(root.kind === 'module_contract' ? { baseline:parsed.baseline } : {}),
      sections:parsed.sections,
    };
  }

  async function readRecords(project, _invocation, selection = {}) {
    if (!project || !text(project.projectId ?? '', 160)) throw new TypeError('records project identity required');
    if (selection.id !== undefined) {
      if (!safeId(selection.id)) throw new TypeError('invalid record id');
      const file = resolve(base, selection.id), realBase = await realpath(base);
      if (!inside(realBase, file)) throw new TypeError('record outside configured roots');
      const allowed = config.some(root => inside(root.dir, file));
      if (!allowed) throw new TypeError('record outside configured roots');
      let real;
      try { real = await realpath(file); } catch { throw new TypeError('record not found'); }
      if (!inside(realBase, real) || !config.some(root => inside(root.dir, real))) throw new TypeError('record outside configured roots');
      const info = await stat(real);
      if (!info.isFile() || info.size > maxBodyBytes) throw new TypeError('record body too large or not a file');
      const bytes = await readFile(real);
      const parsed = parseMarkdown(bytes.toString('utf8'));
      const digest = createHash('sha256').update(bytes).digest('hex');
      return {
        ...(await readRecord(real, config.find(root => inside(root.dir, real)))),
        projectId:project.projectId, digest, body:bytes.toString('utf8'), sections:parsed.sections,
        changed: typeof selection.expected_digest === 'string' && selection.expected_digest !== digest,
      };
    }
    const records = [], coverage = [];
    for (const root of config) {
      const listed = await listRoot(root);
      coverage.push(listed.coverage);
      for (const file of listed.files) {
        if (records.length >= maxFiles) {
          listed.coverage.state = 'partial';
          listed.coverage.reason = '超过记录总数上限，剩余文件未列出';
          break;
        }
        try { records.push(await readRecord(file, root)); }
        catch { listed.coverage.state = 'partial'; listed.coverage.reason = '部分文件无法读取'; }
      }
    }
    const state = coverage.every(item => item.state === 'available') ? 'complete'
      : coverage.some(item => item.state === 'available' || item.state === 'partial') ? 'partial' : 'unavailable';
    return {
      projectId:project.projectId, generated_at:now().toISOString(),
      coverage:{ state, roots:coverage }, records,
    };
  }
  return readRecords;
}

function parseMarkdown(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').split('\n');
  let index = 0, front = {};
  if (lines[0]?.trim() === '---') {
    for (index = 1; index < Math.min(lines.length, 80); index += 1) {
      if (lines[index].trim() === '---') { index += 1; break; }
      const match = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(lines[index]);
      if (match) front[match[1]] = match[2].trim();
    }
  }
  let title = front.title ?? null, summary = null, headingCount = 0;
  const sections = [];
  for (let line = index; line < lines.length; line += 1) {
    const value = lines[line];
    if (!title && /^#\s+/.test(value)) { title = value.replace(/^#\s+/, '').trim().slice(0, 240); continue; }
    if (/^#{2,3}\s+/.test(value)) {
      headingCount += 1;
      sections.push({ id:`section-${headingCount}`, title:value.replace(/^#{2,3}\s+/, '').trim().slice(0, 240), line:line + 1 });
      continue;
    }
    if (!summary && value.trim() && !/^#/.test(value) && !/^[-*|>`]/.test(value.trim())) summary = value.trim().slice(0, 300);
  }
  const lifecycle = LIFECYCLE.has(front.lifecycle_state) ? front.lifecycle_state : 'unknown';
  const projection = PROJECTION.has(front.projection_state) ? front.projection_state : 'unknown';
  const moduleId = /^K-[A-Z0-9-]+$/.test(front.module_id ?? '') ? front.module_id : null;
  const baseline = front.baseline ? { state:'declared', based_on:front.baseline.slice(0, 80), current:front.baseline_current?.slice(0, 80) ?? null }
    : { state:'undeclared', based_on:null, current:null };
  return { title, summary, lifecycle, projection, moduleId, baseline, sections };
}

export function validateRecordsProjection(raw, project) {
  if (raw == null) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.projectId !== project.projectId) throw new TypeError('records project scope mismatch');
  if (!text(raw.generated_at, 60) || !raw.coverage || typeof raw.coverage !== 'object') throw new TypeError('records watermark required');
  if (!['complete','partial','unavailable'].includes(raw.coverage.state) || !Array.isArray(raw.coverage.roots) || raw.coverage.roots.length > 16) throw new TypeError('invalid records coverage');
  if (!Array.isArray(raw.records) || raw.records.length > 1000) throw new TypeError('bounded records required');
  const ids = new Set();
  const copy = structuredClone(raw);
  for (const root of copy.coverage.roots) {
    if (!RECORD_KINDS.includes(root.kind) || !RECORD_SCOPES.includes(root.scope) || !['available','partial','missing','unavailable'].includes(root.state)) throw new TypeError('invalid records coverage root');
    if (!Number.isInteger(root.count) || root.count < 0 || root.count > 2000) throw new TypeError('invalid records coverage count');
  }
  for (const record of copy.records) {
    for (const key of ['id','source','title']) if (!text(record[key], key === 'title' ? 240 : 512)) throw new TypeError('records text fields required');
    if (ids.has(record.id) || !safeId(record.id)) throw new TypeError('unique safe record ids required');
    ids.add(record.id);
    if (!RECORD_KINDS.includes(record.kind) || !RECORD_SCOPES.includes(record.scope)) throw new TypeError('invalid record kind or scope');
    if (!LIFECYCLE.has(record.lifecycle_state) || !PROJECTION.has(record.projection_state)) throw new TypeError('invalid record state');
    if (!SHA256.test(record.digest ?? '') || !Number.isInteger(record.bytes) || record.bytes < 0 || record.bytes > 524288) throw new TypeError('invalid record digest or size');
    if (!text(record.updated_at, 60) || !text(record.read_at, 60) || !slate(record.summary, 2000)) throw new TypeError('invalid record timestamps or summary');
    if (record.module_id !== undefined && !/^K-[A-Z0-9-]+$/.test(record.module_id)) throw new TypeError('invalid module id');
    if (!Array.isArray(record.sections) || record.sections.length > 200 || record.sections.some(section => !text(section.id, 80) || !text(section.title, 240) || !Number.isInteger(section.line))) throw new TypeError('invalid record sections');
    if (record.baseline !== undefined && (!record.baseline || !['declared','undeclared'].includes(record.baseline.state))) throw new TypeError('invalid module baseline');
  }
  if (Buffer.byteLength(JSON.stringify(copy)) > 2097152) throw new TypeError('records projection too large');
  return copy;
}

export function validateRecordBody(raw, project) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.projectId !== project.projectId) throw new TypeError('record body project scope mismatch');
  if (!safeId(raw.id ?? '') || !SHA256.test(raw.digest ?? '') || typeof raw.body !== 'string') throw new TypeError('invalid record body');
  if (Buffer.byteLength(raw.body) > 524288) throw new TypeError('record body too large');
  if (!Array.isArray(raw.sections) || raw.sections.length > 200) throw new TypeError('invalid record body sections');
  if (typeof raw.changed !== 'boolean') throw new TypeError('record body must declare change state');
  const copy = structuredClone(raw);
  if (!text(copy.source, 512) || !text(copy.title, 240) || !text(copy.read_at, 60)) throw new TypeError('record body metadata required');
  return copy;
}
