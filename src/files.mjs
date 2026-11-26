import { createReadStream } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

const types = new Map([
  ['.md', 'markdown'], ['.markdown', 'markdown'], ['.mdx', 'markdown'],
  ['.pdf', 'pdf'], ['.docx', 'docx'],
]);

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
      if (hidden(entry.name)) return [];
      const type = entry.isDirectory() ? 'directory' : entry.isFile() && documentType(entry.name);
      if (!type) return [];
      const relative = relativePath ? `${relativePath}/${entry.name}` : entry.name;
      const item = { name: entry.name, path: relative, type };
      if (type === 'markdown') item.absolutePath = path.join(directory.absolutePath, entry.name);
      return [item];
    });
  entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory')
    || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  return { entries };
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
