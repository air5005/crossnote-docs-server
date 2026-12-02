import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createSearchIndex, docxType, HttpError, jsonlPreviewRange, listDirectory, pdfType, resolveDocument, searchLimit, sendFile } from './files.mjs';
import { remoteTextSource, remoteMounts, serveRemoteDocument, serveRemoteFile, serveRemoteFilePreview } from './remote-documents.mjs';
import { maxSourceBytes, readMarkdownSource, saveMarkdownSource, withMarkdownFile } from './markdown-source.mjs';
import { createPdfEditHandler } from './pdf-edit.mjs';

const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/markdown-editor.mjs', ['markdown-editor.mjs', 'text/javascript; charset=utf-8']],
  ['/search.mjs', ['search.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/docx.html', ['docx.html', 'text/html; charset=utf-8']],
  ['/docx.js', ['docx.js', 'text/javascript; charset=utf-8']],
  ['/docx-outline.js', ['docx-outline.js', 'text/javascript; charset=utf-8']],
  ['/pdf-editor.html', ['pdf-editor.html', 'text/html; charset=utf-8']],
  ['/pdf-editor.mjs', ['pdf-editor.mjs', 'text/javascript; charset=utf-8']],
  ['/pdf-body.mjs', ['pdf-body.mjs', 'text/javascript; charset=utf-8']],
  ['/pdf-body-worker.mjs', ['pdf-body-worker.mjs', 'text/javascript; charset=utf-8']],
  ['/pdf-body-engine.mjs', ['pdf-body-engine.mjs', 'text/javascript; charset=utf-8']],
  ['/pdf-region-engine.mjs', ['pdf-region-engine.mjs', 'text/javascript; charset=utf-8']],
  ['/pdf-body-ocr.mjs', ['pdf-body-ocr.mjs', 'text/javascript; charset=utf-8']],
  ['/pdf-editor.css', ['pdf-editor.css', 'text/css; charset=utf-8']],
  ['/xlsx.html', ['xlsx.html', 'text/html; charset=utf-8']],
  ['/xlsx.mjs', ['xlsx.mjs', 'text/javascript; charset=utf-8']],
  ['/xlsx-worker.js', ['xlsx-worker.js', 'text/javascript; charset=utf-8']],
  ['/office-editor.html', ['office-editor.html', 'text/html; charset=utf-8']],
  ['/office-editor.mjs', ['office-editor.mjs', 'text/javascript; charset=utf-8']],
  ['/office-editor.css', ['office-editor.css', 'text/css; charset=utf-8']],
  ['/formats.html', ['formats.html', 'text/html; charset=utf-8']],
  ['/formats.mjs', ['formats.mjs', 'text/javascript; charset=utf-8']],
  ['/jsonl-reader.mjs', ['jsonl-reader.mjs', 'text/javascript; charset=utf-8']],
  ['/formats.css', ['formats.css', 'text/css; charset=utf-8']],
  ['/remote-markdown.css', ['remote-markdown.css', 'text/css; charset=utf-8']],
]);

const remoteDocumentRoutes = new Set([
  '/view/markdown', '/view/pdf', '/api/document', '/api/format', '/api/remote-image',
]);

