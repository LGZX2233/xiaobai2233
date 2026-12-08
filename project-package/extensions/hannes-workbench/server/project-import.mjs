import { execFile } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, normalize, win32 } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const core = 'project_kernel.portable_project';
const binding = 'project_kernel.interfaces.headless.portable_binding';
export const projectImportBodyLimit = 512 * 1024;
const projectImportResultLimit = 8 * 1024 * 1024;
export const hannesServiceResultLimit = 1024 * 1024;

const fields = Object.freeze({
  inspect: ['previewId', 'previewToken', 'selection', 'refresh'],
  read: ['path', 'locator', 'previewId', 'previewToken', 'structureId'],
  save: ['previewId', 'previewToken', 'operationKey', 'selection'],
  export: ['previewId', 'previewToken', 'operationKey', 'selection'],
  open: ['structureId'],
  bind: ['structureId', 'manifestSha256'],
  transfer: ['resultId', 'offset'],
});
const operations = Object.keys(fields);
const id = {type: 'string', minLength: 1, maxLength: 200};
export const projectImportSchema = {
  type: 'object', additionalProperties: false,
  required: ['project_key', 'project_id', 'store_id', 'operation', 'input'],
  properties: {
    project_key: {type: 'string', pattern: '^[A-Za-z0-9_-]{1,80}$'},
    project_id: id, store_id: id,
    operation: {type: 'string', enum: operations},
    input: {type: 'object'},
  },
};
export const projectDetailsSchema = {
  ...projectImportSchema,
  properties: {...projectImportSchema.properties,
    operation: {type: 'string', enum: ['record', 'directory', 'module-records', 'module-record-source', 'module-record-transfer']}},
};

const own = (value, key) => Object.hasOwn(value, key);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 200;
const relative = value => typeof value === 'string' && value.length > 0 && value.length <= 1000 &&
  !isAbsolute(value) && !win32.isAbsolute(value) && !/[\x00-\x1f\\:]/.test(value) &&
  value.split('/').every(part => part && part !== '.' && part !== '..');
const validPair = input => identifier(input.previewId) && typeof input.previewToken === 'string' && Boolean(input.previewToken);
export const isProjectImportMutation = operation => operation === 'save' || operation === 'bind';

export function projectImportProblem(status, code, message) {
  return {status, writable: false, items: [], issues: [{code, message}]};
}

export function validateProjectImportRequest(request) {
  if (!object(request) || Object.keys(request).length !== 5 || !Object.keys(request).every(key => own(projectImportSchema.properties, key))
    || !/^[A-Za-z0-9_-]{1,80}$/.test(typeof request.project_key === 'string' ? request.project_key : '')
    || !identifier(request.project_id) || !identifier(request.store_id) || typeof request.operation !== 'string'
    || !own(fields, request.operation) || !object(request.input)) return false;
  const {operation, input} = request;
  if (Object.keys(input).some(key => key !== 'manifestPath' && !fields[operation].includes(key)) ||
    Buffer.byteLength(JSON.stringify(request)) > projectImportBodyLimit) return false;
  if (own(input, 'manifestPath') && !relative(input.manifestPath)) return false;
  const writesFiles = operation === 'save' || operation === 'export';
  if ((own(input, 'previewId') || own(input, 'previewToken') || writesFiles) && !validPair(input)) return false;
  if (own(input, 'selection') && !object(input.selection)) return false;
  if (operation === 'inspect' && own(input, 'selection') && !validPair(input)) return false;
  if (own(input, 'refresh') && (typeof input.refresh !== 'boolean' || !validPair(input))) return false;
  if ((own(input, 'structureId') || operation === 'bind') && !identifier(input.structureId)) return false;
  if (operation === 'bind' && (typeof input.manifestSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(input.manifestSha256))) return false;
  if (operation === 'transfer' && (typeof input.resultId !== 'string' || !/^[0-9a-f]{32}$/.test(input.resultId) ||
      !Number.isSafeInteger(input.offset) || input.offset < 0)) return false;
  if (writesFiles && !identifier(input.operationKey)) return false;
  if (operation === 'read' && !relative(input.path)) return false;
  if (own(input, 'locator') && (typeof input.locator !== 'string' || !input.locator.trim() ||
      input.locator.length > 1000 || /[\x00-\x1f]/.test(input.locator))) return false;
  return true;
}

