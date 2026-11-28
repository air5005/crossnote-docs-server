import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';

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
  const { parseDocument } = await import('yaml');
  let text;
  try {
    text = await readFile(filename, 'utf8');
  } catch (error) {
    if (!allowNew || error.code !== 'ENOENT') throw error;
    text = '';
  }
  const document = parseDocument(text);
  if (document.errors.length) throw new Error(`配置文件 ${filename} 无效：${document.errors[0].message}`);
  return document;
}

export async function loadConfig(filename) {
  const absolute = path.resolve(filename);
  const document = await readConfigDocument(absolute);
  return normalizeConfig(document.toJS(), path.dirname(absolute));
}

export async function writeConfig(filename, value) {
  const absolute = path.resolve(filename);
  const directory = path.dirname(absolute);
  const config = normalizeConfig(value, directory);
  const document = await readConfigDocument(absolute, true);
  normalizeConfig(document.toJS(), directory);
  for (const [key, item] of Object.entries(config)) document.set(key, item);

  await mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.crossnote-config-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, document.toString(), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    await rename(temporary, absolute);
  } finally {
    await rm(temporary, { force: true });
  }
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