const previewFormats = new Map([
  ['xlsx', { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', maxSize: 16 * 1024 * 1024 }],
  ['json', { contentType: 'application/json; charset=utf-8', maxSize: 16 * 1024 * 1024 }],
  ['jsonl', { contentType: 'application/x-ndjson; charset=utf-8', maxSize: 16 * 1024 * 1024 }],
  ['xmind', { contentType: 'application/vnd.xmind.workbook', maxSize: 32 * 1024 * 1024 }],
]);

const docxPolicy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  'img-src blob: data:', 'font-src blob: data:', "base-uri 'none'", "form-action 'none'",
].join('; ');
const officePolicy = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'self'; form-action 'none'; base-uri 'none'";

export function httpOrigin(address, port) {
  const host = address.includes(':') ? `[${address}]` : address;
  return new URL(`http://${host}:${port}`).origin;
}

export function isLoopback(address) {
  return address === '::1' || /^(?:::ffff:)?127\.\d+\.\d+\.\d+$/i.test(address);
}

function requestOrigin(request) {
  const { localAddress, localPort } = request.socket;
  const host = request.headers.host?.toLowerCase();
  const address = localAddress.replace(/^::ffff:(?=\d+\.)/i, '');
  const origins = [httpOrigin(address, localPort)];
  if (address !== localAddress) origins.push(httpOrigin(localAddress, localPort));
  if (address.startsWith('127.') || address === '::1') {
    origins.push(httpOrigin('localhost', localPort));
  }
  for (const origin of origins) {
    const authority = new URL(origin).host;
    if (host === authority || (localPort === 80 && host === `${authority}:80`)) return origin;
  }
  throw new HttpError(403, '请用服务器的监听 IP 和端口访问');
}

function respondJSON(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
}

async function readJSON(request) {
  if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, '需要 JSON 请求');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    // A JSON escape can use six bytes for a single source character.
    if (size > maxSourceBytes * 6 + 1024) throw new HttpError(413, 'Markdown 文件过大');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON 格式错误');
  }
}

function enablePreviewEditor(html) {
  return html.replace(/(<meta id="crossnote-data" data-config=")([^"]*)(")/,
    (_, start, config, end) => start + config.replace(/([,{]&quot;enablePreviewZenMode&quot;:)true(?=[,}])/, '$1false') + end);
}

function proxy(request, response, upstream, pathname, { body, transformHTML } = {}) {
  const headers = { host: upstream.host };
  if (body !== undefined) {
    headers.origin = upstream.origin;
    headers['content-type'] = 'application/json';
    headers['content-length'] = Buffer.byteLength(body);
  }
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(new URL(pathname, upstream), { method: request.method, headers }, (incoming) => {
      const forwarded = { ...incoming.headers };
      delete forwarded.connection;
      delete forwarded['keep-alive'];
      delete forwarded['transfer-encoding'];
      if (transformHTML && incoming.statusCode === 200 && !forwarded['content-encoding'] &&
          /^text\/html(?:;|$)/i.test(forwarded['content-type'] ?? '')) {
        buffer(incoming).then((contents) => {
          const html = transformHTML(contents.toString('utf8'));
          forwarded['content-length'] = Buffer.byteLength(html);
          response.writeHead(200, forwarded).end(html);
        }).then(resolve, reject);
        return;
      }
      response.writeHead(incoming.statusCode ?? 502, forwarded);
      pipeline(incoming, response).then(resolve, reject);
    });
    outgoing.once('error', () => reject(new HttpError(502, 'Crossnote 服务暂时不可用')));
    response.once('close', () => outgoing.destroy());
    outgoing.end(body);
  });
}

function decodeAttachmentPath(pathname) {
  try {
    return pathname.slice('/files/'.length).split('/').map((segment) => {
      const decoded = decodeURIComponent(segment);
      if (decoded.includes('/')) throw new Error('escaped separator');
      return decoded;
    }).join('/');
  } catch {
    throw new HttpError(400, '附件路径无效');
  }
}

function createMounts(directories) {
  const names = directories.map((directory) => path.basename(directory) || path.parse(directory).root);
  return directories.map((directory, index) => {
    const id = String(index);
    const normalized = process.platform === 'win32' ? directory.toLowerCase() : directory;
    const key = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
    const duplicateName = names.indexOf(names[index]) !== names.lastIndexOf(names[index]);
    const name = duplicateName ? `${names[index]} (${index + 1})` : names[index];
    const search = createSearchIndex(directory);
    void search.refresh().catch((error) => console.error('文件索引初始化失败', error));
    return { directory, info: { id, key, name }, search };
  });
}

function mountEntry(entry, { id, key, name, writable }) {
  return { ...entry, root: id, rootKey: key, rootName: name,
    ...(writable && entry.type === 'markdown' ? { writable: true } : {}) };
}

