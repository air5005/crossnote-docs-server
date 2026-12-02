import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createRemoteRegistry } from '../src/remote-ssh.mjs';
import { createDocumentServer } from '../src/server.mjs';

async function listen(t, server) {
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return new URL('http://127.0.0.1:' + server.address().port);
}

test('publishes canonical host IPs for each remote mount in the tree and status', async (t) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crossnote-remote-hosts-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = path.join(directory, 'config.yaml');
  const profile = { username: 'reader', port: 22, fingerprint: 'SHA256:' + 'A'.repeat(43) };
  const linux = { ...profile, name: 'Linux', host: '192.0.2.10', id: randomUUID(), directory: '/docs' };
  const extra = { ...profile, name: 'Other login', host: '::ffff:192.0.2.10', port: 2222, username: 'other',
    id: randomUUID(), roots: [{ id: randomUUID(), path: '/a' }, { id: randomUUID(), path: '/b' }] };
  const mac = { ...profile, name: 'Mac', host: '[2001:db8:0:0::1]', id: randomUUID(), directory: '/docs' };
  await writeFile(configPath + '.remote.json', JSON.stringify({ version: 1, profiles: [linux, extra, mac] }));
  const remoteRegistry = await createRemoteRegistry({ configPath });
  t.after(() => remoteRegistry.close());
  const origin = await listen(t, createDocumentServer({ roots: [directory], remoteRegistry, vendors: new Map() }));
  const expected = [
    [linux.id, 'Linux', '192.0.2.10'],
    ...extra.roots.map((root) => [root.id, extra.name + ' · ' + root.path, '192.0.2.10']),
    [mac.id, 'Mac', '2001:db8::1'],
  ].map(([id, name, host]) => ({ id: 'remote:' + id, key: 'remote:' + id, name, host, remote: true, online: false }));
  const tree = await (await fetch(new URL('/api/tree', origin))).json();
  assert.equal(Object.hasOwn(tree.roots[0], 'host'), false);
  assert.deepEqual(tree.roots.slice(1), expected);
  const status = await (await fetch(new URL('/api/remote-status', origin))).json();
  assert.deepEqual(status.roots, expected);
});

test('relays only the requested bytes of a large remote JSONL preview', async (t) => {
  const size = 18 * 1024 * 1024;
  const upstream = await listen(t, createServer((req, res) => {
    const file = new URL(req.url, 'http://localhost').searchParams.get('path');
    if (file === 'empty.jsonl') {
      // Go's http.ServeContent ignores Range on an empty file.
      res.writeHead(200, { 'Content-Length': 0 }).end();
    } else if (file === 'unavailable.jsonl') {
      res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end('range out of bounds');
    } else if (file === 'wrong.jsonl') {
      res.writeHead(206, { 'Content-Range': `bytes 1-3/${size}`, 'Content-Length': 3 }).end('{}\n');
    } else if (file === 'large.jsonl' && req.headers.range === 'bytes=8-10') {
      res.writeHead(206, { 'Content-Range': `bytes 8-10/${size}`, 'Content-Length': 3 }).end('{}\n');
    } else {
      res.writeHead(200, { 'Content-Length': size }).flushHeaders();
      // An upstream that ignores Range must be rejected from headers alone.
    }
  }));
  const remoteRegistry = {
    mounts: () => [{ id: 'one', name: 'Logs', online: true }],
    request: (id, endpoint, options) => new Promise((resolve, reject) => {
      request(new URL(endpoint, upstream), options, resolve).on('error', reject).end();
    }),
  };
  const origin = await listen(t, createDocumentServer({ roots: [], remoteRegistry, vendors: new Map() }));
  const get = (file, range) => fetch(new URL('/api/format?' + new URLSearchParams({ root: 'remote:one', path: file }), origin), {
    headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(4000),
  });
  const page = await get('large.jsonl', 'bytes=8-10');
  assert.equal(page.status, 206);
  assert.equal(page.headers.get('content-range'), `bytes 8-10/${size}`);
  assert.equal(await page.text(), '{}\n');
  assert.equal((await get('large.jsonl')).status, 413);
  assert.equal((await get('large.jsonl', 'bytes=0-1048576')).status, 413);
  assert.equal((await get('ignored.jsonl', 'bytes=0-2')).status, 502);
  assert.equal((await get('wrong.jsonl', 'bytes=0-2')).status, 502);
  const empty = await get('empty.jsonl', 'bytes=0-65535');
  assert.equal(empty.status, 416);
  assert.equal(empty.headers.get('content-range'), 'bytes */0');
  const pastEnd = await get('unavailable.jsonl', `bytes=${size}-${size + 9}`);
  assert.equal(pastEnd.status, 416);
  assert.equal(pastEnd.headers.get('content-range'), `bytes */${size}`);
  assert.equal(await pastEnd.text(), '');
});

