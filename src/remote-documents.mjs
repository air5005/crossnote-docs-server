import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import MarkdownIt from 'markdown-it';
import { documentType, docxType, HttpError, jsonlPreviewRange, pdfType, searchLimit } from './files.mjs';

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

export function remoteMounts(registry, signal) {
  return (registry?.mounts() ?? []).map(({ id, name, host, online }) => {
    const key = 'remote:' + id;
    const info = { id: key, key, name, host, remote: true, online };
    async function open(route, options = {}) {
      if (!online) throw new HttpError(503, '远端节点离线，请在 Windows 管理窗口重新连接');
      let incoming;
      try {
        incoming = await registry.request(id, route, { signal, ...options });
      } catch (error) {
        throw new HttpError(error.status === 504 ? 504 : 503, '远端节点暂时不可用');
      }
      if ([200, 206, 416].includes(incoming.statusCode)) return incoming;
      const message = gatewayErrors.get(incoming.statusCode);
      incoming.destroy();
      throw new HttpError(message ? incoming.statusCode : 502, message ?? '远端节点返回了无效响应');
    }
    async function index(route, query, limit) {
      const incoming = await open(endpoint(route, query), { timeout: route === 'search' ? 8_000 : 5_000 });
      try {
        const data = JSON.parse(await readText(incoming, 8 * 1024 * 1024));
        if (!Array.isArray(data?.entries)) throw new Error('Missing entries');
        const entries = [];
        for (const entry of data.entries.slice(0, limit)) {
          if (!validPath(entry?.path) || entry.name !== path.posix.basename(entry.path)) continue;
          const type = entry.type === 'directory' && route === 'tree' ? 'directory' : documentType(entry.name);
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

export async function serveRemoteDocument(request, response, mount, pathname, relativePath, formats) {
  if (pathname === '/api/markdown' && request.method === 'POST') {
    throw new HttpError(405, '远端文档仅支持只读预览');
  }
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
    response.writeHead(200, headers).end('<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<link rel="stylesheet" href="/remote-markdown.css"><title>Markdown</title>' +
      '<body><main>' + html + '</main></body></html>');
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
