import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { init } from '@embedpdf/pdfium';
import { listTextObjects, replaceTextObject, withMemory, withPage, save, setText } from '../public/pdf-body-engine.mjs';

const pdfium = await init({ wasmBinary: await readFile(new URL(import.meta.resolve('@embedpdf/pdfium/pdfium.wasm'))) });
pdfium.PDFiumExt_Init();
const original = await readFile(new URL('../scripts/fixtures/two-pages.pdf', import.meta.url));
const [entry] = listTextObjects(pdfium, original, 1);

test('replaces actual page text and preserves other pages sharing the original stream', () => {
  assert.equal(entry.text, 'Crossnote PDF fixture');
  assert.equal(entry.id, 0);
  const options = { pageNumber: 1, id: entry.id, expected: entry.text, text: 'Updated paragraph' };
  const result = replaceTextObject(pdfium, original, options);
  const [edited] = listTextObjects(pdfium, result, 1);
  assert.equal(edited.text, options.text);
  assert.ok(Math.abs(edited.bounds[0] - entry.bounds[0]) < 1);
  assert.deepEqual(listTextObjects(pdfium, result, 2), [entry]);
  assert.deepEqual(listTextObjects(pdfium, original, 1), [entry]);
  assert.throws(() => replaceTextObject(pdfium, result, options), /重新选择/);
});

test('embeds a replacement font for Chinese and can remove the edited object', async () => {
  const font = await readFile(new URL('../runtime/pdf-tool/fonts/CrossnoteSans.ttf', import.meta.url)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return readFile(new URL('../pdf-tool/fonts/CrossnoteSans.ttf', import.meta.url));
  });
  const options = { pageNumber: 1, id: 0, expected: entry.text, text: '中文修订 A1' };
  const p = pdfium;
  const colored = withPage(p, original, 1, (doc, page) => {
    const target = p.FPDFPage_GetObject(page, 0);
    assert.ok(p.FPDFPageObj_SetFillColor(target, 16, 48, 128, 255));
    const adjacent = p.FPDFPageObj_NewTextObj(doc, 'Helvetica', 18);
    assert.ok(setText(p, adjacent, 'Adjacent line'));
    p.FPDFPageObj_Transform(adjacent, 1, 0, 0, 1, 45, 480);
    p.FPDFPage_InsertObject(page, adjacent);
    assert.ok(p.FPDFPage_GenerateContent(page));
    return save(p, doc);
  });
  const [, priorAdjacent] = listTextObjects(p, colored, 1);
  assert.throws(() => replaceTextObject(p, colored, options), { code: 'PDF_FONT_REQUIRED' });
  const result = replaceTextObject(p, colored, options, font);
  const [changed, adjacent] = listTextObjects(p, result, 1);
  assert.equal(changed.text, options.text);
  assert.deepEqual(adjacent, priorAdjacent);
  withPage(p, result, 1, (doc, page) => withMemory(p, 16, ptr => {
    assert.ok(p.FPDFPageObj_GetFillColor(p.FPDFPage_GetObject(page, 0), ptr, ptr + 4, ptr + 8, ptr + 12));
    assert.deepEqual(Array.from(p.pdfium.HEAPU32.slice(ptr / 4, ptr / 4 + 4)), [16, 48, 128, 255]);
  }));
  assert.ok(Math.abs(changed.bounds[0] - entry.bounds[0]) < 3);
  assert.ok(Math.abs(changed.bounds[1] - entry.bounds[1]) < 6);
  assert.deepEqual(listTextObjects(pdfium, result, 2), [entry]);
  const nextPage = replaceTextObject(p, result, { ...options, pageNumber: 2, text: '另页复用' }, font);
  assert.equal(listTextObjects(p, nextPage, 2)[0].text, '另页复用');
  assert.ok(nextPage.byteLength < result.byteLength + 4096, 'reuse the embedded font across independently edited pages');
  const removed = replaceTextObject(pdfium, result, { ...options, expected: changed.text, text: '' });
  assert.deepEqual(listTextObjects(pdfium, removed, 1), [{ ...priorAdjacent, id: 0 }]);
  assert.deepEqual(listTextObjects(pdfium, removed, 2), [entry]);
});
