import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import {
  crossPlatformConversationKey, crossPlatformConversationLimit, crossPlatformConversationSchema,
  handoffConflictCode, parseCrossPlatformVersion, validCrossPlatformConversation,
} from '../client/cross-platform-conversations.js';

const filename = 'conversations.json';
const limit = 512 * 1024;
const utf8 = new TextDecoder('utf-8', {fatal: true});
const noFollow = constants.O_NOFOLLOW ?? 0;
const issue = code => Object.assign(new Error(code), {code});
const stat = path => lstat(path, {bigint:true}).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const same = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
const regular = info => info?.isFile() && info.nlink === 1n;

async function verify(path, expected) {
  const actual = await realpath(path);
  if (relative(path, actual) || !same(expected, await stat(path))) throw issue('PERMISSION_DENIED');
}

async function anchorDirectory(root, create = false) {
  if (typeof root !== 'string' || !isAbsolute(root)) throw issue('PERMISSION_DENIED');
  const base = resolve(root);
  const rootInfo = await stat(base);
  if (!rootInfo?.isDirectory()) throw issue('PERMISSION_DENIED');
  await verify(base, rootInfo);
  const path = join(base, '.xiaobai');
  if (create && !await stat(path)) {
    await mkdir(path).catch(error => { if (error.code !== 'EEXIST') throw error; });
  }
  const info = await stat(path);
  if (!info) return null;
  if (!info.isDirectory()) throw issue('PERMISSION_DENIED');
  await verify(path, info);
  return {path, info};
}

