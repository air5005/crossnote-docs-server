import assert from 'node:assert/strict';
import { once } from 'node:events';
import { link, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { launchCrossnote } from '../src/crossnote.mjs';
import { createDocumentServer } from '../src/server.mjs';

test('edits local Markdown source, protects revisions, and renders drafts privately with Crossnote', async (t) => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'crossnote-source-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = '草稿 #.md';
  const file = path.join(root, name);
  const initial = '\ufeff# 磁盘内容\r\n第二行\r\n';
  await writeFile(file, initial);
  const alias = path.join(root, '同一文档.md');
  const hardlinked = await link(file, alias).then(() => true, (error) => {
    if (!['EACCES', 'EPERM', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error;
    return false;
  });
  const renderer = launchCrossnote([root]);
  t.after(async () => {
    if (renderer.child.exitCode !== null || renderer.child.signalCode !== null) return;
    const exit = once(renderer.child, 'exit');
    renderer.child.kill();
    await exit;
  });
  const server = createDocumentServer({ root, upstream: await renderer.ready, vendors: new Map() });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/api/markdown?' + new URLSearchParams({ path: name, root: '0' });
  const post = (input) => fetch(url, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  const source = await fetch(url);
  assert.equal(source.status, 200);
  const { text, revision } = await source.json();
  assert.equal(text, '# 磁盘内容\n第二行\n');
  assert.match(revision, /^[\da-f]{64}$/);
  for (const draft of ['# 未保存的标题\n\n**正文**\n', '']) {
    const preview = await post({ command: 'previewDraft', text: draft });
    assert.equal(preview.status, 200);
    const payload = await preview.json();
    assert.equal(payload.command, 'updateHtml');
    assert.equal(payload.markdown, draft);
    assert.equal(payload.sourceUri, file);
    assert.doesNotMatch(payload.html, /磁盘内容/);
    if (draft) assert.match(payload.html, /<strong>正文<\/strong>/);
    assert.equal(await readFile(file, 'utf8'), initial);
  }
  const edits = ['第一稿\n', '第二稿\n'];
  const save = (text, revision) => post({ command: 'saveSource', text, revision });
  const results = await Promise.all(edits.map((edit) => save(edit, revision)));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  const winner = results.findIndex((r) => r.status === 200);
  const committed = await results[winner].json();
  assert.ok(committed.revision && committed.revision !== revision);
  assert.equal((await (await fetch(url)).json()).revision, committed.revision);
  assert.equal(await readFile(file, 'utf8'), '\ufeff' + edits[winner].replace('\n', '\r\n'));
  if (hardlinked) assert.deepEqual(await readFile(alias), await readFile(file));
  await writeFile(file, '# 外部修改');
  assert.equal((await save('不覆盖', committed.revision)).status, 409);
  assert.equal(await readFile(file, 'utf8'), '# 外部修改');
});
