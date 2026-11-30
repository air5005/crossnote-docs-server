import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { createServer, get as httpGet } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import JSZip from 'jszip';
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

test('publishes only node labels on loopback and keeps SSH off the shared library interface', async t => {
  const label = { id: 'example', host: '192.0.2.1', port: 22, name: 'Workstation', online: false };
  const registry = { list: () => [{ ...label, username: 'reader', hasSavedPassword: true, roots: ['/docs'] }] };
  const origin = 'http://127.0.0.1:40001';
  const server = createDocumentServer({ roots: [], remoteRegistry: registry, vendors: new Map(),
    getTerminalService: () => ({ origin }) });
  const local = await listen(server, '0.0.0.0', '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const get = base => fetch(new URL('/api/ssh-terminals', base));
  assert.deepEqual(await (await get(local)).json(), { origin, nodes: [label] });
  const lan = Object.values(os.networkInterfaces()).flat().find(ip => !ip.internal && ip.family === 'IPv4');
  if (lan) {
    assert.deepEqual(await (await get(httpOrigin(lan.address, server.address().port))).json(), { origin: null, nodes: [] });
  }
});

test('serves mixed documents and bridges the native Crossnote preview and editor', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-docs-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  await mkdir(path.join(root, '子目录'));
  const markdown = path.join(root, '子目录', '报告 #1.md');
  const configPath = path.join(root, 'settings.yaml');
  await Promise.all([
    writeFile(configPath, 'remoteNodes: []\n'),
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
    const config = '{&quot;enablePreviewZenMode&quot;:true}';
    const html = `<meta id="crossnote-data" data-config="${config}"><p>${url.searchParams.get('file')} ${config}</p>`;
    response.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': Buffer.byteLength(html) }).end(html);
  });
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const upstreamURL = await listen(upstream);
  const server = createDocumentServer({ root, configPath, upstream: upstreamURL, vendors: new Map() });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = await listen(server);

  const get = (route, relative, options) => fetch(new URL(
    relative === undefined ? route : `${route}?${new URLSearchParams({ path: relative })}`, url,
  ), options);
  const post = (relative, body, origin = url.origin) => get('/api/markdown', relative, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify(body),
  });

  const home = await (await get('/')).text();
  assert.equal((await get('/files/settings.yaml')).status, 404);
  assert.match(home, /id="open-file-search"/);
  assert.match(home, /id="document-tabs"/);
  assert.match(home, /src="\/search\.mjs"/);
  const searchModule = await get('/search.mjs');
  assert.equal(searchModule.status, 200);
  assert.match(searchModule.headers.get('content-type'), /^text\/javascript/);
  await searchModule.body.cancel();

  const listing = await (await get('/api/tree')).json();
  assert.deepEqual(listing.entries.map(({ name, type }) => [name, type]), [
    ['子目录', 'directory'], ['guide.docx', 'docx'], ['guide.pdf', 'pdf'],
  ]);
  const notePath = '子目录/报告 #1.md';
  const child = await (await get('/api/tree', '子目录')).json();
  assert.equal(child.entries[0].absolutePath, markdown);
  const preview = await get('/view/markdown', notePath);
  const html = await preview.text();
  assert.equal(html,
    '<meta id="crossnote-data" data-config="{&quot;enablePreviewZenMode&quot;:false}">' +
    `<p>${markdown} {&quot;enablePreviewZenMode&quot;:true}</p>`);
  assert.equal(Number(preview.headers.get('content-length')), Buffer.byteLength(html));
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
  const wordViewer = await get('/docx.html');
  assert.equal(wordViewer.status, 200);
  const wordPage = await wordViewer.text();
  assert.match(wordPage, /id="word-outline-toggle"/);
  assert.match(wordPage, /id="word-view-mode"/);
  assert.match(wordPage, /<option value="fit">/);
  const wordOutline = await get('/docx-outline.js');
  assert.equal(wordOutline.status, 200);
  assert.match(wordOutline.headers.get('content-type'), /javascript/);
  await wordOutline.body.cancel();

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

test('searches unexpanded folders by filename and path with bounded results', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-search-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = await realpath(temp);
  const notes = path.join(root, '设计', '归档');
  const hidden = path.join(root, '.hidden');
  const packages = path.join(root, 'node_modules');
  const batch = path.join(root, 'batch');
  await Promise.all([notes, hidden, packages, batch].map((folder) => mkdir(folder, { recursive: true })));
  await Promise.all([
    writeFile(path.join(root, '设计概览.Markdown'), 'example'),
    writeFile(path.join(notes, 'Guide #1.PDF'), 'PDF fixture'),
    writeFile(path.join(notes, '设计方案.docx'), 'DOCX fixture'),
    writeFile(path.join(notes, '设计报告.txt'), 'unsupported'),
    writeFile(path.join(notes, '.设计草案.md'), 'hidden'),
    writeFile(path.join(hidden, '设计草案.md'), 'hidden'),
    writeFile(path.join(packages, '设计依赖.md'), 'package files'),
    ...Array.from({ length: 101 }, (_, index) => writeFile(path.join(batch, `${index}.md`), 'example')),
  ]);

  const server = createDocumentServer({ root, upstream: new URL('http://127.0.0.1:1'), vendors: new Map() });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = await listen(server);
  async function search(query) {
    const response = await fetch(new URL(`/api/search?${new URLSearchParams({ q: query })}`, url));
    assert.equal(response.status, 200);
    return response.json();
  }
  async function refreshSearch() {
    const response = await fetch(new URL('/api/search/refresh', url), {
      method: 'POST', headers: { Origin: url.origin },
    });
    assert.equal(response.status, 204);
  }

  assert.deepEqual(await search('  '), { entries: [], hasMore: false });
  const matches = await search('设计');
  assert.equal(matches.hasMore, false);
  assert.deepEqual(matches.entries.map(({ path: relativePath, type }) => [relativePath, type]), [
    ['设计/归档/设计方案.docx', 'docx'], ['设计概览.Markdown', 'markdown'], ['设计/归档/Guide #1.PDF', 'pdf'],
  ]);
  assert.equal(matches.entries[1].absolutePath, path.join(root, '设计概览.Markdown'));
  assert.deepEqual((await search('归档\\GUIDE PDF')).entries.map((entry) => entry.path), ['设计/归档/Guide #1.PDF']);
  const truncated = await search('batch');
  assert.equal(truncated.entries.length, 100);
  assert.equal(truncated.hasMore, true);

  const oldNote = path.join(notes, 'Guide #1.PDF');
  await rename(oldNote, path.join(notes, 'Updated handbook.PDF'));
  await writeFile(path.join(notes, 'New note.md'), '# A new file');
  assert.deepEqual((await search('guide')).entries.map(({ name }) => name), ['Guide #1.PDF']);
  await refreshSearch();
  assert.deepEqual(await search('guide'), { entries: [], hasMore: false });
  assert.deepEqual((await search('handbook')).entries.map(({ name }) => name), ['Updated handbook.PDF']);
  assert.deepEqual((await search('new note')).entries.map(({ name }) => name), ['New note.md']);

  await t.test('omits linked folders', async (subtest) => {
    try {
      await symlink(notes, path.join(root, 'shortcut'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (error) {
      if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
      subtest.skip('symlink creation is unavailable');
      return;
    }
    await refreshSearch();
    assert.deepEqual(await search('shortcut'), { entries: [], hasMore: false });
    assert.deepEqual((await search('handbook')).entries.map((entry) => entry.path), ['设计/归档/Updated handbook.PDF']);
  });
});

test('mounts multiple directories and keeps duplicate paths, previews, and edits scoped to the selected root', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-mounts-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const first = path.join(temp, 'first', 'docs');
  const second = path.join(temp, 'second', 'docs');
  const records = '{"n":9007199254740993}\r\n{broken}\r\nfalse';
  const files = ['shared.md', 'shared.json', 'shared.xmind', 'shared.pdf', 'image.png'];
  const roots = await Promise.all([first, second].map(async (directory, index) => {
    await mkdir(directory, { recursive: true });
    await Promise.all(files.map((name) => writeFile(path.join(directory, name),
      name.endsWith('.json') ? JSON.stringify({ index }) : `${name}:${index}`)));
    await writeFile(path.join(directory, 'shared.JSONL'), records);
    await Promise.all(Array.from({ length: 51 }, (_, number) =>
      writeFile(path.join(directory, `batch-${number}.md`), 'fixture')));
    return realpath(directory);
  }));
  await writeFile(path.join(roots[0], 'first-only.png'), 'attachment');

  const upstream = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/api/command') {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      await writeFile(body.file, body.args[1]);
      response.writeHead(200).end('saved');
      return;
    }
    if (url.pathname.startsWith('/files/')) {
      response.writeHead(200).end(url.searchParams.get('root'));
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(url.searchParams.get('file'));
  });
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const upstreamURL = await listen(upstream);

  async function start(directories) {
    const server = createDocumentServer({ roots: directories, upstream: upstreamURL, vendors: new Map() });
    t.after(() => { server.close(); server.closeAllConnections(); });
    return listen(server);
  }

  const url = await start(roots);
  const get = (route, query = {}, base = url, options) =>
    fetch(new URL(`${route}?${new URLSearchParams(query)}`, base), options);
  const listing = await (await get('/api/tree')).json();
  assert.deepEqual(listing.roots.map(({ id, name }) => [id, name]), [['0', 'docs (1)'], ['1', 'docs (2)']]);
  assert.ok(listing.entries.every(({ root, rootKey }) => root === '0' && rootKey === listing.roots[0].key));
  const key = listing.roots[1].key;

  const secondListing = await (await get('/api/tree', { root: key })).json();
  assert.ok(secondListing.entries.every(({ root, rootKey }) => root === '1' && rootKey === key));
  assert.deepEqual(secondListing.entries.filter(({ name }) => name.startsWith('shared.')).map(({ type }) => type),
    ['json', 'jsonl', 'markdown', 'pdf', 'xmind']);

  const search = await (await get('/api/search', { q: 'shared' })).json();
  assert.equal(search.entries.length, 10);
  assert.equal(search.hasMore, false);
  assert.deepEqual(search.entries.filter(({ type }) => type === 'markdown').map(({ root, absolutePath }) => [root, absolutePath]),
    roots.map((directory, index) => [String(index), path.join(directory, 'shared.md')]));
  const capped = await (await get('/api/search', { q: 'batch-' })).json();
  assert.equal(capped.entries.length, 100);
  assert.equal(capped.hasMore, true);
  const scoped = await (await get('/api/search', { q: 'shared', root: key })).json();
  assert.equal(scoped.entries.length, 5);
  assert.ok(scoped.entries.some((entry) => entry.name === 'shared.JSONL' && entry.type === 'jsonl'));

  const json = await get('/api/format', { path: 'shared.json', root: '1' });
  assert.match(json.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await json.json(), { index: 1 });
  const jsonl = await get('/api/format', { path: 'shared.JSONL', root: key });
  assert.equal(jsonl.status, 200);
  assert.equal(jsonl.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(await jsonl.text(), records);
  const mind = await get('/api/format', { path: 'shared.xmind', root: key });
  assert.equal(mind.headers.get('content-type'), 'application/vnd.xmind.workbook');
  assert.equal(await mind.text(), 'shared.xmind:1');
  assert.equal((await get('/api/format', { path: 'shared.md', root: key })).status, 404);
  assert.equal((await get('/api/format', { path: 'shared.json', root: '123' })).status, 404);
  const tooLarge = path.join(roots[1], 'too-large.json');
  await writeFile(tooLarge, '');
  await truncate(tooLarge, 16 * 1024 * 1024 + 1);
  assert.equal((await get('/api/format', { path: 'too-large.json', root: key })).status, 413);
  const size = 18 * 1024 * 1024;
  const log = path.join(roots[1], 'large.JSONL');
  await writeFile(log, '{}\n');
  await truncate(log, size);
  const ranged = (name, range) => get('/api/format', { path: name, root: key }, url, { headers: { Range: range } });
  const firstBytes = await ranged('large.JSONL', 'bytes=0-2');
  assert.equal(firstBytes.status, 206);
  assert.equal(firstBytes.headers.get('content-range'), `bytes 0-2/${size}`);
  assert.equal(await firstBytes.text(), '{}\n');
  const lastByte = await ranged('large.JSONL', `bytes=${size - 1}-${size + 4}`);
  assert.equal(lastByte.status, 206);
  assert.equal(lastByte.headers.get('content-length'), '1');
  assert.equal((await get('/api/format', { path: 'large.JSONL', root: key })).status, 413);
  assert.equal((await ranged('large.JSONL', 'bytes=0-1048576')).status, 413);
  assert.equal((await ranged('too-large.json', 'bytes=0-2')).status, 413);
  await writeFile(path.join(roots[1], 'empty.jsonl'), '');
  const empty = await ranged('empty.jsonl', 'bytes=0-65535');
  assert.equal(empty.status, 416);
  assert.equal(empty.headers.get('content-range'), 'bytes */0');
  const viewer = await get('/formats.html', { type: 'xmind', path: 'shared.xmind', root: key });
  assert.equal(viewer.status, 200);
  assert.match(await viewer.text(), /src="\/formats\.mjs"/);
  assert.equal(await (await get('/view/pdf', { path: 'shared.pdf', root: key })).text(), 'shared.pdf:1');
  assert.equal(await (await get('/view/markdown', { path: 'shared.md', root: key })).text(), path.join(roots[1], 'shared.md'));
  assert.equal(await (await get('/files/image.png', { root: key })).text(), '1');
  assert.equal((await get('/files/first-only.png', { root: '1' })).status, 404);

  const reordered = await start([...roots].reverse());
  const edited = await get('/api/markdown', { path: 'shared.md', root: key }, reordered, {
    method: 'POST',
    headers: { Origin: reordered.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'updateMarkdown', text: '# Scope kept' }),
  });
  assert.equal(edited.status, 200);
  assert.equal(await readFile(path.join(roots[1], 'shared.md'), 'utf8'), '# Scope kept');
  assert.equal(await readFile(path.join(roots[0], 'shared.md'), 'utf8'), 'shared.md:0');
});

