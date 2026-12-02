import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createDocumentServer } from '../src/server.mjs';

const require = createRequire(import.meta.url);

test('edits PDF body text, exports it, and writes back remote revisions without losing conflicts', async (t) => {
  let executablePath;
  try {
    executablePath = puppeteer.executablePath('chrome');
    await access(executablePath);
  } catch { return t.skip('Chrome is unavailable for the PDF editor test'); }

  const fixture = new URL('../scripts/fixtures/two-pages.pdf', import.meta.url);
  const original = await readFile(fixture);
  const vendors = new Map([
    ['/vendor/pdf.mjs', require.resolve('pdfjs-dist/build/pdf.min.mjs')],
    ['/vendor/pdf.worker.mjs', require.resolve('pdfjs-dist/build/pdf.worker.min.mjs')],
    ['/vendor/pdfium.mjs', path.join(path.dirname(require.resolve('@embedpdf/pdfium')), 'index.browser.js')],
    ['/vendor/pdfium.wasm', [require.resolve('@embedpdf/pdfium/pdfium.wasm'), 'application/wasm']],
    ['/vendor/pdf-body-font.ttf', [fileURLToPath(new URL('../runtime/pdf-tool/fonts/CrossnoteSans.ttf', import.meta.url)), 'font/ttf']],
  ]);
  const remoteRegistry = {
    mounts: () => [{ id: 'docs', name: '远端文档', online: true }],
    async request(id, endpoint) {
      assert.equal(id, 'docs');
      assert.equal(endpoint, '/v1/file?path=two-pages.pdf');
      return Object.assign(Readable.from([original]), {
        statusCode: 200, headers: { 'content-length': String(original.length) },
      });
    },
  };
  const server = createDocumentServer({ root: path.dirname(fileURLToPath(fixture)), vendors, remoteRegistry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const check = await fetch(origin + '/api/pdf/edit?command=inspect', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/pdf' }, body: original,
  });
  if (check.status === 503 && !process.env.CI && (await check.json()).error.includes('build:pdf-tool')) {
    return t.skip('Build the local PDF helper with npm run build:pdf-tool');
  }
  assert.equal(check.status, 200);
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crossnote-browser-pdf-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const session = await page.createCDPSession();
  await session.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: directory });

  await page.goto(origin + '/pdf-editor.html?path=two-pages.pdf');
  assert.equal(await page.$eval('#tool', el => el.value), 'body');
  assert.equal(await page.$eval('#save-back', el => el.hidden), true);
  await page.waitForSelector('.body-hit', { visible: true });
  await page.click('.body-hit');
  const initial = await page.$eval('#body-text', el => el.value);
  assert.equal(initial, 'Crossnote PDF fixture');
  const replacement = 'Edited fixture';
  await page.keyboard.type(replacement); // Clicking the page selects the original text for replacement.
  await page.click('#apply');
  await page.waitForFunction(text => document.querySelector('.body-hit')?.ariaLabel.endsWith(text), {}, replacement);
  await page.click('#save');
  await page.$eval('#filename', el => { el.value = 'edited.pdf'; });
  await page.click('#download');
  const saved = path.join(directory, 'edited.pdf');
  await t.waitFor(async () => (await stat(saved)).size > 0, { timeout: 15_000 });
  const textByPage = await page.evaluate(async (base64) => {
    const pdfjs = await import('/vendor/pdf.mjs');
    const pdf = await pdfjs.getDocument({ data: Uint8Array.from(atob(base64), c => c.charCodeAt(0)) }).promise;
    try {
      const texts = [];
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        texts.push((await page.getTextContent()).items.map(item => item.str).join(''));
      }
      return texts;
    } finally { await pdf.destroy(); }
  }, (await readFile(saved)).toString('base64'));
  assert.deepEqual(textByPage, [replacement, initial]);
  await page.click('#revert');
  await page.waitForFunction(text => document.querySelector('.body-hit')?.ariaLabel.endsWith(text), {}, initial);
  assert.equal(await page.$eval('#save', el => el.disabled), true);
  assert.deepEqual(await readFile(fixture), original);

  const remote = await browser.newPage();
  remote.setDefaultTimeout(15_000);
  const firstRevision = createHash('sha256').update(original).digest('hex');
  const nextRevision = 'b'.repeat(64);
  await remote.evaluateOnNewDocument((revision) => {
    const fetchFromGateway = window.fetch.bind(window);
    window.writes = [];
    window.fetch = async (url, options) => {
      const endpoint = new URL(url, location.origin);
      if (endpoint.pathname !== '/api/remote-file') return fetchFromGateway(url, options);
      const { body, method, headers } = options;
      window.writes.push({
        method, headers, size: body.size, signature: await body.slice(0, 5).text(),
        root: endpoint.searchParams.get('root'), path: endpoint.searchParams.get('path'),
        revision: endpoint.searchParams.get('revision'),
      });
      const conflict = window.writes.length > 1;
      return Response.json(conflict ? { error: '远端文件已被修改。' } : { revision, size: body.size },
        { status: conflict ? 409 : 200 });
    };
  }, nextRevision);
  const remoteEditor = new URL('/pdf-editor.html', origin);
  remoteEditor.search = new URLSearchParams({ root: 'remote:docs', path: 'two-pages.pdf', writeback: 1 });
  await remote.goto(remoteEditor.href);
  await remote.waitForSelector('#save-back', { visible: true });
  assert.equal(await remote.$eval('#save-back', el => el.disabled), true);
  const applyRemote = async (replacementText) => {
    await remote.waitForSelector('.body-hit', { visible: true });
    await remote.click('.body-hit');
    await remote.keyboard.type(replacementText);
    await remote.click('#apply');
    await remote.waitForFunction(text => document.querySelector('.body-hit')?.ariaLabel.endsWith(text), {}, replacementText);
    await remote.waitForFunction(() => !document.querySelector('#save-back').disabled);
  };
  await applyRemote('Remote replacement');
  await remote.keyboard.down('Control');
  await remote.keyboard.press('s');
  await remote.keyboard.up('Control');
  await remote.waitForFunction(() => document.querySelector('#status')?.textContent.includes('已保存到远端'));
  assert.equal(await remote.$eval('#save-back', el => el.disabled), true);
  assert.equal(await remote.$eval('#save', el => el.disabled), false);
  const [{ size, ...firstWrite }] = await remote.evaluate(() => window.writes);
  assert.ok(size > 0);
  assert.deepEqual(firstWrite, {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
    signature: '%PDF-', root: 'remote:docs', path: 'two-pages.pdf', revision: firstRevision,
  });

  await applyRemote('Keep this edit');
  await remote.click('#save-back');
  await remote.waitForFunction(() => document.querySelector('#status')?.dataset.error === 'true');
  assert.equal(await remote.evaluate(() => window.writes[1].revision), nextRevision);
  assert.equal(await remote.$eval('html', el => el.dataset.pdfDirty), 'true');
  assert.match(await remote.$eval('.body-hit', el => el.ariaLabel), /Keep this edit$/);
  assert.equal(await remote.$eval('#save', el => el.disabled), false);
});