test('writes back Markdown only to a writable remote mount and propagates revision conflicts', async (t) => {
  let text = '# Existing';
  let revision = 'a'.repeat(64);
  let writable = false;
  const requests = [];
  const upstream = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push([req.method, url.pathname, url.searchParams.get('path')]);
    if (url.pathname === '/v1/tree' || url.pathname === '/v1/search') {
      res.end(JSON.stringify({ entries: [{ path: 'nested/guide.md', name: 'guide.md', type: 'markdown' }] }));
      return;
    }
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks));
      if (input.revision !== revision) {
        res.writeHead(409).end();
        return;
      }
      text = input.text;
      revision = 'b'.repeat(64);
    }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ text, revision }));
  }));
  const registry = {
    mounts: () => [{ id: 'test', name: 'Remote', online: true, writable }],
    request: (id, route, { method, body }) => new Promise((resolve, reject) => {
      assert.equal(id, 'test');
      request(new URL(route, upstream), { method }, resolve).once('error', reject).end(body);
    }),
  };
  const origin = await listen(t, createDocumentServer({ roots: [], remoteRegistry: registry, vendors: new Map() }));
  const mount = 'remote:test';
  const source = new URL('/api/markdown?' + new URLSearchParams({ root: mount, path: 'nested/guide.md' }), origin);
  const post = (input, requestOrigin = origin.origin) => fetch(source, {
    method: 'POST', headers: { Origin: requestOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
  const initial = revision;
  assert.equal((await post({ command: 'saveSource', text: '# Blocked', revision })).status, 405);
  assert.deepEqual(requests, []);

  writable = true;
  assert.equal((await post({ command: 'saveSource', text: '# Blocked', revision }, 'https://example.org')).status, 403);
  assert.deepEqual(requests, []);
  const status = await (await fetch(new URL('/api/remote-status', origin))).json();
  assert.equal(status.roots[0].writable, true);
  const tree = await (await fetch(new URL('/api/tree?' + new URLSearchParams({ root: mount }), origin))).json();
  assert.equal(tree.entries[0].writable, true);
  const search = await (await fetch(new URL('/api/search?q=guide', origin))).json();
  assert.equal(search.entries[0].writable, true);
  assert.deepEqual(await (await fetch(source)).json(), { text: '# Existing', revision: initial });
  assert.deepEqual(requests.at(-1), ['GET', '/v1/markdown', 'nested/guide.md']);
  const draft = await (await post({ command: 'previewDraft', text: '# Draft\n\n![A](../a.svg)\n\n<i>Plain HTML</i>' })).json();
  assert.match(draft.html, /<h1[^>]+data-source-line="1"[^>]*>Draft<\/h1>/);
  assert.match(draft.html, /src="\/api\/remote-image\?root=remote%3Atest&amp;path=a\.svg"/);
  assert.doesNotMatch(draft.html, /<i>/);
  assert.deepEqual(requests.at(-1), ['GET', '/v1/markdown', 'nested/guide.md']);
  const saved = await post({ command: 'saveSource', text: '# Saved', revision: initial });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { text: '# Saved', revision: 'b'.repeat(64) });
  assert.deepEqual(requests.at(-1), ['POST', '/v1/markdown', 'nested/guide.md']);
  assert.equal((await post({ command: 'saveSource', text: '# Old draft', revision: initial })).status, 409);
  assert.equal(text, '# Saved');
  writable = false;
  assert.equal((await post({ command: 'saveSource', text: '# Revoked', revision })).status, 405);
  assert.equal(text, '# Saved');
});

