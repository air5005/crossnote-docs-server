import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { isSeq, parseDocument } from 'yaml';

function normalizeConfig(value, baseDirectory) {
  if (value === null) value = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('YAML 配置需要一个顶层映射');

  const host = value.host ?? '127.0.0.1';
  if (typeof host !== 'string' || !isIP(host) || host.includes('%')) {
    throw new Error('host 需要 IPv4 或 IPv6 地址（例如 192.168.1.179 或 0.0.0.0）');
  }
  const port = value.port ?? 8080;
  if ((typeof port !== 'number' && typeof port !== 'string') || !/^\d+$/.test(String(port)) || Number(port) > 65535) {
    throw new Error('port 必须是 0 到 65535 之间的整数');
  }
  const directories = value.directories ?? [];
  if (!Array.isArray(directories) || directories.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.includes('\0'))) {
    throw new Error('directories 需要一个由目录路径组成的列表');
  }
  return { host, port: Number(port), directories: directories.map((entry) => path.resolve(baseDirectory, entry)) };
}

async function readConfigDocument(filename, allowNew = false) {
  let text;
  try {
    text = await readFile(filename, 'utf8');
  } catch (error) {
    if (!allowNew || error.code !== 'ENOENT') throw error;
    text = '';
  }
  const document = parseDocument(text, { logLevel: 'silent' });
  if (document.errors.length) {
    const line = document.errors[0].linePos?.[0]?.line;
    throw new Error(`YAML 配置无效${line ? '（第 ' + line + ' 行）' : ''}`);
  }
  let values;
  try {
    values = document.toJS() ?? {};
  } catch {
    // YAML diagnostics can include the value of a credential or other setting.
    throw new Error('YAML 配置包含无效的引用');
  }
  const local = normalizeConfig(values, path.dirname(filename));
  return { document, values, local };
}

export async function loadConfig(filename) {
  const absolute = path.resolve(filename);
  return (await readConfigDocument(absolute)).local;
}

// Both the service and the manager's config CLI can write the same YAML.
// Publish a populated directory atomically so every visible owner has an ID.
const ownerPrefix = Buffer.from(hostname()).toString('base64url') + '.';

async function releaseLock(directory, owner) {
  if (owner) await rm(path.join(directory, owner), { force: true });
  try {
    await rmdir(directory);
  } catch (error) {
    // A contender may already have replaced the empty directory with its own.
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

async function clearAbandonedLock(directory) {
  let names;
  try {
    names = await readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!names.length) return releaseLock(directory);
  const [owner] = names;
  if (names.length !== 1 || !owner.startsWith(ownerPrefix)) return;
  const match = /^(\d+)\.[\da-f-]{36}$/.exec(owner.slice(ownerPrefix.length));
  if (!match) return;
  try {
    process.kill(Number(match[1]), 0);
  } catch (error) {
    if (error.code === 'ESRCH') await releaseLock(directory, owner);
  }
}

async function withConfigLock(filename, operation) {
  const directory = path.dirname(filename);
  const lock = filename + '.crossnote-lock';
  const token = randomUUID();
  const owner = ownerPrefix + process.pid + '.' + token;
  const candidate = path.join(directory, '.crossnote-lock-' + token);
  await mkdir(directory, { recursive: true });
  await mkdir(candidate, { mode: 0o700 });
  let acquired = false;
  try {
    await writeFile(path.join(candidate, owner), '', { mode: 0o600, flag: 'wx' });
    const deadline = Date.now() + 8000;
    while (!acquired) {
      try {
        await rename(candidate, lock);
        acquired = true;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
        if (Date.now() >= deadline) throw new Error('配置文件正被使用，请稍后重试');
        await clearAbandonedLock(lock);
        await delay(35);
      }
    }
    return await operation();
  } finally {
    await releaseLock(acquired ? lock : candidate, owner);
  }
}

function setConfigField(document, key, previous, next) {
  if (isDeepStrictEqual(previous, next)) return;
  const sequence = document.get(key, true);
  if (!isSeq(sequence) || !Array.isArray(next)) {
    document.set(key, next);
    return;
  }
  // Keep the YAML nodes (and comments) of unchanged paths and node profiles.
  const itemKey = (item) => item?.id ?? item;
  const oldIndexes = new Map(previous.map((item, index) => [itemKey(item), index]));
  sequence.items = next.map((item) => {
    const index = oldIndexes.get(itemKey(item));
    return index !== undefined && isDeepStrictEqual(previous[index], item)
      ? sequence.items[index] : document.createNode(item);
  });
}

async function updateConfigDocument(filename, edit) {
  let absolute = path.resolve(filename);
  try {
    absolute = await realpath(absolute);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const entry = await lstat(absolute).catch((cause) => {
      if (cause.code !== 'ENOENT') throw cause;
    });
    if (entry?.isSymbolicLink()) throw new Error('配置文件的链接目标不存在');
  }
  return withConfigLock(absolute, async () => {
    const { document, values } = await readConfigDocument(absolute, true);
    const changes = await edit(values);
    if (!changes) return values;
    for (const [key, item] of Object.entries(changes)) setConfigField(document, key, values[key], item);
    const temporary = path.join(path.dirname(absolute), `.crossnote-config-${randomUUID()}.tmp`);
    try {
      await writeFile(temporary, document.toString(), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      await rename(temporary, absolute);
    } finally {
      await rm(temporary, { force: true });
    }
    return { ...values, ...changes };
  });
}

export async function writeConfig(filename, value) {
  const config = normalizeConfig(value, path.dirname(path.resolve(filename)));
  await updateConfigDocument(filename, () => config);
}

function remoteNodes(values) {
  if (values.remoteNodes !== undefined && !Array.isArray(values.remoteNodes)) {
    throw new Error('remoteNodes 需要一个节点列表');
  }
  return values.remoteNodes;
}

export async function readRemoteNodes(filename) {
  const { values } = await readConfigDocument(path.resolve(filename), true);
  return remoteNodes(values);
}

export async function updateRemoteNodes(filename, update) {
  const values = await updateConfigDocument(filename, async (current) => {
    const next = await update(structuredClone(remoteNodes(current)));
    if (next === undefined) return;
    if (!Array.isArray(next)) throw new Error('remoteNodes 需要一个节点列表');
    return { remoteNodes: next };
  });
  return values.remoteNodes;
}

export async function resolveSettings(options, positionals, { allowEmpty = false } = {}) {
  const config = options.config ? await loadConfig(options.config) : normalizeConfig(null, process.cwd());
  const settings = normalizeConfig({
    host: options.host ?? config.host,
    port: options.port ?? config.port,
    directories: [...config.directories, ...positionals],
  }, process.cwd());
  if (!settings.directories.length && !allowEmpty) throw new Error('请指定至少一个文档目录');

  const roots = new Map();
  for (const directory of settings.directories) {
    try {
      const actual = await realpath(directory);
      if (!(await stat(actual)).isDirectory()) throw new Error('路径不是目录');
      const key = process.platform === 'win32' ? actual.toLowerCase() : actual;
      roots.set(key, actual);
    } catch (error) {
      throw new Error(`无法使用文档目录 ${directory}：${error.message}`);
    }
  }
  return { ...settings, directories: [...roots.values()] };
}