export function createProjectImportTransfers() {
  const pages = new Map();
  const pageBytes = 600 * 1024;
  const expires = 90_000;
  let retainedBytes = 0;

  function forget(id) {
    retainedBytes -= pages.get(id).body.length;
    pages.delete(id);
  }

  function page(resultId, body, offset) {
    const end = Math.min(body.length, offset + pageBytes);
    return {status: 'transfer', resultId, length: body.length, nextOffset: end === body.length ? null : end,
      dataBase64: body.subarray(offset, end).toString('base64')};
  }

  return {
    first(scope, value) {
      const body = Buffer.from(JSON.stringify(value), 'utf8');
      if (body.length < hannesServiceResultLimit - 4096) return value;
      if (body.length > projectImportResultLimit) {
        return projectImportProblem('unavailable', 'RESULT_TOO_LARGE', '此次读取超过工作台的大小上限。请减少所选材料后重试。');
      }
      for (const [id, item] of pages) if (item.until < Date.now()) forget(id);
      while (pages.size >= 4 || retainedBytes + body.length > 2 * projectImportResultLimit) forget(pages.keys().next().value);
      const resultId = randomBytes(16).toString('hex');
      pages.set(resultId, {scope, body, until: Date.now() + expires});
      retainedBytes += body.length;
      return page(resultId, body, 0);
    },
    next(scope, {resultId, offset}) {
      const entry = pages.get(resultId);
      if (!entry || entry.scope !== scope || entry.until < Date.now() || offset < pageBytes || offset >= entry.body.length ||
          offset % pageBytes !== 0) {
        return projectImportProblem('unavailable', 'RESULT_EXPIRED', '此读取结果已过期。请重新读取项目材料。');
      }
      return page(resultId, entry.body, offset);
    },
  };
}

export async function projectImportDeployment(project) {
  const configured = project.projectImport;
  if (!object(configured) || ![configured.root, project.python, project.cwd, project.hostConfig].every(path =>
    typeof path === 'string' && isAbsolute(path)) || !identifier(project.storeId)) return null;
  const writeActorIds = configured.writeActorIds ?? [];
  if (Object.keys(configured).some(key => !['root', 'writeActorIds'].includes(key)) ||
    !Array.isArray(writeActorIds) || writeActorIds.length > 100 || !writeActorIds.every(identifier)) return null;
  try {
    const root = await realpath(configured.root);
    return (await stat(root)).isDirectory() ? {root, writeActorIds} : null;
  } catch {
    return null;
  }
}

export async function projectImportKernelConfig(path, projectId, storeId) {
  const value = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  if (value.project_id !== projectId || value.store_id !== storeId ||
      !Array.isArray(value.capabilities) || !value.capabilities.includes('project.read') || !identifier(value.principal)) return null;
  return value;
}

const directoryFields = {kind: 'kind', search: 'search', cursor: 'cursor', limit: 'limit', as_of_seq: 'as_of',
  moduleId: 'module_id', workId: 'work_id', direction: 'direction'};
const pinnedFields = ['project_id', 'object_type', 'object_id', 'revision_id', 'digest'];

