import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import MarkdownIt from 'markdown-it';
import { documentType, docxType, HttpError, jsonlPreviewRange, maxRemoteFileBytes, pdfType, searchLimit } from './files.mjs';
import { maxSourceBytes } from './markdown-source.mjs';

const markdown = new MarkdownIt({ html: false, linkify: true });
const markdownSize = 8 * 1024 * 1024;
const imageSize = 16 * 1024 * 1024;
const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'], ['.webp', 'image/webp'], ['.avif', 'image/avif'],
  ['.bmp', 'image/bmp'], ['.ico', 'image/x-icon'], ['.svg', 'image/svg+xml'],
]);
const gatewayErrors = new Map([
  [400, '文件路径或搜索条件无效'], [403, '远端节点无法读取此路径'],
  [404, '远端文件或目录不存在'], [413, '远端内容超过大小限制'],
  [503, '远端节点暂时不可用'],
]);
const editErrors = new Map([
  [403, '远端目录未启用编辑，或 SSH 账号没有写入权限'],
  [409, '原文件已被修改。请保留草稿并重新载入原文件后再保存。'],
  [413, '文件超过编辑大小上限'],
  [415, '此文件不是 UTF-8 文本，可下载后在本机编辑再替换。'],
]);
const managementRoutes = new Set(['/v1/rename', '/v1/mkdir']);
const editRoutes = new Set(['/v1/markdown', '/v1/text', '/v1/file-version', '/v1/file-replace', '/v1/upload', ...managementRoutes]);
const managementErrors = new Map([
  [409, '同名文件或文件夹已经存在'],
  [412, '远端目录位置已变化，请重新连接节点'],
  [501, '远端文件系统不支持安全重命名'],
]);
const transferIdleMs = 120_000;
const validRevision = (revision) => typeof revision === 'string' && /^[0-9a-f]{64}$/.test(revision);
const previewPolicy = "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'";
const svgPolicy = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";

function validPath(value, allowEmpty = false) {
  if (value === '' && allowEmpty) return true;
  return typeof value === 'string' && value.length <= 4096 &&
    value.split('/').every((part) => part && !part.startsWith('.') &&
      part.toLowerCase() !== 'node_modules' && !/[\\:\x00-\x1f]/.test(part));
}

function validatePath(value, allowEmpty = false) {
  if (!validPath(value, allowEmpty)) throw new HttpError(400, '文件路径无效');
}

function endpoint(route, query) {
  return '/v1/' + route + '?' + new URLSearchParams(query);
}

async function readText(incoming, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of incoming) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, '远端内容超过大小限制');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function remoteMounts(registry, signal, localBrowser) {
  return (registry?.mounts() ?? []).map(({ id, name, host, online, writable, fileWrite, fileUpload, fileManage }) => {
    const key = 'remote:' + id;
    const info = { id: key, key, name, host, remote: true, online };
    if (localBrowser && online && writable === true) info.writable = true;
    if (localBrowser && online && fileWrite === true) info.fileWrite = true;
    if (localBrowser && online && fileUpload === true) info.fileUpload = true;
    if (localBrowser && online && fileManage === true) info.fileManage = true;
    async function open(route, options = {}) {
      if (!online) throw new HttpError(503, '远端节点离线，请在 Windows 管理窗口重新连接');
      const endpointPath = route.split('?')[0];
      const editing = editRoutes.has(endpointPath);
      let incoming;
      try {
        incoming = await registry.request(id, route, { signal, ...options });
      } catch (error) {
        if (editing && editErrors.has(error.status)) {
          throw new HttpError(error.status, editErrors.get(error.status));
        }
        throw new HttpError(error.status === 504 ? 504 : 503, '远端节点暂时不可用');
      }
      if ([200, 206, 416].includes(incoming.statusCode) ||
          (incoming.statusCode === 204 && managementRoutes.has(endpointPath))) return incoming;
      if (endpointPath === '/v1/upload' && incoming.statusCode === 409) {
        incoming.destroy();
        throw new HttpError(409, '同名文件已经存在');
      }
      const message = (managementRoutes.has(endpointPath) ? managementErrors.get(incoming.statusCode) : undefined) ??
        (editing ? editErrors.get(incoming.statusCode) : undefined) ??
        gatewayErrors.get(incoming.statusCode);
      incoming.destroy();
      throw new HttpError(message ? incoming.statusCode : 502, message ?? '远端节点返回了无效响应');
    }
    async function index(route, query, limit) {
      const parameters = info.fileWrite ? { ...query, files: '1' } : query;
      const incoming = await open(endpoint(route, parameters), { timeout: route === 'search' ? 8_000 : 5_000 });
      try {
        const data = JSON.parse(await readText(incoming, 8 * 1024 * 1024));
        if (!Array.isArray(data?.entries)) throw new Error('Missing entries');
        const entries = [];
        for (const entry of data.entries.slice(0, limit)) {
          if (!validPath(entry?.path) || entry.name !== path.posix.basename(entry.path)) continue;
          const type = entry.type === 'directory' && route === 'tree' ? 'directory' :
            documentType(entry.name) ?? (info.fileWrite ? 'file' : undefined);
          if (!type || type !== entry.type) continue;
          entries.push({ path: entry.path, name: entry.name, type, remote: true });
        }
        return { entries, hasMore: data.hasMore === true || data.entries.length > limit };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw new HttpError(502, '远端目录或搜索结果无法读取');
      }
    }
    return {
      info,
      open,
      tree(relativePath) {
        validatePath(relativePath, true);
        return index('tree', { path: relativePath }, 20_000);
      },
      search: {
        search(query) {
          if (!query.trim()) return { entries: [], hasMore: false };
          return index('search', { q: query }, searchLimit);
        },
        refresh() {},
      },
    };
  });
}

