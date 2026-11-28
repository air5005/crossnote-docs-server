import assert from 'node:assert/strict';
import test from 'node:test';
import { readJsonlPage } from '../public/jsonl-reader.mjs';

function source(bytes) {
  const requests = [];
  return {
    requests,
    read: async (start, end) => {
      assert.ok(end >= start && end - start + 1 <= 64 * 1024);
      requests.push([start, end]);
      return { bytes: bytes.subarray(start, end + 1), total: bytes.length };
    },
  };
}

test('reads the first 100 records of a large file without fetching the rest and revisits a page', async () => {
  const line = JSON.stringify({ text: '远端', id: '0'.repeat(90) });
  const bytes = Buffer.from((line + '\r\n').repeat(180_000) + 'end');
  assert.ok(bytes.length > 16 * 1024 * 1024);
  const file = source(bytes);
  const first = await readJsonlPage(file.read);
  assert.deepEqual(first.lines, Array(100).fill(line));
  assert.equal(first.startLine, 1);
  assert.deepEqual(file.requests, [[0, 65535]]);
  assert.ok(first.next);
  const second = await readJsonlPage(file.read, first.next);
  assert.equal(second.startLine, 101);
  assert.equal(second.startsMidLine, false);
  assert.equal(second.endsMidLine, false);
  assert.deepEqual(await readJsonlPage(file.read, first.next), second);
});

test('keeps blank and unterminated records without inventing a trailing line', async () => {
  for (const [text, lines] of [
    ['', []], ['\ufeff', []], ['\n', ['']], ['\ufeff\n\r\n末', ['', '', '末']],
    ['1\n\n', ['1', '']], ['1\r\n', ['1']], ['\n'.repeat(100), Array(100).fill('')],
  ]) {
    const page = await readJsonlPage(source(Buffer.from(text)).read);
    assert.deepEqual(page.lines, lines);
    assert.equal(page.next, null);
  }
});

test('keeps UTF-8 and BOM-tagged UTF-16 intact across byte ranges and continued records', async () => {
  for (const encoding of ['utf8', 'utf16le', 'utf16be']) {
    const text = '汉🚀'.repeat(310_000);
    const content = '\ufeff' + text + '\r\n\ufeff尾\n';
    const bytes = encoding === 'utf8' ? Buffer.from(content) : Buffer.from(content, 'utf16le');
    if (encoding === 'utf16be') bytes.swap16();
    const file = source(bytes);
    let cursor;
    let record = '';
    let pages = 0;
    for (;;) {
      const page = await readJsonlPage(file.read, cursor);
      assert.equal(page.startLine, 1);
      assert.equal(page.startsMidLine, pages > 0);
      record += page.lines[0];
      pages++;
      if (!page.next) {
        assert.deepEqual(page.lines.slice(1), ['\ufeff尾']);
        assert.equal(page.endsMidLine, false);
        break;
      }
      assert.equal(page.endsMidLine, true);
      assert.equal(page.lines.length, 1);
      assert.ok(page.lines[0].length <= 1024 * 1024);
      assert.ok(pages < 8, 'each page advances');
      cursor = page.next;
    }
    assert.equal(record, text);
    assert.ok(pages > 1);
  }
});

test('rejects an incomplete byte range and invalid UTF-8 instead of repeating the cursor', async () => {
  await assert.rejects(readJsonlPage(async () => ({ bytes: new Uint8Array(), total: 8000 })), /分段/);
  const invalid = source(Buffer.alloc(2 * 1024 * 1024, 0x80));
  await assert.rejects(readJsonlPage(invalid.read));
});