async function searchMounts(mounts, query, scoped) {
  const results = await Promise.allSettled(mounts.map(async ({ info, search }) => {
    const result = await search.search(query);
    return { ...result, entries: result.entries.map((entry) => mountEntry(entry, info)) };
  }));
  const entries = [];
  let hasMore = false;
  let available = false;
  for (const result of results) {
    if (result.status === 'rejected') continue;
    available = true;
    hasMore ||= result.value.hasMore || entries.length + result.value.entries.length > searchLimit;
    entries.push(...result.value.entries.slice(0, searchLimit - entries.length));
  }
  if (!available && results.length && (scoped || mounts.every(({ info }) => !info.remote))) {
    throw results[0].reason;
  }
  return { entries, hasMore };
}

export function createDocumentServer({ root, roots = [root], configPath, upstream, vendors, remoteRegistry, getTerminalService, allowEmpty = !!remoteRegistry }) {
  if (!Array.isArray(roots) || (!roots.length && !allowEmpty) ||
      roots.some((directory) => typeof directory !== 'string' || !path.isAbsolute(directory))) {
    throw new Error('至少需要一个绝对文档目录');
  }
  const mounts = createMounts(roots);
  const editPdf = createPdfEditHandler();
  const byId = new Map(mounts.flatMap((mount) => [[mount.info.id, mount], [mount.info.key, mount]]));
  async function getFile(directory, relativePath, expectedType) {
    const file = await resolveDocument(directory, relativePath);
    if (!file.info.isFile() || (expectedType && file.type !== expectedType) ||
        (configPath && path.relative(configPath, file.absolutePath) === '')) {
      throw new HttpError(404, '文件不存在');
    }
    return file;
  }
  // Transfers use an idle timeout so a steadily moving large file is not cut off.
  const server = createServer({ requestTimeout: 0, headersTimeout: 60_000 }, async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Referrer-Policy', 'same-origin');
    try {
      const expectedOrigin = requestOrigin(request);
      const origin = request.headers.origin;
      if ((origin && origin !== expectedOrigin) || (request.method === 'POST' && !origin)) {
        throw new HttpError(403, '请求来源无效');
      }
      const url = new URL(request.url, expectedOrigin);
      if (url.origin !== expectedOrigin) throw new HttpError(400, '请求地址无效');
      const { pathname } = url;
      const relativePath = url.searchParams.get('path');
      const rootId = url.searchParams.get('root');
      const get = request.method === 'GET';
      const read = get || request.method === 'HEAD';
      const controller = new AbortController();
      response.once('close', () => controller.abort());
      const localBrowser = isLoopback(request.socket.remoteAddress) && isLoopback(request.socket.localAddress);
      const upload = localBrowser && pathname === '/api/remote-file' && url.searchParams.get('action') === 'upload';
      if (!upload && (request.headers['content-length'] || request.headers['transfer-encoding'])) {
        const deadline = setTimeout(() => request.destroy(), 300_000).unref();
        request.once('end', () => clearTimeout(deadline));
        response.once('close', () => clearTimeout(deadline));
      }
      if (get && pathname === '/api/ssh-terminals') {
        response.setHeader('Cache-Control', 'no-store');
        let origin = null;
        let nodes = [];
        if (getTerminalService && remoteRegistry && localBrowser) {
          nodes = remoteRegistry.list().map(({ id, name, host, port, online }) => ({ id, name, host, port, online }));
          if (nodes.length) origin = (await getTerminalService()).origin;
        }
        respondJSON(response, 200, { origin, nodes });
        return;
      }
      if (pathname === '/api/pdf/edit') {
        if (request.method !== 'POST') throw new HttpError(405, 'PDF 操作需要 POST 请求');
        // Edits transform supplied bytes and never receive a local or remote write path.
        await editPdf(request, response, url.searchParams.get('command'), controller.signal);
        return;
      }
      const remote = remoteMounts(remoteRegistry, controller.signal, localBrowser);
      const allMounts = [...mounts, ...remote];
      const mount = rootId === null ? mounts[0] : byId.get(rootId) ?? remote.find(({ info }) => info.id === rootId);
      if (rootId !== null && !mount) throw new HttpError(404, '文档目录不存在');
      const directory = mount?.directory;

      if (get && pathname === '/api/remote-status') {
        response.setHeader('Cache-Control', 'no-store');
        respondJSON(response, 200, { roots: remote.map(({ info }) => info) });
        return;
      }

      if (get && pathname === '/api/tree') {
        const folder = relativePath ?? '';
        let tree = { entries: [] };
        if (mount?.info.remote) tree = await mount.tree(folder);
        else if (directory) tree = await listDirectory(directory, folder).catch((error) => {
          // The root picker still needs to load if the first mounted drive goes offline.
          const unavailable = [403, 404].includes(error.status) ||
            ['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR'].includes(error.code);
          if (rootId === null && !folder && allMounts.length > 1 && unavailable) {
            return { entries: [] };
          }
          throw error;
        });
        const entries = tree.entries.map((entry) => mountEntry(entry, mount.info));
        response.setHeader('Cache-Control', 'no-store');
        respondJSON(response, 200, rootId === null ? { entries, roots: allMounts.map(({ info }) => info) } : { entries });
        return;
      }
      if (get && pathname === '/api/search') {
        const requested = rootId === null ? allMounts.filter(({ info }) => info.online !== false) : [mount];
        const results = await searchMounts(requested, url.searchParams.get('q') ?? '', rootId !== null);
        if (!response.destroyed) {
          response.setHeader('Cache-Control', 'no-store');
          respondJSON(response, 200, results);
        }
        return;
      }
      if (request.method === 'POST' && pathname === '/api/search/refresh') {
        const requested = rootId === null ? allMounts : [mount];
        await Promise.all(requested.map(({ search }) => search.refresh()));
        if (!response.destroyed) response.writeHead(204).end();
        return;
      }
      if (mount?.info.remote && (pathname === '/api/markdown' || pathname === '/api/remote-text')) {
        const markdownFile = pathname === '/api/markdown';
        if (!mount.info.writable || (!markdownFile && !mount.info.fileWrite) || (!get && request.method !== 'POST')) {
          throw new HttpError(405, '该远端目录仅支持只读预览');
        }
        response.setHeader('Cache-Control', 'no-store');
        const input = get ? undefined : await readJSON(request);
        respondJSON(response, 200, await remoteTextSource(mount, relativePath, request.method, input, markdownFile));
        return;
      }
      if (mount?.info.remote && localBrowser && pathname === '/api/remote-file') {
        await serveRemoteFile(request, response, mount, relativePath, url.searchParams);
        return;
      }
      if (get && mount?.info.remote && mount.info.fileWrite && pathname === '/view/remote-file') {
        await serveRemoteFilePreview(response, mount, relativePath);
        return;
      }
      if (mount?.info.remote && remoteDocumentRoutes.has(pathname)) {
        await serveRemoteDocument(request, response, mount, pathname, relativePath, previewFormats);
        return;
      }
      if (get && pathname === '/view/markdown') {
        if (!directory) throw new HttpError(404, '文档目录不存在');
        const file = await getFile(directory, relativePath, 'markdown');
        await proxy(request, response, upstream, `/preview?${new URLSearchParams({ file: file.absolutePath })}`, {
          transformHTML: enablePreviewEditor,
        });
        return;
      }
      if ((get || request.method === 'POST') && pathname === '/api/markdown') {
        if (!directory) throw new HttpError(404, '文档目录不存在');
        const file = await getFile(directory, relativePath, 'markdown');
        response.setHeader('Cache-Control', 'no-store');
        if (get) {
          respondJSON(response, 200, await withMarkdownFile(file, () => readMarkdownSource(file)));
          return;
        }
        const input = await readJSON(request);
        if (typeof input?.text === 'string' && Buffer.byteLength(input.text) > maxSourceBytes) {
          throw new HttpError(413, 'Markdown 文件超过 8 MiB 编辑上限');
        }
        if (input?.command === 'saveSource' && typeof input.text === 'string') {
          const saved = await withMarkdownFile(file, () => saveMarkdownSource(file, input.text, input.revision));
          respondJSON(response, 200, saved);
          return;
        }
        if (input?.command === 'previewDraft' && typeof input.text === 'string') {
          await proxy(request, response, upstream, '/api/draft-preview', {
            body: JSON.stringify({ file: file.absolutePath, text: input.text }),
          });
          return;
        }
        let args;
        if (input?.command === 'refreshPreview') args = [file.absolutePath];
        if (input?.command === 'updateMarkdown' && typeof input.text === 'string') args = [file.absolutePath, input.text];
        if (!args) throw new HttpError(400, 'Markdown 操作无效');
        const body = JSON.stringify({
          command: input.command, args, file: file.absolutePath,
        });
        const forward = () => proxy(request, response, upstream, '/api/command', { body });
        if (input.command === 'updateMarkdown') await withMarkdownFile(file, forward);
        else await forward();
        return;
      }
      if (get && (pathname === '/api/events' || pathname.startsWith('/assets/'))) {
        if (!upstream) {
          response.writeHead(pathname === '/api/events' ? 204 : 404).end();
          return;
        }
        await proxy(request, response, upstream, pathname);
        return;
      }
      if (get && pathname.startsWith('/files/')) {
        if (!directory) throw new HttpError(404, '文档目录不存在');
        const attachment = decodeAttachmentPath(pathname);
        await getFile(directory, attachment);
        const encoded = attachment.split('/').map(encodeURIComponent).join('/');
        const query = mounts.length > 1 ? `?root=${mount.info.id}` : '';
        await proxy(request, response, upstream, `/files/${encoded}${query}`);
        return;
      }
      if (read && (pathname === '/view/pdf' || pathname === '/api/document')) {
        if (!directory) throw new HttpError(404, '文档目录不存在');
        const pdf = pathname === '/view/pdf';
        const file = await getFile(directory, relativePath, pdf ? 'pdf' : 'docx');
        await sendFile(request, response, file, pdf ? pdfType : docxType, { 'Content-Disposition': 'inline' });
        return;
      }
      if (read && pathname === '/api/format') {
        if (!directory) throw new HttpError(404, '文档目录不存在');
        const file = await getFile(directory, relativePath);
        const format = previewFormats.get(file.type);
        if (!format) throw new HttpError(404, '文件不存在');
        if (file.info.size > format.maxSize && !jsonlPreviewRange(file.type, request.headers.range)) {
          throw new HttpError(413, '文件超过预览大小限制');
        }
        await sendFile(request, response, file, format.contentType, { 'Cache-Control': 'no-cache' });
        return;
      }
      const vendor = vendors.get(pathname);
      const publicFile = publicFiles.get(pathname);
      if (read && (vendor || publicFile)) {
        const [absolutePath, contentType] = vendor
          ? (Array.isArray(vendor) ? vendor : [vendor, 'text/javascript; charset=utf-8'])
          : [fileURLToPath(new URL(`../public/${publicFile[0]}`, import.meta.url)), publicFile[1]];
        const extra = {};
        if (pathname === '/docx.html') extra['Content-Security-Policy'] = docxPolicy;
        if (pathname === '/office-editor.html') extra['Content-Security-Policy'] = officePolicy;
        await sendFile(request, response, { absolutePath, info: await stat(absolutePath) }, contentType, extra);
        return;
      }
      throw new HttpError(404, '页面不存在');
    } catch (error) {
      if (response.headersSent || response.destroyed) {
        if (!response.destroyed) response.destroy();
        return;
      }
      if (!(error instanceof HttpError)) console.error(error);
      respondJSON(response, error.status ?? 500, { error: error.status ? error.message : '服务内部错误' });
    }
  });
  return server;
}