export async function readImportedProject(project, invocation, operation, input = {}) {
  try {
    let request;
    if (operation === 'workspace') request = {};
    else if (operation === 'record' && object(input) && Object.keys(input).every(key => ['ref', 'as_of_seq'].includes(key)) &&
        object(input.ref) && Object.keys(input.ref).length === pinnedFields.length &&
        pinnedFields.every(key => identifier(input.ref[key])) && input.ref.project_id === project.projectId &&
        /^[0-9a-f]{64}$/.test(input.ref.digest)) request = {ref: input.ref, as_of: input.as_of_seq};
    else if (operation === 'directory' && object(input) && Object.keys(input).every(key => own(directoryFields, key))) {
      request = Object.fromEntries(Object.entries(input).map(([key, value]) => [directoryFields[key], value]));
    } else return {status: 'unavailable', code: 'INVALID_INPUT', data: null};
    if (request.as_of !== undefined && !/^[0-9]{1,19}$/.test(request.as_of ?? '')) {
      return {status: 'unavailable', code: 'INVALID_INPUT', data: null};
    }
    const {python, cwd, hostConfig, projectId, storeId} = project;
    const result = await callPython({python, cwd, signal: invocation?.signal}, 'project_kernel.interfaces.headless.workbench_read',
      [operation, '--config', hostConfig, '--project-id', projectId, '--store-id', storeId], request);
    if (result.status === 'available' && (result.data?.projectId !== projectId || result.data?.storeId !== storeId)) return {status: 'unavailable', code: 'SCOPE_MISMATCH', data: null};
    return result;
  } catch {
    return {status: 'unavailable', code: 'WORKBENCH_UNAVAILABLE', data: null};
  }
}

async function callPython({python, cwd, signal}, module, args, input) {
  const job = execute(python, ['-B', '-m', module, ...args], {
    cwd, signal, encoding: 'utf8', timeout: 10_000, windowsHide: true, maxBuffer: projectImportResultLimit,
    env: {...process.env, PYTHONUTF8: '1'},
  });
  job.child.stdin.on('error', () => {});
  job.child.stdin.end(JSON.stringify(input));
  const value = JSON.parse((await job).stdout);
  if (!object(value) || !identifier(value.status)) throw new Error('invalid import receipt');
  return value;
}

function bindingProblem(code, message) {
  return {status: 'error', moduleMap: {}, issues: [{code, message}]};
}

const archiveFiles = `
import json, sys
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

folder = Path("project")
with ZipFile(sys.argv[1], "x", compression=ZIP_DEFLATED) as archive:
    for name in json.loads(sys.stdin.buffer.read().decode("utf-8")):
        path = folder / name
        archive.write(path, path.as_posix())
`;

async function downloadExport(context, run, payload) {
  const parent = await realpath(tmpdir());
  const temporary = await mkdtemp(join(parent, 'xiaobai-project-import-'));
  if (dirname(temporary) !== parent) throw new Error('unexpected export location');
  try {
    const exportRoot = join(temporary, 'project');
    await mkdir(exportRoot);
    const result = await run('save', {...payload, exportRoot});
    if (result.status !== 'exported' && !(result.status === 'partial' && result.exportFiles?.length)) return result;
    if (!Array.isArray(result.exportFiles) || !result.exportFiles.length || !result.exportFiles.every(relative) ||
        new Set(result.exportFiles).size !== result.exportFiles.length) throw new Error('invalid export inventory');
    const archive = join(temporary, 'xiaobai-project.zip');
    const job = execute(context.python, ['-I', '-B', '-c', archiveFiles, archive], {
      cwd: temporary, timeout: 10_000, maxBuffer: 32 * 1024, windowsHide: true,
    });
    job.child.stdin.on('error', () => {});
    job.child.stdin.end(JSON.stringify(result.exportFiles));
    await job;
    if ((await stat(archive)).size > 5 * 1024 * 1024) {
      return projectImportProblem('unavailable', 'DOWNLOAD_TOO_LARGE', '导出文件超过工作台下载上限。请减少本次选中的材料后重试。');
    }
    return {...result, download: {name: 'xiaobai-project.zip', mediaType: 'application/zip', dataBase64: (await readFile(archive)).toString('base64')}};
  } finally {
    await rm(temporary, {recursive: true, force: true, maxRetries: 2});
  }
}