test('discovers and serves XLSX previews with root scoping and a compressed file size limit', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-xlsx-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = 'sales report.XLSX';
  const spreadsheetType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const relationNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const packageRelations = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const workbooks = await Promise.all([101, 202].map(async (total) => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${spreadsheetType}.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
    </Types>`);
    zip.file('_rels/.rels', `<Relationships xmlns="${packageRelations}">
      <Relationship Id="rId1" Target="xl/workbook.xml" Type="${relationNamespace}/officeDocument"/>
    </Relationships>`);
    zip.file('xl/workbook.xml', `<workbook xmlns="${sheetNamespace}" xmlns:r="${relationNamespace}">
      <sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets>
    </workbook>`);
    zip.file('xl/_rels/workbook.xml.rels', `<Relationships xmlns="${packageRelations}">
      <Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="${relationNamespace}/worksheet"/>
    </Relationships>`);
    zip.file('xl/worksheets/sheet1.xml', `<worksheet xmlns="${sheetNamespace}">
      <sheetData><row r="1"><c r="A1"><v>${total}</v></c></row></sheetData>
    </worksheet>`);
    return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  }));
  const roots = await Promise.all(workbooks.map(async (contents, index) => {
    const directory = path.join(temp, `root-${index}`);
    await mkdir(directory);
    await writeFile(path.join(directory, file), contents);
    return realpath(directory);
  }));
  const oversized = path.join(roots[1], 'oversized.xlsx');
  await writeFile(oversized, '');
  await truncate(oversized, 16 * 1024 * 1024 + 1);

  const server = createDocumentServer({ roots, upstream: new URL('http://127.0.0.1:1'), vendors: new Map() });
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = await listen(server);
  const get = (route, query = {}, options) => fetch(new URL(`${route}?${new URLSearchParams(query)}`, origin), options);

  const listing = await (await get('/api/tree')).json();
  assert.ok(listing.entries.some((entry) => entry.path === file && entry.type === 'xlsx'));
  const rootKey = listing.roots[1].key;
  const search = await (await get('/api/search', { q: 'sales report', root: rootKey })).json();
  assert.deepEqual(search.entries.map(({ path, type, root }) => [path, type, root]), [[file, 'xlsx', '1']]);

  for (const [index, root] of ['0', rootKey].entries()) {
    const response = await get('/api/format', { path: file, root });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), spreadsheetType);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), workbooks[index]);
  }
  assert.equal((await get('/api/format', { path: file, root: 'missing' })).status, 404);
  assert.equal((await get('/api/format', { path: 'oversized.xlsx', root: rootKey })).status, 413);
  assert.equal((await get('/api/format', { path: file, root: rootKey }, {
    method: 'POST', headers: { Origin: origin.origin },
  })).status, 404);
});