function documentURL(type, relative, root, fragment) {
  const route = type === 'docx' ? '/api/document' : type === 'xlsx' ? '/xlsx.html' :
    ['json', 'jsonl', 'xmind'].includes(type) ? '/formats.html' : '/view/' + type;
  const query = new URLSearchParams({ root, path: relative });
  if (route === '/formats.html') query.set('type', type);
  return route + '?' + query + fragment;
}

function markdownTarget(source, href) {
  const hash = href.indexOf('#');
  const pathname = hash < 0 ? href : href.slice(0, hash);
  const segments = pathname.startsWith('/') ? [] : source.split('/').slice(0, -1);
  try {
    for (const raw of pathname.split('?')[0].split('/')) {
      const part = decodeURIComponent(raw);
      if (part.includes('/')) return {};
      if (!part || part === '.') continue;
      if (part === '..') {
        if (!segments.length) return {};
        segments.pop();
      } else {
        segments.push(part);
      }
    }
    const target = segments.join('/');
    if (validPath(target)) return { target, fragment: hash < 0 ? '' : href.slice(hash) };
  } catch {
    // Malformed URL encoding.
  }
  return {};
}

function renderMarkdown(source, relativePath, root) {
  const tokens = markdown.parse(source, {});
  const headingIDs = new Set();
  for (const [index, token] of tokens.entries()) {
    if (token.block && token.nesting !== -1 && token.map) {
      token.attrSet('data-source-line', String(token.map[0] + 1));
    }
    if (token.type === 'heading_open') {
      const base = tokens[index + 1].content.toLowerCase().trim()
        .replace(/[^\p{L}\p{N}\p{M}_\s-]/gu, '').replace(/\s+/gu, '-') || 'section';
      let id = base;
      for (let suffix = 1; headingIDs.has(id); suffix++) id = base + '-' + suffix;
      headingIDs.add(id);
      token.attrSet('id', id);
    }
    for (const child of token.children ?? []) {
      const image = child.type === 'image';
      if (!image && child.type !== 'link_open') continue;
      const attribute = image ? 'src' : 'href';
      const href = child.attrGet(attribute);
      if (!href) continue;
      if (!image && href.startsWith('#')) continue;
      if (!image && /^https?:\/\//i.test(href)) {
        child.attrSet('rel', 'noopener noreferrer');
        child.attrSet('target', '_blank');
        continue;
      }
      const { target, fragment } = /^[a-z][a-z\d+.-]*:|^\/\//i.test(href)
        ? {} : markdownTarget(relativePath, href);
      if (target && imageTypes.has(path.posix.extname(target).toLowerCase())) {
        child.attrSet(attribute, '/api/remote-image?' + new URLSearchParams({ root, path: target }));
      } else if (!image && target && documentType(target)) {
        const type = documentType(target);
        child.attrSet(attribute, documentURL(type, target, root, fragment));
        child.attrSet('data-document-path', target);
        child.attrSet('data-document-type', type);
      } else {
        child.attrs.splice(child.attrIndex(attribute), 1);
      }
    }
  }
  return markdown.renderer.render(tokens, markdown.options, {});
}

