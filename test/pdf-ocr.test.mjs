import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { pdfOcrAssets } from '../src/pdf-ocr-assets.mjs';
import { createDocumentServer } from '../src/server.mjs';

test('OCR reads a cropped PDF region offline and releases canceled recognition', async (t) => {
  let executablePath;
  try {
    executablePath = puppeteer.executablePath('chrome');
    await access(executablePath);
  } catch {
    return t.skip('Chrome is unavailable for OCR verification');
  }
  const require = createRequire(import.meta.url);
  const vendors = pdfOcrAssets();
  vendors.set('/vendor/pdf.mjs', require.resolve('pdfjs-dist/build/pdf.min.mjs'));
  vendors.set('/vendor/pdf.worker.mjs', require.resolve('pdfjs-dist/build/pdf.worker.min.mjs'));
  vendors.set('/fixture.pdf', [fileURLToPath(new URL('../scripts/fixtures/two-pages.pdf', import.meta.url)), 'application/pdf']);
  const server = createDocumentServer({ roots: [], allowEmpty: true, vendors });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const tab = await browser.newPage();
  const origin = 'http://127.0.0.1:' + server.address().port;
  await tab.goto(origin + '/pdf-body-ocr.mjs');
  const report = await tab.evaluate(async () => {
    const pdfjs = await import('/vendor/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';
    const pdf = await pdfjs.getDocument('/fixture.pdf').promise;
    try {
      const page = await pdf.getPage(1);
      const { recognizeTextRegion } = await import('/pdf-body-ocr.mjs');
      const bounds = [40, 515, 245, 540];
      const text = await recognizeTextRegion(page, bounds);
      const controller = new AbortController();
      const pending = recognizeTextRegion(page, bounds, { signal: controller.signal });
      controller.abort();
      const canceled = await pending.then(() => false, (error) => error.name === 'AbortError');
      return { text, canceled };
    } finally {
      await pdf.destroy();
    }
  });
  assert.deepEqual(report, { text: 'Crossnote PDF fixture', canceled: true });
});