async function readAnchors(directory) {
  const path = join(directory.path, filename);
  await verify(directory.path, directory.info);
  const info = await stat(path);
  if (!info) return {entries: [], info: null};
  if (!regular(info)) throw issue('PERMISSION_DENIED');
  if (info.size > limit) throw issue('INVALID_CONVERSATION_INDEX');
  const file = await open(path, constants.O_RDONLY | noFollow | (constants.O_NONBLOCK ?? 0));
  let bytes;
  try {
    const opened = await file.stat({bigint:true});
    if (!regular(opened) || !same(info, opened) || opened.size > limit) throw issue('PERMISSION_DENIED');
    await verify(path, opened);
    const buffer = Buffer.alloc(Number(opened.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const {bytesRead} = await file.read(buffer, length, buffer.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    const after = await stat(path);
    await verify(directory.path, directory.info);
    if (!regular(after) || !same(opened, after) || after.mtimeNs !== opened.mtimeNs ||
        after.size !== opened.size || BigInt(length) !== opened.size) throw issue('CONVERSATION_INDEX_CHANGED');
    bytes = buffer.subarray(0, length);
  } finally {
    await file.close();
  }
  let value;
  try { value = JSON.parse(utf8.decode(bytes)); }
  catch { throw issue('INVALID_CONVERSATION_INDEX'); }
  const entries = value?.entries;
  if (value?.schema !== crossPlatformConversationSchema || !Array.isArray(entries) ||
      entries.length > crossPlatformConversationLimit || !entries.every(entry => validCrossPlatformConversation(entry)) ||
      new Set(entries.map(crossPlatformConversationKey)).size !== entries.length ||
      new Set(entries.map(entry => entry.id)).size !== entries.length ||
      new Set(entries.map(entry => entry.dateCode + '#' + entry.sequence)).size !== entries.length) {
    throw issue('INVALID_CONVERSATION_INDEX');
  }
  return {entries, info};
}

export async function readCrossPlatformConversations(root, moduleId, moduleNamespace) {
  try {
    const directory = await anchorDirectory(root);
    const entries = directory ? (await readAnchors(directory)).entries : [];
    return {status:'available', items:entries.filter(entry => entry.moduleId === moduleId && entry.moduleNamespace === moduleNamespace)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.sequence - a.sequence)};
  } catch (error) {
    return {status:'unavailable', items:[], code:error.code ?? 'CONVERSATION_INDEX_UNAVAILABLE'};
  }
}

function updateAnchors(entries, input, expectedRevision, now) {
  const key = crossPlatformConversationKey(input);
  const at = entries.findIndex(entry => crossPlatformConversationKey(entry) === key);
  const previous = entries[at];
  const revision = previous ? previous.revision ?? 1 : null;
  if ((expectedRevision ?? null) !== revision) throw issue(handoffConflictCode);
  if (!previous && entries.length >= crossPlatformConversationLimit) throw issue('CONVERSATION_INDEX_FULL');
  const updatedAt = now.toISOString();
  const dateCode = previous?.dateCode ?? updatedAt.slice(5, 10);
  const sequence = previous?.sequence ?? 1 + entries.reduce((last, entry) =>
    entry.dateCode === dateCode ? Math.max(last, entry.sequence) : last, 0);
  const id = previous?.id ?? createHash('sha256').update(key).digest('hex');
  const continuedFrom = input.continuedFrom ?? previous?.continuedFrom ?? null;
  if (continuedFrom !== null && continuedFrom !== previous?.continuedFrom) {
    const byId = new Map(entries.map(entry => [entry.id, entry]));
    const visited = new Set([id]);
    for (let cursor = continuedFrom; cursor !== null;) {
      const parent = byId.get(cursor);
      if (visited.has(cursor) || parent?.moduleId !== input.moduleId ||
          parent.moduleNamespace !== input.moduleNamespace) throw issue('INVALID_INPUT');
      visited.add(cursor);
      cursor = parent.continuedFrom;
    }
  }
  const entry = {...input, id, sourceHost:previous?.sourceHost ?? input.sourceHost, dateCode, sequence,
    basisVersion:parseCrossPlatformVersion(input.basisVersion), continuedFrom, updatedAt, revision:(revision ?? 0) + 1};
  if (!validCrossPlatformConversation(entry)) throw issue('INVALID_INPUT');
  if (previous) entries[at] = entry;
  else entries.push(entry);
  return entry;
}

async function removeOwned(directory, path, info) {
  try {
    await verify(directory.path, directory.info);
    if (same(info, await stat(path))) await unlink(path);
  } catch { /* An external directory change must never redirect cleanup. */ }
}

async function publish(directory, entries, before) {
  const path = join(directory.path, filename);
  const staging = join(directory.path, '.conversations-' + randomUUID() + '.tmp');
  const bytes = Buffer.from(JSON.stringify({schema:crossPlatformConversationSchema, entries}, null, 2) + '\n');
  if (bytes.length > limit) throw issue('CONVERSATION_INDEX_FULL');
  await verify(directory.path, directory.info);
  const handle = await open(staging, 'wx', 0o600);
  let staged;
  try {
    try {
      staged = await handle.stat({bigint:true});
      await verify(staging, staged);
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await verify(directory.path, directory.info);
    await verify(staging, staged);
    const current = await stat(path);
    if (before ? !regular(current) || !same(before, current) || before.mtimeNs !== current.mtimeNs ||
          before.size !== current.size : current !== null) throw issue('CONVERSATION_INDEX_CHANGED');
    await rename(staging, path);
    await verify(path, staged);
  } finally {
    await removeOwned(directory, staging, staged);
  }
}

// Callers authorize the project and source conversation before invoking this effect.
export async function saveCrossPlatformConversation(root, input, now = new Date()) {
  if (!validCrossPlatformConversation(input, {saved:false})) throw issue('INVALID_INPUT');
  const {expectedRevision, ...anchor} = input;
  const directory = await anchorDirectory(root, true);
  const lockPath = join(directory.path, '.conversations.lock');
  const lock = await open(lockPath, 'wx', 0o600).catch(error => {
    if (error.code === 'EEXIST') throw issue('CONVERSATION_INDEX_BUSY');
    throw error;
  });
  let locked;
  try {
    locked = await lock.stat({bigint:true});
    await verify(lockPath, locked);
    const {entries, info} = await readAnchors(directory);
    const entry = updateAnchors(entries, anchor, expectedRevision, now);
    await verify(lockPath, locked);
    await publish(directory, entries, info);
    return entry;
  } finally {
    try { await lock.close(); }
    finally { await removeOwned(directory, lockPath, locked); }
  }
}