function ensureSize(incoming, maxSize) {
  if (maxSize === undefined || incoming.statusCode === 416) return;
  const size = incoming.statusCode === 206 ? incoming.headers['content-range']?.split('/').at(-1) :
    incoming.headers['content-length'];
  if (!/^\d+$/.test(size ?? '') || Number(size) > maxSize) {
    incoming.destroy();
    throw new HttpError(413, '文件超过预览大小限制');
  }
}

function validateRemoteRange(incoming, range) {
  const contentRange = incoming.headers['content-range'];
  const length = incoming.headers['content-length'];
  // Go's http.ServeContent responds 200 to range requests for an empty file.
  if (incoming.statusCode === 200 && length === '0') return 0;
  if (incoming.statusCode === 416) {
    const unsatisfied = /^bytes \*\/(\d+)$/.exec(contentRange);
    const size = unsatisfied ? Number(unsatisfied[1]) : NaN;
    if (Number.isSafeInteger(size) && range.start >= size) return size;
  }
  if (incoming.statusCode === 206) {
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(contentRange);
    if (match) {
      const start = Number(match[1]);
      const end = Number(match[2]);
      const size = Number(match[3]);
      if (Number.isSafeInteger(size) && start === range.start && end >= start &&
          end === Math.min(range.end, size - 1) && length === String(end - start + 1)) return null;
    }
  }
  incoming.destroy();
  throw new HttpError(502, '远端节点返回了无效的文件范围');
}

function textPreview(text) {
  return '<pre data-source-line="1">' + markdown.utils.escapeHtml(text) + '</pre>';
}

function endPreview(response, html) {
  response.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': previewPolicy,
    'Cache-Control': 'no-store',
  }).end('<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<link rel="stylesheet" href="/remote-markdown.css"><title>文档预览</title>' +
    '<body><main class="markdown-preview" data-for="preview">' + html + '</main></body></html>');
}

