import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { createDocumentServer } from '../src/server.mjs';

const require = createRequire(import.meta.url);

test('selects PDF body text, downloads its replacement and undoes the edit', async (t) => {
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
  const server = createDocumentServer({ root: path.dirname(fileURLToPath(fixture)), vendors });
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
});
