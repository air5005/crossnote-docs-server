import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import puppeteer from 'puppeteer-core';

test('maps a scrolled and soft-wrapped source paragraph in both directions', async (t) => {
  let executablePath;
  try {
    executablePath = puppeteer.executablePath('chrome');
  } catch {
    return t.skip('Chrome is unavailable for textarea layout tests');
  }
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const module = await readFile(new URL('../public/markdown-position.mjs', import.meta.url), 'utf8');
  const result = await page.evaluate(async (code) => {
    const { captureSourcePosition, restoreSourcePosition } = await import('data:text/javascript,' + encodeURIComponent(code));
    const source = document.createElement('textarea');
    source.style.cssText = 'width:320px;height:220px;font:16px/24px monospace;padding:15px 20px;box-sizing:border-box;';
    document.body.append(source);
    const lines = Array.from({ length: 150 }, (_, i) => '短行 ' + i);
    lines[63] = '这一段很长，包含软换行和空格。 '.repeat(90);
    source.value = lines.join('\n');
    const start = source.value.indexOf(lines[63]);
    source.focus();
    source.setSelectionRange(0, 0);
    // The visible text advances into line 63, while the caret stays on the first line.
    source.scrollTop = (63 + 12) * 24;
    const before = source.scrollTop;
    const position = captureSourcePosition(source);
    source.scrollTop = 0;
    restoreSourcePosition(source, position);
    const scrollError = Math.abs(source.scrollTop - before);
    const inParagraph = source.selectionStart > start && source.selectionStart < start + lines[63].length;

    // A backwards selection uses its active end, even if its far end is off screen.
    source.setSelectionRange(start, source.value.length, 'backward');
    source.scrollTop = 62 * 24;
    const activeEnd = captureSourcePosition(source);
    restoreSourcePosition(source, { line: 119, viewportFraction: 0.45 });
    const belowWrap = source.value.slice(source.selectionStart, source.selectionStart + 6);
    const box = source.getBoundingClientRect();
    const visibleOffset = document.caretPositionFromPoint(box.left + 21, box.top + 0.45 * source.clientHeight).offset;
    const textAtAnchor = source.value.slice(visibleOffset, visibleOffset + 6);
    source.value = '正文\n'.repeat(250);
    restoreSourcePosition(source, { line: 250.8, viewportFraction: 0.4 });
    const last = captureSourcePosition(source);
    return { position, scrollError, inParagraph, activeEnd, belowWrap, textAtAnchor, last, atEnd: source.selectionEnd === source.value.length };
  }, module);
  assert.ok(result.position.line > 63 && result.position.line < 64);
  assert.ok(result.scrollError <= 24, 'round trip stays within a single visual row');
  assert.ok(result.inParagraph);
  assert.equal(result.activeEnd.line, 63);
  assert.equal(result.belowWrap, '短行 119');
  assert.equal(result.textAtAnchor, '短行 119');
  assert.equal(result.last.line, 250);
  assert.ok(result.atEnd);
});