test('streams replacement bytes for any existing remote file and keeps download as an attachment', async (t) => {
  const filePath = 'nested/配置 & 说明.bin';
  const original = Buffer.from([1, 0, 2, 255]);
  let data = original;
  const revision = 'a'.repeat(64);
  let writable = true;
  const upstream = await listen(t, createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/v1/tree') {
      assert.equal(url.searchParams.get('files'), '1');
      res.end(JSON.stringify({ entries: [{ path: filePath, name: path.posix.basename(filePath), type: 'file' }] }));
      return;
    }
    assert.equal(url.searchParams.get('path'), filePath);
    if (url.pathname === '/v1/download') {
      res.writeHead(200, { 'Content-Length': data.length, 'Content-Type': 'text/html' }).end(data);
      return;
    }
    if (url.pathname === '/v1/file-replace') {
      if (url.searchParams.get('revision') !== revision) {
        res.writeHead(409).end();
        return;
      }
      assert.equal(req.headers['content-type'], 'application/octet-stream');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      data = Buffer.concat(chunks);
    } else {
      assert.equal(url.pathname, '/v1/file-version');
    }
    res.end(JSON.stringify({ revision, size: data.length }));
  }));
  const registry = {
    mounts: () => [{ id: 'test', name: 'Remote', online: true, fileWrite: true, writable }],
    request: (id, route, { method, body, headers }) => new Promise((resolve, reject) => {
      assert.equal(id, 'test');
      const outgoing = request(new URL(route, upstream), { method, headers }, resolve).once('error', reject);
      if (body) body.pipe(outgoing);
      else outgoing.end();
    }),
  };
  const origin = await listen(t, createDocumentServer({ roots: [], remoteRegistry: registry }));
  const query = new URLSearchParams({ root: 'remote:test', path: filePath });
  const url = new URL('/api/remote-file?' + query, origin);
  const tree = await (await fetch(new URL('/api/tree?root=remote%3Atest', origin))).json();
  assert.equal(tree.entries[0].type, 'file');
  const download = await fetch(url + '&action=download');
  assert.equal(download.headers.get('content-type'), 'application/octet-stream');
  assert.match(download.headers.get('content-disposition'), /^attachment;/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), original);
  assert.deepEqual(await (await fetch(url + '&action=version')).json(), { revision, size: original.length });
  const replace = (base, body) => fetch(url + '&revision=' + base, {
    method: 'POST', headers: { Origin: origin.origin, 'Content-Type': 'application/octet-stream' }, body,
  });
  const bytes = Buffer.from([0, 254, 5, 255, 2]);
  assert.equal((await replace(revision, bytes)).status, 200);
  assert.deepEqual(data, bytes);
  assert.equal((await replace('b'.repeat(64), original)).status, 409);
  writable = false;
  assert.equal((await replace(revision, original)).status, 405);
  assert.deepEqual(data, bytes);
});

