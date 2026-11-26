import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createDocumentServer, httpOrigin } from '../src/server.mjs';

async function listen(server, host = '127.0.0.1', accessAddress = host) {
  server.listen(0, host);
  await once(server, 'listening');
  return new URL(httpOrigin(accessAddress, server.address().port));
}

function getWithHost(url, host) {
  return new Promise((resolve, reject) => {
    httpGet(url, { headers: { Host: host } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    }).once('error', reject);
  });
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

  const address = Object.values(os.networkInterfaces()).flat()
    .find((item) => item?.family === 'IPv4' && !item.internal)?.address;
  await t.test('reads and saves through an IPv4 interface', { skip: !address }, async (subtest) => {
    for (const host of [address, '0.0.0.0']) {
      const lan = createDocumentServer({ root, upstream: upstreamURL, vendors: new Map() });
      subtest.after(() => { lan.close(); lan.closeAllConnections(); });
      const lanURL = await listen(lan, host, address);
      const treeURL = new URL('/api/tree', lanURL);
      const response = await fetch(treeURL);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).entries[0].name, '子目录');

      const saveURL = new URL(`/api/markdown?${new URLSearchParams({ path: notePath })}`, lanURL);
      const send = (origin) => fetch(saveURL, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ command: 'updateMarkdown', text: `# 网卡 ${host}` }),
      });
      assert.equal((await send(lanURL.origin)).status, 200);
      assert.equal(await readFile(markdown, 'utf8'), `# 网卡 ${host}`);
      assert.equal((await send('https://example.com')).status, 403);
      assert.equal(await getWithHost(treeURL, `example.com:${lanURL.port}`), 403);
    }
  });

  await t.test('accepts IPv6 and mapped IPv4 on a dual-stack listener', async (subtest) => {
    const dual = createDocumentServer({ root, upstream: upstreamURL, vendors: new Map() });
    subtest.after(() => { dual.close(); dual.closeAllConnections(); });
    let ipv6;
    try {
      ipv6 = await listen(dual, '::', '::1');
    } catch (error) {
      if (error.code !== 'EAFNOSUPPORT' && error.code !== 'EADDRNOTAVAIL') throw error;
      subtest.skip('IPv6 is unavailable');
      return;
    }
    assert.equal((await fetch(new URL('/api/tree', ipv6))).status, 200);
    const ipv4 = new URL(httpOrigin('127.0.0.1', dual.address().port));
    const fromIPv4 = await fetch(new URL('/api/tree', ipv4)).catch((error) => {
      if (error.cause?.code !== 'ECONNREFUSED') throw error;
      return null;
    });
    if (fromIPv4) assert.equal(fromIPv4.status, 200);
  });
});
