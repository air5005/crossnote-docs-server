import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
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