export async function remoteTextSource(mount, relativePath, method, input, markdownFile) {
  validatePath(relativePath);
  if (markdownFile && documentType(relativePath) !== 'markdown') throw new HttpError(404, '文件不存在');
  let body;
  if (method === 'POST') {
    if (typeof input?.text !== 'string') throw new HttpError(400, '编辑操作无效');
    const { command, text, revision } = input;
    if (Buffer.byteLength(text) > maxSourceBytes) throw new HttpError(413, '文本超过 8 MiB 编辑上限');
    if (command === 'previewDraft') {
      return { html: markdownFile ? renderMarkdown(text, relativePath, mount.info.key) : textPreview(text), markdown: text };
    }
    if (command !== 'saveSource' || !validRevision(revision)) throw new HttpError(400, '编辑操作或文件版本无效');
    body = Buffer.from(JSON.stringify({ text, revision }));
  }
  const incoming = await mount.open(endpoint(markdownFile ? 'markdown' : 'text', { path: relativePath }), { method, body, timeout: 30_000 });
  if (incoming.statusCode !== 200) {
    incoming.destroy();
    throw new HttpError(502, '远端节点返回了无效响应');
  }
  try {
    const data = JSON.parse(await readText(incoming, maxSourceBytes * 6 + 1024));
    if (typeof data?.text === 'string' && Buffer.byteLength(data.text) <= maxSourceBytes && validRevision(data.revision)) {
      return { text: data.text, revision: data.revision };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new HttpError(502, '远端文件源码无法读取');
}

export async function serveRemoteFilePreview(response, mount, relativePath) {
  validatePath(relativePath);
  if (imageTypes.has(path.posix.extname(relativePath).toLowerCase())) {
    const params = new URLSearchParams({ root: mount.info.key, path: relativePath });
    endPreview(response, '<img alt="" src="' + markdown.utils.escapeHtml('/api/remote-image?' + params) + '">');
    return;
  }
  const incoming = await mount.open(endpoint('download', { path: relativePath }), { timeout: 30_000 });
  const size = incoming.headers['content-length'];
  if (/^\d+$/.test(size ?? '') && Number(size) <= maxSourceBytes) {
    const chunks = [];
    let received = 0;
    for await (const chunk of incoming) {
      received += chunk.length;
      if (received > maxSourceBytes) throw new HttpError(413, '文件超过预览大小限制');
      chunks.push(chunk);
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
      if (!text.includes('\0')) {
        endPreview(response, textPreview(text));
        return;
      }
    } catch { /* Offer download for binary files. */ }
  } else {
    incoming.destroy();
  }
  endPreview(response, '<p>可以下载原文件，在本机打开。</p>');
}

function attachment(filename) {
  return "attachment; filename*=UTF-8''" + encodeURIComponent(filename).replace(/[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16));
}

export async function serveRemoteFile(request, response, mount, relativePath, query) {
  const action = query.get('action');
  validatePath(relativePath, action === 'archive');
  if (action === 'archive' && ['GET', 'HEAD'].includes(request.method)) {
    if (!mount.info.fileManage) throw new HttpError(405, '请更新管理端后重连节点，再下载文件夹');
    response.setTimeout(transferIdleMs, () => response.destroy());
    const incoming = await mount.open(endpoint('archive', { path: relativePath }),
      { method: request.method, transfer: request.method === 'GET' });
    if (incoming.statusCode !== 200 || incoming.headers['content-type'] !== 'application/zip') {
      incoming.destroy();
      throw new HttpError(502, '远端节点返回了无效的 ZIP 下载');
    }
    const filename = (path.posix.basename(relativePath) || mount.info.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
    response.writeHead(200, { 'Content-Type': 'application/zip', 'Cache-Control': 'no-store',
      'Content-Disposition': attachment(filename + '.zip') });
    await pipeline(incoming, response);
    return;
  }
  if (action === 'download' && ['GET', 'HEAD'].includes(request.method)) {
    if (!mount.info.fileWrite) throw new HttpError(405, '请更新管理端后重连节点，再下载文件');
    const forwarded = {};
    if (request.headers.range) {
      if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(request.headers.range)) throw new HttpError(416, '文件范围无效');
      forwarded.range = request.headers.range;
      if (request.headers['if-range']) forwarded['if-range'] = request.headers['if-range'];
    }
    response.setTimeout(transferIdleMs, () => response.destroy());
    const incoming = await mount.open(endpoint('download', { path: relativePath }),
      { method: request.method, headers: forwarded, transfer: true });
    const headers = {
      'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store',
      'Content-Disposition': attachment(path.posix.basename(relativePath)),
    };
    for (const name of ['content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag']) {
      if (incoming.headers[name]) headers[name] = incoming.headers[name];
    }
    response.writeHead(incoming.statusCode, headers);
    await pipeline(incoming, response);
    return;
  }
  if (!mount.info.writable) throw new HttpError(405, '该远端目录仅支持只读预览');
  let route;
  const params = { path: relativePath };
  const options = { method: request.method, timeout: 300_000 };
  if (request.method === 'POST' && (action === 'rename' || action === 'mkdir')) {
    if (!mount.info.fileManage) throw new HttpError(405, '请更新管理端后重连节点，再管理文件');
    if (request.headers['transfer-encoding'] || Number(request.headers['content-length']) > 0) {
      throw new HttpError(400, '文件管理请求不能包含内容');
    }
    if (action === 'rename') {
      const name = query.get('name');
      if (!validPath(name) || name.includes('/') || Buffer.byteLength(name) > 255) {
        throw new HttpError(400, '请输入有效的新名称');
      }
      params.name = name;
    }
    const incoming = await mount.open(endpoint(action, params), options);
    if (incoming.statusCode !== 204) {
      incoming.destroy();
      throw new HttpError(502, '远端节点返回了无效响应');
    }
    incoming.resume();
    response.writeHead(204, { 'Cache-Control': 'no-store' }).end();
    return;
  }
  if (!mount.info.fileWrite) throw new HttpError(405, '远端文件编辑不可用');
  if (request.method === 'GET' && action === 'version') {
    route = 'file-version';
  } else if (request.method === 'POST' && (action === null || action === 'upload')) {
    const upload = action === 'upload';
    if (upload && !mount.info.fileUpload) throw new HttpError(405, '请更新管理端后重连节点，再上传文件');
    if (request.headers['content-type']?.toLowerCase() !== 'application/octet-stream') {
      throw new HttpError(415, '需要二进制文件内容');
    }
    const size = request.headers['content-length'];
    if (!/^\d+$/.test(size ?? '') || !Number.isSafeInteger(Number(size))) throw new HttpError(411, '需要有效的文件大小');
    if (upload) {
      route = 'upload';
      options.transfer = true;
      response.setTimeout(transferIdleMs, () => response.destroy());
    } else {
      if (Number(size) > maxRemoteFileBytes) throw new HttpError(413, '远端文件超过 256 MiB 写回上限');
      params.revision = query.get('revision');
      if (!validRevision(params.revision)) throw new HttpError(400, '缺少有效的文件版本');
      route = 'file-replace';
    }
    options.headers = { 'content-length': size, 'content-type': 'application/octet-stream' };
    options.body = request;
  } else {
    throw new HttpError(405, '文件操作无效');
  }
  const incoming = await mount.open(endpoint(route, params), options);
  if (incoming.statusCode !== 200) {
    incoming.destroy();
    throw new HttpError(502, '远端节点返回了无效响应');
  }
  let result;
  try {
    result = JSON.parse(await readText(incoming, 1024));
  } catch {
    throw new HttpError(502, '远端文件版本无法读取');
  }
  const invalidSize = !Number.isSafeInteger(result?.size) || result.size < 0;
  const invalidVersion = !validRevision(result?.revision) || result.size > maxRemoteFileBytes;
  if (invalidSize || (route === 'upload' ? result.size !== Number(request.headers['content-length']) : invalidVersion)) {
    throw new HttpError(502, '远端文件版本无效');
  }
  const body = route === 'upload' ? { size: result.size } : { revision: result.revision, size: result.size };
  response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    .end(JSON.stringify(body));
}

export async function serveRemoteDocument(request, response, mount, pathname, relativePath, formats) {
  if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, '远端文档仅支持只读预览');
  validatePath(relativePath);

  const type = documentType(relativePath);
  const markdownPreview = pathname === '/view/markdown' && type === 'markdown';
  const format = pathname === '/api/format' ? formats.get(type) : undefined;
  let contentType;
  let maxSize = format?.maxSize;
  if (markdownPreview) maxSize = markdownSize;
  else if (pathname === '/view/pdf' && type === 'pdf') contentType = pdfType;
  else if (pathname === '/api/document' && type === 'docx') contentType = docxType;
  else if (format) contentType = format.contentType;
  else if (pathname === '/api/remote-image') {
    contentType = imageTypes.get(path.posix.extname(relativePath).toLowerCase());
    maxSize = imageSize;
  }
  if (!markdownPreview && !contentType) throw new HttpError(404, '文件不存在');

  const options = { method: request.method, timeout: maxSize === undefined ? 120_000 : 30_000 };
  if (!markdownPreview && request.headers.range) {
    if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(request.headers.range)) throw new HttpError(416, '文件范围无效');
    options.headers = { range: request.headers.range };
  }
  const incoming = await mount.open(endpoint('file', { path: relativePath }), options);
  const pageRange = format && jsonlPreviewRange(type, request.headers.range);
  if (pageRange) {
    const unsatisfiedSize = validateRemoteRange(incoming, pageRange);
    if (unsatisfiedSize !== null) {
      incoming.destroy();
      response.writeHead(416, { 'Content-Range': `bytes */${unsatisfiedSize}`, 'Cache-Control': 'no-store' }).end();
      return;
    }
  } else {
    ensureSize(incoming, maxSize);
  }
  if (markdownPreview) {
    const headers = {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': previewPolicy,
      'Cache-Control': 'no-store',
    };
    if (request.method === 'HEAD') {
      incoming.resume();
      response.writeHead(200, headers).end();
      return;
    }
    const html = renderMarkdown(await readText(incoming, markdownSize), relativePath, mount.info.key);
    endPreview(response, html);
    return;
  }
  const headers = { 'Content-Type': contentType, 'Cache-Control': 'no-store' };
  if (contentType === 'image/svg+xml') headers['Content-Security-Policy'] = svgPolicy;
  for (const name of ['content-length', 'content-range', 'accept-ranges']) {
    if (incoming.headers[name]) headers[name] = incoming.headers[name];
  }
  response.writeHead(incoming.statusCode, headers);
  await pipeline(incoming, response);
}
