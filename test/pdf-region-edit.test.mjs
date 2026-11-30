import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { init } from '@embedpdf/pdfium';
import { listTextObjects, save, withPage } from '../public/pdf-body-engine.mjs';
import { replaceTextRegion } from '../public/pdf-region-engine.mjs';

const p = await init({ wasmBinary: await readFile(new URL(import.meta.resolve('@embedpdf/pdfium/pdfium.wasm'))) });
p.PDFiumExt_Init();
const bytes = await readFile(new URL('../scripts/fixtures/two-pages.pdf', import.meta.url));
const font = await readFile(new URL('../runtime/pdf-tool/fonts/CrossnoteSans.ttf', import.meta.url))
  .catch(() => readFile(new URL('../pdf-tool/fonts/CrossnoteSans.ttf', import.meta.url)));

function fixture(rotation) {
  return withPage(p, bytes, 1, (doc, page) => {
    for (const [x, y, w, h] of [[50, 80, 200, 70], [62, 100, 10, 12], [76, 100, 9, 12], [100, 100, 10, 12]]) {
      const shape = p.FPDFPageObj_CreateNewRect(x, y, w, h);
      p.FPDFPageObj_SetFillColor(shape, 35, 90, 70, 255);
      p.FPDFPath_SetDrawMode(shape, 1, false);
      p.FPDFPage_InsertObject(page, shape);
    }
    p.FPDFPage_SetRotation(page, rotation / 90);
    assert.ok(p.FPDFPage_GenerateContent(page));
    return save(p, doc);
  });
}

test('replaces fully enclosed outlines with extractable Chinese and retains neighboring artwork at every page rotation', () => {
  for (const rotation of [0, 90, 180, 270]) {
    const input = fixture(rotation);
    const bounds = [60, 98, 91, 115];
    const request = { pageNumber: 1, bounds, rotation, text: '修订' };
    const output = replaceTextRegion(p, input, request, font);
    const objects = listTextObjects(p, output, 1);
    const replacement = objects.find(object => object.text === request.text);
    assert.ok(replacement);
    assert.ok(replacement.bounds.every((v, i) => i < 2 ? v >= bounds[i] - .01 : v <= bounds[i] + .01));
    const pathCount = (data) => withPage(p, data, 1, (_, page) =>
      Array.from({ length: p.FPDFPage_CountObjects(page) }, (_, i) => p.FPDFPageObj_GetType(p.FPDFPage_GetObject(page, i))).filter(type => type === 2).length);
    assert.equal(pathCount(input), 4);
    assert.equal(pathCount(output), 2);
    assert.deepEqual(listTextObjects(p, input, 2), listTextObjects(p, output, 2));
    const deleted = replaceTextRegion(p, input, { ...request, text: '' });
    assert.equal(pathCount(deleted), 2);
    assert.deepEqual(listTextObjects(p, input, 1), listTextObjects(p, deleted, 1));
  }
});

test('reports an empty region without changing the PDF', () => {
  assert.throws(() => replaceTextRegion(p, bytes, { pageNumber: 1, bounds: [1, 1, 10, 10], rotation: 0, text: '' }), /没有完整/);
});