test('uploads new remote files and forwards resumable downloads without a whole-transfer deadline', async (t) => {
  const relative = 'archives/安装 包.bin';
  const bytes = Buffer.from([0, 255, 34, 1, 16, 88]);
  const requests = [];
  let file;
  let writable = true;
  const mount = 'remote:test';
  const registry = {
    mounts: () => [{ id: 'test', name: 'Remote', online: true, fileWrite: true, fileUpload: true, writable }],
    async request(id, endpoint, options) {
      assert.equal(id, 'test');
      const url = new URL(endpoint, 'http://localhost');
      assert.equal(url.searchParams.get('path'), relative);
      requests.push({ route: url.pathname, method: options.method, transfer: options.transfer, headers: options.headers });
      if (options.method === 'POST') {
        const chunks = [];
        for await (const chunk of options.body) chunks.push(chunk);
        if (file) return Object.assign(Readable.from([]), { statusCode: 409, headers: {} });
        file = Buffer.concat(chunks);
        return Object.assign(Readable.from([Buffer.from(JSON.stringify({ size: file.length }))]), { statusCode: 200, headers: {} });
      }
      const body = file.subarray(2, 5);
      return Object.assign(Readable.from([body]), { statusCode: 206, headers: {
        'content-length': String(body.length), 'content-range': 'bytes 2-4/6',
        'accept-ranges': 'bytes', 'last-modified': 'Wed, 02 Dec 2026 00:00:00 GMT',
      } });
    },
  };
  const origin = await listen(t, createDocumentServer({ roots: [], remoteRegistry: registry }));
  const requestURL = (action) => new URL('/api/remote-file?' + new URLSearchParams({ action, root: mount, path: relative }), origin);
  const post = () => fetch(requestURL('upload'), {
    method: 'POST', headers: { Origin: origin.origin, 'Content-Type': 'application/octet-stream' }, body: bytes,
  });
  const status = await (await fetch(new URL('/api/remote-status', origin))).json();
  assert.equal(status.roots[0].fileUpload, true);
  const uploaded = await post();
  assert.equal(uploaded.status, 200);
  assert.deepEqual(await uploaded.json(), { size: bytes.length });
  assert.deepEqual(file, bytes);
  assert.equal(requests[0].route, '/v1/upload');
  assert.equal(requests[0].transfer, true);
  assert.equal((await post()).status, 409);
  writable = false;
  assert.equal((await post()).status, 405);
  const download = await fetch(requestURL('download'), { headers: { Range: 'bytes=2-4', 'If-Range': 'Wed, 02 Dec 2026 00:00:00 GMT' } });
  assert.equal(download.status, 206);
  assert.equal(download.headers.get('content-range'), 'bytes 2-4/6');
  assert.equal(download.headers.get('accept-ranges'), 'bytes');
  assert.equal(download.headers.get('last-modified'), 'Wed, 02 Dec 2026 00:00:00 GMT');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes.subarray(2, 5));
  assert.equal(requests.at(-1).headers.range, 'bytes=2-4');
  assert.equal(requests.at(-1).headers['if-range'], 'Wed, 02 Dec 2026 00:00:00 GMT');
  assert.equal(requests.at(-1).transfer, true);
});

test('streams ZIP downloads and scopes folder creation and renames to writable remote roots', async (t) => {
  const archive = Buffer.from('example ZIP stream');
  const calls = [];
  let writable = false;
  let fileManage = true;
  const upstream = await listen(t, createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/v1/archive') {
      res.writeHead(200, { 'Content-Type': 'application/zip' });
      res.write(archive.subarray(0, 3));
      res.end(archive.subarray(3));
      return;
    }
    res.writeHead(url.searchParams.get('name') === 'existing.txt' ? 409 : 204).end();
  }));
  const remoteRegistry = {
    mounts: () => [{ id: 'one', name: '远端 · /docs', online: true, fileWrite: true, fileManage, writable }],
    request(id, endpoint, options) {
      calls.push({ id, endpoint, ...options });
      return new Promise((resolve, reject) => {
        request(new URL(endpoint, upstream), { method: options.method }, resolve).once('error', reject).end();
      });
    },
  };
  const origin = await listen(t, createDocumentServer({ roots: [], remoteRegistry, vendors: new Map() }));
  const fileURL = (action, path, extra) => new URL('/api/remote-file?' +
    new URLSearchParams({ root: 'remote:one', action, path, ...extra }), origin);
  const post = (action, path, extra, headers = { Origin: origin.origin }) =>
    fetch(fileURL(action, path, extra), { method: 'POST', headers });
  assert.equal((await (await fetch(new URL('/api/remote-status', origin))).json()).roots[0].fileManage, true);

  const download = await fetch(fileURL('archive', 'nested/资料 & 报告'), { headers: { Range: 'bytes=1-3' } });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  assert.equal(decodeURIComponent(download.headers.get('content-disposition').split("''")[1]), '资料 & 报告.zip');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive);
  assert.equal(calls[0].endpoint, '/v1/archive?path=nested%2F%E8%B5%84%E6%96%99+%26+%E6%8A%A5%E5%91%8A');
  assert.equal(calls[0].transfer, true);
  assert.equal(calls[0].headers, undefined);
  const rootArchive = await fetch(fileURL('archive', ''));
  assert.equal(rootArchive.status, 200);
  await rootArchive.arrayBuffer();
  const metadata = await fetch(fileURL('archive', 'nested/资料 & 报告'), { method: 'HEAD' });
  assert.equal(metadata.status, 200);
  assert.equal(metadata.headers.get('content-disposition'), download.headers.get('content-disposition'));
  assert.equal(await metadata.text(), '');
  assert.equal(calls.at(-1).transfer, false);

  assert.equal((await post('rename', 'file.txt', { name: 'renamed.txt' })).status, 405);
  assert.equal((await post('mkdir', 'nested/folder')).status, 405);
  assert.equal(calls.length, 3);

  writable = true;
  assert.equal((await post('rename', 'file.txt', { name: 'renamed.txt' }, { Origin: 'https://example.org' })).status, 403);
  for (const name of ['../x', 'a/b', 'a\\b', '.hidden', 'node_modules', '']) {
    assert.equal((await post('rename', 'file.txt', { name })).status, 400);
  }
  assert.equal((await post('rename', '', { name: 'new' })).status, 400);
  assert.equal((await post('mkdir', '../folder')).status, 400);
  assert.equal(calls.length, 3);
  const renamed = await post('rename', 'nested/file.txt', { name: '新 文件.txt' });
  assert.equal(renamed.status, 204);
  assert.equal(calls.at(-1).endpoint, '/v1/rename?path=nested%2Ffile.txt&name=%E6%96%B0+%E6%96%87%E4%BB%B6.txt');
  const conflict = await post('rename', 'nested/file.txt', { name: 'existing.txt' });
  assert.equal(conflict.status, 409);
  assert.match((await conflict.json()).error, /同名/);
  assert.equal((await post('mkdir', 'nested/folder')).status, 204);
  assert.equal(calls.at(-1).endpoint, '/v1/mkdir?path=nested%2Ffolder');

  fileManage = false;
  assert.equal((await fetch(fileURL('archive', 'nested'))).status, 405);
  assert.equal((await post('rename', 'nested/file.txt', { name: 'new.txt' })).status, 405);
});

