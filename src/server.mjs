import { stat } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createSearchIndex, docxType, HttpError, listDirectory, pdfType, resolveDocument, sendFile } from './files.mjs';

const publicFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/search.mjs', ['search.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/docx.html', ['docx.html', 'text/html; charset=utf-8']],
  ['/docx.js', ['docx.js', 'text/javascript; charset=utf-8']],
]);

const docxPolicy = [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'",
  'img-src blob: data:', 'font-src blob: data:', "base-uri 'none'", "form-action 'none'",
].join('; ');

export function httpOrigin(address, port) {
  const host = address.includes(':') ? `[${address}]` : address;
  return new URL(`http://${host}:${port}`).origin;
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
    if (size > 8 * 1024 * 1024) throw new HttpError(413, 'Markdown 文件过大');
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

async function getFile(root, relativePath, expectedType) {
  const file = await resolveDocument(root, relativePath);
  if (!file.info.isFile() || (expectedType && file.type !== expectedType)) {
    throw new HttpError(404, '文件不存在');
  }
  return file;
}

export function createDocumentServer({ root, upstream, vendors }) {
  const searchIndex = createSearchIndex(root);
  void searchIndex.refresh().catch((error) => console.error('文件索引初始化失败', error));
  const server = createServer(async (request, response) => {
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
      const get = request.method === 'GET';
      const read = get || request.method === 'HEAD';

      if (get && pathname === '/api/tree') {
        respondJSON(response, 200, await listDirectory(root, relativePath ?? ''));
        return;
      }
      if (get && pathname === '/api/search') {
        const results = await searchIndex.search(url.searchParams.get('q') ?? '');
        if (!response.destroyed) {
          response.setHeader('Cache-Control', 'no-store');
          respondJSON(response, 200, results);
        }
        return;
      }
      if (request.method === 'POST' && pathname === '/api/search/refresh') {
        await searchIndex.refresh();
        if (!response.destroyed) response.writeHead(204).end();
        return;
      }
      if (get && pathname === '/view/markdown') {
        const file = await getFile(root, relativePath, 'markdown');
        await proxy(request, response, upstream, `/preview?${new URLSearchParams({ file: file.absolutePath })}`, {
          transformHTML: enablePreviewEditor,
        });
        return;
      }
      if (request.method === 'POST' && pathname === '/api/markdown') {
        const file = await getFile(root, relativePath, 'markdown');
        const input = await readJSON(request);
        let args;
        if (input?.command === 'refreshPreview') args = [file.absolutePath];
        if (input?.command === 'updateMarkdown' && typeof input.text === 'string') args = [file.absolutePath, input.text];
        if (!args) throw new HttpError(400, 'Markdown 操作无效');
        const body = JSON.stringify({
          command: input.command, args, file: file.absolutePath,
        });
        await proxy(request, response, upstream, '/api/command', { body });
        return;
      }
      if (get && (pathname === '/api/events' || pathname.startsWith('/assets/'))) {
        await proxy(request, response, upstream, pathname);
        return;
      }
      if (get && pathname.startsWith('/files/')) {
        const attachment = decodeAttachmentPath(pathname);
        await getFile(root, attachment);
        const encoded = attachment.split('/').map(encodeURIComponent).join('/');
        await proxy(request, response, upstream, `/files/${encoded}`);
        return;
      }
      if (read && (pathname === '/view/pdf' || pathname === '/api/document')) {
        const pdf = pathname === '/view/pdf';
        const file = await getFile(root, relativePath, pdf ? 'pdf' : 'docx');
        await sendFile(request, response, file, pdf ? pdfType : docxType, { 'Content-Disposition': 'inline' });
        return;
      }
      const vendor = vendors.get(pathname);
      const publicFile = publicFiles.get(pathname);
      if (read && (vendor || publicFile)) {
        const [absolutePath, contentType] = vendor
          ? [vendor, 'text/javascript; charset=utf-8']
          : [fileURLToPath(new URL(`../public/${publicFile[0]}`, import.meta.url)), publicFile[1]];
        const extra = {};
        if (pathname === '/docx.html') extra['Content-Security-Policy'] = docxPolicy;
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
