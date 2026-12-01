import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createDocumentServer } from '../src/server.mjs';

test('edits and reopens PDF copies without writing back to the library', async (t) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crossnote-test-pdf-')));
  const original = await readFile(new URL('../scripts/fixtures/two-pages.pdf', import.meta.url));
  const filename = path.join(directory, '原稿.pdf');
  await writeFile(filename, original);
  const remoteMethods = [];
  const remoteRegistry = {
    mounts: () => [{ id: 'fixture', name: '远端', host: '127.0.0.1', online: true }],
    async request(id, route, options) {
      assert.equal(id, 'fixture');
      assert.equal(new URL(route, 'http://localhost').pathname, '/v1/file');
      remoteMethods.push(options.method);
      return Object.assign(Readable.from([original]), { statusCode: 200, headers: { 'content-length': String(original.length) } });
    },
  };
  const server = createDocumentServer({ root: directory, vendors: new Map(), remoteRegistry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const source = await fetch(origin + '/view/pdf?' + new URLSearchParams({ root: '0', path: '原稿.pdf' }));
  assert.equal(source.status, 200);
  const opened = Buffer.from(await source.arrayBuffer());
  assert.deepEqual(opened, original);
  const remote = await fetch(origin + '/view/pdf?' + new URLSearchParams({ root: 'remote:fixture', path: '原稿.pdf' }));
  assert.equal(remote.status, 200);
  const remoteBytes = Buffer.from(await remote.arrayBuffer());
  const edit = (command, body, op, headers) => fetch(origin + '/api/pdf/edit?command=' + command, {
    method: 'POST', body, headers: {
      Origin: origin, 'Content-Type': 'application/pdf',
      ...(op && { 'X-Pdf-Operation': encodeURIComponent(JSON.stringify(op)) }), ...headers,
    },
  });
  assert.equal((await edit('inspect', original, null, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await edit('inspect', original, null, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await edit('apply', original, null, { 'X-Pdf-Operation': '%ZZ' })).status, 400);
  const result = await edit('inspect', opened);
  if (result.status === 503 && !process.env.CI) {
    const detail = await result.json();
    if (detail.error.includes('build:pdf-tool')) return t.skip('需要先运行 npm run build:pdf-tool');
  }
  assert.equal(result.status, 200);
  assert.deepEqual((await result.json()).watermarkPages, []);
  assert.equal((await edit('inspect', Buffer.from('not a pdf'))).status, 422);
  const tagged = await edit('apply', remoteBytes, {
    type: 'watermark', pages: '2', text: '内部资料', position: 'center', fontSize: 24, angle: 35, opacity: 0.35,
  });
  assert.equal(tagged.status, 200);
  assert.equal(tagged.headers.get('content-type'), 'application/pdf');
  const saved = Buffer.from(await tagged.arrayBuffer());
  assert.deepEqual(await (await edit('inspect', saved)).json(), { pageCount: 2, watermarkPages: [2] });
  const cleaned = await edit('apply', saved, { type: 'removeWatermark', pages: '2' });
  assert.equal(cleaned.status, 200);
  assert.deepEqual(await (await edit('inspect', await cleaned.arrayBuffer())).json(), { pageCount: 2, watermarkPages: [] });
  assert.deepEqual(await readFile(filename), original);
  assert.deepEqual(remoteMethods, ['GET']);
});
