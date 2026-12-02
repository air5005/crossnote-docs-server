import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { createDocumentServer } from '../src/server.mjs';

test('downloads from the remote tree, uploads files to the selected folder and cancels a batch', { timeout: 30_000 }, async (t) => {
  const executablePath = puppeteer.executablePath('chrome');
  try { await access(executablePath); } catch { return t.skip('Chrome is unavailable'); }
  const local = await mkdtemp(path.join(os.tmpdir(), 'crossnote-transfer-browser-'));
  t.after(() => rm(local, { recursive: true, force: true }));
  const fixtures = { 'new file.txt': 'new content', 'existing.txt': 'must not replace', 'slow.bin': 'in progress' };
  for (const [name, bytes] of Object.entries(fixtures)) await writeFile(path.join(local, name), bytes);

  const root = 'remote:transfer';
  let writable = false;
  const files = new Map([['folder/existing.txt', 'original']]);
  const uploadAttempts = [];
  const server = createDocumentServer({ roots: [], allowEmpty: true, vendors: new Map() });
  const [application] = server.listeners('request');
  server.removeListener('request', application);
  let notifySlowRequest;
  let notifyCanceled;
  const slowRequest = new Promise(resolve => { notifySlowRequest = resolve; });
  const canceled = new Promise(resolve => { notifyCanceled = resolve; });
  server.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const rootInfo = { id: root, key: root, name: '远程挂载', remote: true, online: true, fileWrite: true, fileUpload: true, writable };
    const file = url.searchParams.get('path');
    const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/api/remote-status') return json({ roots: [rootInfo] });
    if (url.pathname === '/api/tree') {
      if (!url.searchParams.has('root')) return json({ entries: [], roots: [rootInfo] });
      const entries = file ? [...files.keys()].map(path => ({ path, name: path.split('/').at(-1), type: 'file' })) :
        [{ path: 'folder', name: 'folder', type: 'directory' }];
      return json({ entries: entries.map(entry => ({ ...entry, root, rootKey: root, remote: true })) });
    }
    if (url.pathname !== '/api/remote-file') return application(req, res);
    if (url.searchParams.get('action') === 'download') return res.end(files.get(file));
    if (!writable || req.method !== 'POST' || url.searchParams.get('action') !== 'upload' ||
        req.headers['content-type'] !== 'application/octet-stream') return json({ error: 'unexpected upload' }, 400);
    assert.equal(url.searchParams.get('root'), root);
    uploadAttempts.push(file);
    if (file === 'folder/slow.bin') {
      res.once('close', notifyCanceled);
      req.resume();
      notifySlowRequest();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (files.has(file)) return json({ error: '文件已经存在。' }, 409);
    const buffer = Buffer.concat(chunks);
    files.set(file, buffer.toString());
    return json({ size: buffer.length });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  await (await page.waitForSelector('.tree-root', { visible: true })).click();
  await page.waitForSelector('.tree-row[title="folder"]');
  assert.equal(await page.$('.tree-upload'), null);
  await page.click('.tree-row[title="folder"]');
  const link = await page.waitForSelector('a.tree-download[download]');
  const href = await link.evaluate(el => el.getAttribute('href'));
  const download = new URL(href, 'http://localhost');
  assert.equal(download.pathname, '/api/remote-file');
  assert.equal(download.searchParams.get('action'), 'download');
  assert.equal(download.searchParams.get('path'), 'folder/existing.txt');
  assert.equal(download.searchParams.get('root'), root);

  writable = true;
  await page.click('#refresh-folders');
  await page.waitForSelector('.tree-upload[aria-label="上传到 folder"]');
  assert.ok(await page.$('.tree-upload[aria-label="上传到 远程挂载"]'));
  await page.click('.tree-upload[aria-label="上传到 folder"]');
  const input = await page.waitForSelector('#upload-input[multiple]');
  await input.uploadFile(path.join(local, 'existing.txt'), path.join(local, 'new file.txt'));
  await page.click('#upload-submit');
  await page.waitForFunction(() => document.getElementById('upload-status').textContent.includes('已上传 1 个文件'));
  assert.ok((await page.$eval('#upload-errors', el => el.textContent)).includes('existing.txt'));
  assert.equal(files.get('folder/existing.txt'), 'original');
  assert.equal(files.get('folder/new file.txt'), 'new content');
  await page.click('#upload-cancel');
  await page.waitForSelector('.tree-row[title="new file.txt"]');

  await page.click('.tree-upload[aria-label="上传到 folder"]');
  await (await page.waitForSelector('#upload-input')).uploadFile(path.join(local, 'slow.bin'), path.join(local, 'new file.txt'));
  await page.click('#upload-submit');
  await slowRequest;
  assert.equal(await page.$eval('#upload-progress', el => el.hidden), false);
  await page.click('#upload-cancel');
  await canceled;
  await page.waitForFunction(() => document.getElementById('upload-status').textContent.includes('已停止上传'));
  assert.deepEqual(uploadAttempts, ['folder/existing.txt', 'folder/new file.txt', 'folder/slow.bin']);
});
