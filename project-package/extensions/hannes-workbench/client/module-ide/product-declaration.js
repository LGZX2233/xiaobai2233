import { list, truncate } from './format.js';

export const productDeclarationExample = '```product-progress\n{\n  "schema": "product-progress/1",\n  "objects": [{"id": "component", "title": "对象名称", "kind": "部件", "status": "待核对"}]\n}\n```';

const named = value => typeof value === 'string' && Boolean(value.trim());
const acceptedId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);

export function parseProductDeclaration(body) {
  const empty = { objects: [], invalid: false, value: null };
  if (typeof body !== 'string') return empty;
  const openings = [...body.matchAll(/^```product-progress[ \t]*\r?$/gm)];
  if (!openings.length) return empty;
  const block = /^```product-progress[ \t]*(\r?\n)([\s\S]*?)^[ \t]*```[ \t]*\r?$/m.exec(body);
  if (!block || openings.length !== 1) return { ...empty, invalid: true };
  try {
    const value = JSON.parse(block[2]);
    if (value?.schema !== 'product-progress/1' || !Array.isArray(value.objects)) return { ...empty, invalid: true };
    const seen = new Set();
    const objects = [];
    let invalid = false;
    for (const object of value.objects) {
      if (!acceptedId(object?.id) || !named(object.title) || seen.has(object.id)) {
        invalid = true;
        continue;
      }
      seen.add(object.id);
      objects.push({
        id: object.id, title: truncate(object.title, 100), kind: named(object.kind) ? truncate(object.kind, 40) : null,
        status: named(object.status) ? truncate(object.status, 120) : null,
        description: named(object.description) ? truncate(object.description, 480) : null,
        criterionIds: list(object.criterionIds).filter(named),
        moduleIds: list(object.moduleIds).filter(acceptedId),
        workIds: list(object.workIds).filter(acceptedId),
        dependsOn: list(object.dependsOn).filter(acceptedId),
        evidence: list(object.evidence).filter(item => acceptedId(item?.workId) && acceptedId(item?.outcomeId)),
      });
    }
    const length = block[0].indexOf('\n') + 1;
    const contentStart = block.index + length;
    return { objects, invalid, value, contentStart, contentEnd: contentStart + block[2].length, newline: block[1] };
  } catch {
    return { ...empty, invalid: true };
  }
}

// Read token spans after JSON.parse has checked the grammar. Patching the one
// field or array element preserves other fields byte for byte, including numbers
// whose precision the browser cannot represent and the author's formatting.
function jsonSpans(content) {
  const tokens = content.matchAll(/"(?:[^"\\]|\\[\s\S])*"|[{}[\],:]|[^\s{}[\],:]+/g);
  const open = [];
  let root;
  for (const token of tokens) {
    const [text] = token;
    const parent = open.at(-1);
    if (text === ',' || text === ':') continue;
    if (text === ']' || text === '}') {
      open.pop().end = token.index + 1;
      continue;
    }
    if (parent?.items instanceof Map && parent.key == null) {
      parent.key = JSON.parse(text);
      continue;
    }
    const node = { start: token.index, end: token.index + text.length };
    if (parent?.items instanceof Map) {
      parent.items.set(parent.key, node);
      parent.key = null;
    } else if (parent) parent.items.push(node);
    else root = node;
    if (text === '{' || text === '[') {
      node.items = text === '{' ? new Map() : [];
      open.push(node);
    }
  }
  return root;
}

export function reviseProductDeclaration(body, change) {
  const declaration = parseProductDeclaration(body);
  if (declaration.invalid) throw new Error('产品对象区块有格式问题，请先在项目资料中核对原文。');
  const text = (value, limit) => {
    if (typeof value !== 'string' || Array.from(value.trim()).length > limit) throw new Error(`每项内容最多填写 ${limit} 字。`);
    return value.trim();
  };
  if (!acceptedId(change?.id)) throw new Error('产品对象编号无法核对。');
  const index = declaration.objects.findIndex(object => object.id === change.id);
  const status = text(change.status, 120);
  let object;
  if (change.mode === 'create') {
    const title = text(change.title, 100);
    if (!title || index !== -1) throw new Error('请填写对象名称，并使用一个尚未登记的对象编号。');
    const kind = text(change.kind, 40);
    const description = text(change.description, 480);
    const dependsOn = [...new Set(list(change.dependsOn))];
    if (dependsOn.some(id => !declaration.objects.some(node => node.id === id))) {
      throw new Error('所选依赖已变化，请核对当前产品对象。');
    }
    object = { id: change.id, title, ...(kind && { kind }), ...(status && { status }),
      ...(description && { description }), ...(dependsOn.length && { dependsOn }) };
  } else if (change.mode !== 'status' || index === -1 || !status) {
    throw new Error('请选择已登记的产品对象并填写状态。');
  } else if (declaration.value.objects[index].status === status) {
    return body;
  }
  if (!declaration.value) {
    const newline = body.includes('\r\n') ? '\r\n' : '\n';
    const separator = body.endsWith(newline + newline) ? '' : body.endsWith(newline) ? newline : newline + newline;
    return body + (body ? separator : '') + ['```product-progress',
      JSON.stringify({ schema: 'product-progress/1', objects: [object] }, null, 2).replaceAll('\n', newline), '```'].join(newline);
  }
  const { contentStart, contentEnd } = declaration;
  const content = body.slice(contentStart, contentEnd);
  const array = jsonSpans(content).items.get('objects');
  const insert = (start, end, value) => body.slice(0, contentStart + start) + value + body.slice(contentStart + end);
  if (object) {
    const at = array.items.at(-1)?.end ?? array.start + 1;
    const prefix = array.items.length ? ',' + declaration.newline : declaration.newline;
    const suffix = content[at] === ']' ? declaration.newline + '  ' : '';
    return insert(at, at, prefix + '    ' + JSON.stringify(object) + suffix);
  }
  const existing = array.items[index];
  const field = existing.items.get('status');
  if (field) return insert(field.start, field.end, JSON.stringify(status));
  const at = existing.start + 1;
  return insert(at, at, '"status":' + JSON.stringify(status) + ',');
}
