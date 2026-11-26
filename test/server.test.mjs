import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDocumentServer } from '../src/server.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return new URL(`http://127.0.0.1:${server.address().port}`);
}

test('serves mixed documents and bridges the native Crossnote preview and editor', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-docs-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(path.join(root, '子目录'));
  const markdown = path.join(root, '子目录', '报告 #1.md');
  await Promise.all([
    writeFile(markdown, '# 原文件'),
    writeFile(path.join(root, 'guide.pdf'), '%PDF-1.7\n'),
    writeFile(path.join(root, 'guide.docx'), 'Word fixture'),
    writeFile(path.join(root, 'notes.txt'), 'Hidden from the document tree'),
  ]);

  const upstreamCalls = [];
  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/command') {
      const parts = [];
      for await (const part of request) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      upstreamCalls.push({ origin: request.headers.origin, ...body });
      if (body.command === 'updateMarkdown') await writeFile(body.args[0], body.args[1]);
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (url.pathname === '/api/events') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' }).end('data: {"type":"updateHtml"}\n\n');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(url.searchParams.get('file'));
  });
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const upstreamURL = await listen(upstream);
  const server = createDocumentServer({ root, upstream: upstreamURL, vendors: new Map() });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = await listen(server);

  const get = (route, relative, options) => fetch(new URL(
    relative === undefined ? route : `${route}?${new URLSearchParams({ path: relative })}`, url,
  ), options);
  const post = (relative, body, origin = url.origin) => get('/api/markdown', relative, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });

  const listing = await (await get('/api/tree')).json();
  assert.deepEqual(listing.entries.map(({ name, type }) => [name, type]), [
    ['子目录', 'directory'], ['guide.docx', 'docx'], ['guide.pdf', 'pdf'],
  ]);
  const notePath = '子目录/报告 #1.md';
  const child = await (await get('/api/tree', '子目录')).json();
  assert.equal(child.entries[0].absolutePath, markdown);
  assert.equal(await (await get('/view/markdown', notePath)).text(), markdown);
  assert.match(await (await get('/api/events')).text(), /updateHtml/);

  assert.equal((await post(notePath, { command: 'refreshPreview' })).status, 200);
  assert.equal((await post(notePath, { command: 'updateMarkdown', text: '# 浏览器编辑' })).status, 200);
  assert.equal(await readFile(markdown, 'utf8'), '# 浏览器编辑');
  assert.deepEqual(upstreamCalls.map(({ origin, command, file }) => [origin, command, file]), [
    [upstreamURL.origin, 'refreshPreview', markdown], [upstreamURL.origin, 'updateMarkdown', markdown],
  ]);
  assert.equal((await post(notePath, { command: 'updateMarkdown', text: '无效' }, 'https://example.com')).status, 403);
  assert.equal((await post(notePath, { command: 'unknown' })).status, 400);
  assert.equal((await get('/api/tree', '../')).status, 400);
  assert.equal((await get('/view/markdown', 'guide.pdf')).status, 404);

  const pdf = await get('/view/pdf', 'guide.pdf', { headers: { Range: 'bytes=0-3' } });
  assert.equal(pdf.status, 206);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.equal(await pdf.text(), '%PDF');
  const word = await get('/api/document', 'guide.docx');
  assert.equal(word.status, 200);
  assert.match(word.headers.get('content-type'), /wordprocessingml/);
  assert.equal(await word.text(), 'Word fixture');
});