export function createProjectImportBridge() {
  const secret = randomBytes(32);
  const additionalData = (scope, previewId) => Buffer.from(JSON.stringify([scope, previewId]), 'utf8');
  function seal(scope, previewId, token) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, nonce);
    cipher.setAAD(additionalData(scope, previewId));
    const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64url');
  }
  function unlock(scope, previewId, wrapped) {
    const raw = Buffer.from(wrapped, 'base64url');
    if (raw.length <= 28 || raw.toString('base64url') !== wrapped) throw new Error('invalid preview');
    const decipher = createDecipheriv('aes-256-gcm', secret, raw.subarray(0, 12));
    decipher.setAAD(additionalData(scope, previewId));
    decipher.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
  }

  return async function importProject(context, request, {trustedAnalysis} = {}) {
    const {operation, input} = request;
    const {projectId, storeId, configPath, sessionId, principal, writable} = context;
    try {
      const root = await realpath(context.root);
      const key = path => process.platform === 'win32' ? normalize(path).toLowerCase() : normalize(path);
      if (key(root) !== key(context.root)) {
        return projectImportProblem('conflict', 'PROJECT_ROOT_CHANGED', '工程目录已变化，请重新登记或打开项目。');
      }
      if (!(await stat(root)).isDirectory()) throw new Error('project root unavailable');
      const scope = [projectId, storeId, root, input.manifestPath ?? 'xiaobai.project.json'];
      const payload = {...input, root};
      if (trustedAnalysis !== undefined) {
        if (operation !== 'inspect' || !validPair(input) || !object(trustedAnalysis)) throw new Error('invalid trusted project analysis');
        payload.analysis = trustedAnalysis;
      }
      if (input.previewToken) {
        try { payload.previewToken = unlock(scope, input.previewId, input.previewToken); } catch {
          return {...projectImportProblem('conflict', 'PREVIEW_UNVERIFIED', '此预览已失效，请在当前项目重新识别材料。'), writable};
        }
      }
      const settled = isProjectImportMutation(operation) ? {...context, signal: undefined} : context;
      const run = (operation, input) => callPython(settled, core, [operation], input);
      const complete = value => value?.bindable === true && identifier(value.structure?.id) &&
        object(value.project) && Array.isArray(value.modules);
      async function mapModules(mode, receipt) {
        try {
          const mapped = await callPython(settled, binding, [mode, '--config', configPath, '--project-id', projectId,
            '--store-id', storeId, '--session-id', sessionId, '--principal-id', principal,
            ...(mode === 'apply' && context.hostAuthorizedWrite === true ? ['--host-authorized-write'] : [])], receipt);
          if (!object(mapped.moduleMap) || !Array.isArray(mapped.issues)) throw new Error('invalid binding receipt');
          return mapped;
        } catch {
          return bindingProblem('BINDING_UNVERIFIED', '暂未核对本机模块登记。可从工程清单重新读取登记状态。');
        }
      }
      if (operation === 'bind') {
        const saved = await run('open', {root, ...(input.manifestPath ? {manifestPath: input.manifestPath} : {})});
        if (!complete(saved) || saved.structure.id !== input.structureId || saved.manifestSha256 !== input.manifestSha256) {
          return {...projectImportProblem('conflict', 'STRUCTURE_CHANGED', '工程结构已更新，请重新读取后办理模块登记。'), writable};
        }
        return {...saved, binding: await mapModules('apply', saved), writable};
      }
      const result = operation === 'export' ? await downloadExport(context, run, payload) : await run(operation, payload);
      if (!Array.isArray(result.items) || !Array.isArray(result.issues)) throw new Error('invalid project receipt');
      if (identifier(result.previewId) && typeof result.previewToken === 'string' && result.previewToken) {
        result.previewToken = seal(scope, result.previewId, result.previewToken);
      }
      if (operation === 'open' && complete(result)) result.binding = await mapModules('status', result);
      if (operation === 'save' && result.status === 'saved') {
        result.binding = complete(result) ? await mapModules('apply', result) :
          bindingProblem('STRUCTURE_UNVERIFIED', '工程文件已保存。请重开项目清单后核对本机模块登记。');
      }
      return {...result, writable};
    } catch {
      return projectImportProblem(isProjectImportMutation(operation) ? 'unknown' : 'unavailable', 'IMPORT_UNVERIFIED',
        isProjectImportMutation(operation) ? '未收到完整写入结果。请重开工程核对清单和登记状态。' : '暂时无法读取工程材料，请重新打开当前项目。');
    }
  };
}
