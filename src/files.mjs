import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const types = new Map([
  ['.md', 'markdown'], ['.markdown', 'markdown'], ['.mdx', 'markdown'],
  ['.pdf', 'pdf'], ['.docx', 'docx'], ['.xlsx', 'xlsx'], ['.json', 'json'], ['.jsonl', 'jsonl'], ['.xmind', 'xmind'],
]);
export const searchLimit = 100;
export const maxRemoteFileBytes = 256 * 1024 * 1024;
const searchScanConcurrency = 16;
const searchOrder = new Intl.Collator('zh-CN', { numeric: true });

export const pdfType = 'application/pdf';
export const docxType = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function segments(relativePath) {
  if (typeof relativePath !== 'string') throw new HttpError(400, '缺少相对路径');
  if (relativePath === '') return [];
  const parts = relativePath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || /[\\:\x00-\x1f]/.test(part))) {
    throw new HttpError(400, '文件路径无效');
  }
  return parts;
}

function hidden(name) {
  return name.startsWith('.') || name.toLowerCase() === 'node_modules';
}

export function documentType(name) {
  return types.get(path.extname(name).toLowerCase());
}

function visibleEntryType(entry) {
  if (hidden(entry.name) || /[\\:\x00-\x1f]/.test(entry.name)) return;
  if (entry.isDirectory()) return 'directory';
  if (entry.isFile()) return documentType(entry.name);
}

function documentEntry(name, type, relativePath, directory) {
  const item = { name, path: relativePath ? `${relativePath}/${name}` : name, type };
  if (type === 'markdown') item.absolutePath = path.join(directory, name);
  return item;
}

export async function resolveDocument(root, relativePath) {
  const parts = segments(relativePath);
  if (parts.some(hidden)) throw new HttpError(404, '文件不存在');
  try {
    const absolutePath = await realpath(path.join(root, ...parts));
    if (!isInside(root, absolutePath) || path.relative(root, absolutePath).split(path.sep).some(hidden)) {
      throw new HttpError(404, '文件不存在');
    }
    const info = await stat(absolutePath);
    return { absolutePath, info, type: documentType(absolutePath) };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new HttpError(404, '文件不存在');
    }
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new HttpError(403, '没有读取权限');
    }
    throw error;
  }
}

export async function listDirectory(root, relativePath) {
  const directory = await resolveDocument(root, relativePath);
  if (!directory.info.isDirectory()) throw new HttpError(404, '目录不存在');
  const entries = (await readdir(directory.absolutePath, { withFileTypes: true }))
    .flatMap((entry) => {
      const type = visibleEntryType(entry);
      return type ? [documentEntry(entry.name, type, relativePath, directory.absolutePath)] : [];
    });
  entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory')
    || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  return { entries };
}

function searchText(value) {
  return value.normalize('NFC').toLowerCase();
}

async function scanDocuments(root) {
  const directories = [{ absolute: root, relative: '' }];
  const documents = [];
  while (directories.length) {
    const batch = directories.splice(-searchScanConcurrency);
    await Promise.all(batch.map(async ({ absolute, relative }) => {
      try {
        // A directory found by readdir may have been replaced by a link
        // while it was queued. Only scan it at its original physical path.
        const resolved = await realpath(absolute);
        if (!isInside(root, resolved) || path.relative(absolute, resolved)) return;
        const entries = await readdir(absolute, { withFileTypes: true });
        for (const entry of entries) {
          const type = visibleEntryType(entry);
          if (!type) continue;
          const item = documentEntry(entry.name, type, relative, absolute);
          if (type === 'directory') {
            directories.push({ absolute: path.join(absolute, entry.name), relative: item.path });
          } else {
            documents.push({ item, name: searchText(item.name), pathname: searchText(item.path) });
          }
        }
      } catch (error) {
        const unavailable = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'ELOOP'].includes(error.code);
        if (!relative || !unavailable) throw error;
      }
    }));
  }
  documents.sort((a, b) => searchOrder.compare(a.item.path, b.item.path));
  return documents;
}

function matchDocuments(documents, terms) {
  const nameMatches = [];
  const pathMatches = [];
  let totalMatches = 0;
  for (const { item, name, pathname } of documents) {
    if (!terms.every((term) => pathname.includes(term))) continue;
    totalMatches++;
    const matches = terms.every((term) => name.includes(term)) ? nameMatches : pathMatches;
    if (matches.length < searchLimit) matches.push(item);
    if (nameMatches.length === searchLimit && totalMatches > searchLimit) break;
  }
  return {
    entries: nameMatches.concat(pathMatches.slice(0, searchLimit - nameMatches.length)),
    hasMore: totalMatches > searchLimit,
  };
}

export function createSearchIndex(root, { maxAgeMs = 30_000 } = {}) {
  let documents;
  let refreshAfter = 0;
  let pending;

  function refresh() {
    pending ??= scanDocuments(root).then((snapshot) => {
      documents = snapshot;
    }).finally(() => {
      refreshAfter = Date.now() + maxAgeMs;
      pending = undefined;
    });
    return pending;
  }

  async function search(query) {
    const terms = searchText(query.trim().replaceAll('\\', '/')).split(/\s+/u).filter(Boolean);
    if (!terms.length) return { entries: [], hasMore: false };
    if (!documents) await refresh();
    else if (Date.now() >= refreshAfter) void refresh().catch(() => {});
    return matchDocuments(documents, terms);
  }

  return { refresh, search };
}

// Only bounded JSONL reads can bypass the whole-document preview limit.
export function jsonlPreviewRange(type, value) {
  if (type !== 'jsonl' || !value) return null;
  const match = /^bytes=(\d+)-(\d+)$/.exec(value);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start || end - start >= 1024 * 1024) return null;
  return { start, end };
}

function byteRange(value, size) {
  const parts = /^bytes=(\d*)-(\d*)$/.exec(value);
  if (!parts || size === 0 || (!parts[1] && !parts[2])) return null;
  const start = parts[1] ? Number(parts[1]) : Math.max(0, size - Number(parts[2]));
  const end = parts[1] && parts[2] ? Math.min(size - 1, Number(parts[2])) : size - 1;
  if (!(start < size && start <= end)) return null;
  return { start, end };
}

export async function sendFile(request, response, file, contentType, extraHeaders = {}) {
  const size = file.info.size;
  const headers = {
    'Content-Type': contentType,
    'Content-Length': size,
    'Accept-Ranges': 'bytes',
    ...extraHeaders,
  };
  const range = request.headers.range ? byteRange(request.headers.range, size) : undefined;
  if (range === null) {
    response.writeHead(416, { 'Content-Range': `bytes */${size}` }).end();
    return;
  }
  if (range) {
    headers['Content-Length'] = range.end - range.start + 1;
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${size}`;
  }
  response.writeHead(range ? 206 : 200, headers);
  if (request.method === 'HEAD' || size === 0) {
    response.end();
    return;
  }
  await pipeline(createReadStream(file.absolutePath, range), response);
}