test('mounts read-only remote files alongside local files and tolerates disconnection', async (t) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crossnote-remote-gateway-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, 'guide.md'), '# local');
  const markdown = [
    '# Guide', '### 章节 A', '[定位](#章节-a)',
    '[链接](../manual.pdf#page=2)', '![配图](../image.png)',
    '![调度图](<../assets/调度 图.SVG>)',
    '<script>alert(1)</script>', '![外站](https://example.com/track.png)',
  ].join('\n\n');
  const svgPath = 'assets/调度 图.SVG';
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="30"><rect width="40" height="30" style="fill:green"/></svg>';
  const entries = [
    { path: 'nested/guide.md', name: 'guide.md', type: 'markdown', absolutePath: '/private/guide.md' },
    { path: 'manual.pdf', name: 'manual.pdf', type: 'pdf' },
  ];
  const upstream = await listen(t, createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/v1/tree' || url.pathname === '/v1/search') {
      res.end(JSON.stringify({ entries, hasMore: false }));
      return;
    }
    const file = url.searchParams.get('path');
    if (file === 'nested/guide.md') {
      res.writeHead(200, { 'Content-Length': Buffer.byteLength(markdown) }).end(markdown);
    } else if (file === 'manual.pdf' && req.headers.range === 'bytes=0-3') {
      res.writeHead(206, { 'Content-Length': 4, 'Content-Range': 'bytes 0-3/8', 'Accept-Ranges': 'bytes' }).end('%PDF');
    } else if (file === 'big.json') {
      res.writeHead(200, { 'Content-Length': 16 * 1024 * 1024 + 1 }).end();
    } else if (file === 'image.png') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': 3 }).end('png');
    } else if (file === svgPath) {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Content-Length': Buffer.byteLength(svg) }).end(svg);
    } else {
      res.writeHead(404).end();
    }
  }));
  let online = true;
  let additionalRoot = false;
  const requestedIds = [];
  const remoteRegistry = {
    mounts: () => [
      { id: 'one', name: 'Linux', online },
      ...(additionalRoot ? [{ id: 'extras', name: 'Linux · Extras', online }] : []),
    ],
    request: (id, endpoint, options) => new Promise((resolve, reject) => {
      requestedIds.push(id);
      request(new URL(endpoint, upstream), options, resolve).once('error', reject).end();
    }),
  };
  const origin = await listen(t, createDocumentServer({ roots: [directory], remoteRegistry, vendors: new Map() }));
  const get = (route, query = {}, options) =>
    fetch(new URL(route + '?' + new URLSearchParams(query), origin), options);
  const remote = { root: 'remote:one' };
  const { roots } = await (await get('/api/tree')).json();
  assert.deepEqual(roots[1], { id: remote.root, key: remote.root, name: 'Linux', remote: true, online: true });
  const tree = await (await get('/api/tree', remote)).json();
  assert.equal(tree.entries[0].remote, true);
  assert.equal(tree.entries[0].absolutePath, undefined);
  const search = await (await get('/api/search', { q: 'guide' })).json();
  assert.ok(search.entries.some((entry) => entry.root === '0'));
  assert.ok(search.entries.some((entry) => entry.root === remote.root));
  const note = { ...remote, path: 'nested/guide.md' };
  assert.equal((await get('/api/markdown', note, {
    method: 'POST', headers: { Origin: origin.origin },
  })).status, 405);
  const preview = await get('/view/markdown', note);
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get('content-security-policy'), /default-src 'none'/);
  const html = await preview.text();
  assert.match(html, /<h1[^>]*>Guide<\/h1>/);
  assert.match(html, /id="章节-a"/);
  assert.match(html, /data-document-path="manual\.pdf"/);
  assert.match(html, /\/api\/remote-image\?root=remote%3Aone&amp;path=image\.png/);
  const svgURL = '/api/remote-image?' + new URLSearchParams({ ...remote, path: svgPath });
  assert.ok(html.includes('src="' + svgURL.replace('&', '&amp;') + '"'), 'SVG should resolve relative to the Markdown file');
  assert.doesNotMatch(html, /<script>|src="https:\/\/example/);

  const image = await get('/api/remote-image', { ...remote, path: 'image.png' });
  assert.equal(image.headers.get('content-type'), 'image/png');
  assert.equal(await image.text(), 'png');
  const diagram = await fetch(new URL(svgURL, origin));
  assert.equal(diagram.status, 200);
  assert.equal(diagram.headers.get('content-type'), 'image/svg+xml');
  assert.equal(diagram.headers.get('x-content-type-options'), 'nosniff');
  assert.match(diagram.headers.get('content-security-policy'), /^sandbox;.*default-src 'none'/);
  assert.equal(await diagram.text(), svg);
  assert.equal((await get('/api/remote-image', { ...remote, path: 'site.html' })).status, 404);
  const pdf = await get('/view/pdf', { ...remote, path: 'manual.pdf' }, { headers: { Range: 'bytes=0-3' } });
  assert.equal(pdf.status, 206);
  assert.equal(pdf.headers.get('content-range'), 'bytes 0-3/8');
  assert.equal(await pdf.text(), '%PDF');
  assert.equal((await get('/api/format', { ...remote, path: 'big.json' })).status, 413);

  additionalRoot = true;
  const twoRoots = await (await get('/api/remote-status')).json();
  assert.deepEqual(twoRoots.roots.map(({ key }) => key), ['remote:one', 'remote:extras']);
  const extra = await (await get('/api/tree', { root: 'remote:extras' })).json();
  assert.equal(extra.entries[0].rootKey, 'remote:extras');
  assert.equal(requestedIds.at(-1), 'extras');
  const allMatches = await (await get('/api/search', { q: 'guide' })).json();
  assert.ok(allMatches.entries.some(({ rootKey }) => rootKey === 'remote:extras'));
  additionalRoot = false;
  assert.equal((await get('/api/tree', { root: 'remote:extras' })).status, 404);

  online = false;
  assert.equal((await (await get('/api/tree')).json()).roots[1].online, false);
  assert.equal((await get('/api/tree', remote)).status, 503);
  assert.deepEqual((await (await get('/api/search', { q: 'guide' })).json()).entries.map(({ root }) => root), ['0']);

  const remoteOnly = await listen(t, createDocumentServer({ roots: [], remoteRegistry, vendors: new Map() }));
  assert.equal((await fetch(new URL('/', remoteOnly))).status, 200);
  assert.equal((await (await fetch(new URL('/api/tree', remoteOnly))).json()).roots.length, 1);
});
