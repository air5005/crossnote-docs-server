import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { Readable } from 'node:stream';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { createDocumentServer } from '../src/server.mjs';

test('edits opted-in remote Markdown, previews the draft and keeps it on a save conflict', async (t) => {
  let executablePath;
  try {
    executablePath = puppeteer.executablePath('chrome');
    await access(executablePath);
  } catch { return t.skip('Chrome is unavailable'); }

  const sections = Array.from({ length: 20 }, (_, index) =>
    `\n\n## Section ${index + 1}\n\nA paragraph to verify the reading position.`).join('');
  let file = '# Original' + sections;
  let revision = 'a'.repeat(64);
  let writable = false;
  let sourceReads = 0;
  let saves = 0;
  const entry = { name: 'note.md', path: 'note.md', type: 'markdown' };
  const response = (body, statusCode = 200) => {
    const bytes = Buffer.from(body);
    return Object.assign(Readable.from([bytes]), { statusCode, headers: { 'content-length': String(bytes.length) } });
  };
  const remoteRegistry = {
    mounts: () => [{ id: 'sample', name: '文档', online: true, writable }],
    async request(id, route, { method, body }) {
      assert.equal(id, 'sample');
      const url = new URL(route, 'http://localhost');
      if (url.pathname === '/v1/tree') return response(JSON.stringify({ entries: [entry] }));
      assert.equal(url.searchParams.get('path'), entry.path);
      if (url.pathname === '/v1/file') return response(file);
      assert.equal(url.pathname, '/v1/markdown');
      assert.ok(writable);
      if (method === 'POST') {
        const input = JSON.parse(body);
        if (input.revision !== revision) return response('', 409);
        file = input.text;
        revision = 'b'.repeat(64);
        saves++;
      } else sourceReads++;
      return response(JSON.stringify({ text: file, revision }));
    },
  };
  const server = createDocumentServer({ roots: [], vendors: new Map(), remoteRegistry });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });

  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.tree-root');
  await page.click('.tree-root');
  await page.waitForSelector('button[title="note.md"]');
  await page.click('button[title="note.md"]');
  await page.waitForFunction(() => document.querySelector('#document-format').textContent.includes('只读'));
  await page.keyboard.press('F2');
  assert.equal(sourceReads, 0);

  writable = true;
  await page.click('#refresh-folders');
  await page.waitForSelector('#markdown-edit', { visible: true });
  const source = '.markdown-source';
  await page.waitForFunction(() => document.querySelector('.document-frame')?.contentDocument?.querySelector('h1'));
  const frame = await (await page.$('.document-frame')).contentFrame();
  await frame.click('#section-15');
  await page.keyboard.press('F2');
  await page.waitForSelector(source, { visible: true });
  assert.equal(await page.$eval(source, el => el.value), '# Original' + sections);
  assert.ok(await page.$eval(source, el => el.scrollTop > 0));
  await page.$eval(source, el => { el.setRangeText('Draft', 2, 10); el.dispatchEvent(new Event('input')); });
  await page.keyboard.press('F2');
  await frame.waitForFunction(() => document.querySelector('h1')?.textContent === 'Draft');
  assert.equal(file, '# Original' + sections);
  await page.keyboard.press('F2');
  await page.waitForSelector(source, { visible: true });
  const reloaded = frame.waitForNavigation({ waitUntil: 'load' });
  await page.keyboard.down('Control');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Control');
  await reloaded;
  await page.waitForFunction(() => document.querySelector('.markdown-source')?.hidden &&
    document.querySelector('.document-frame').contentDocument?.querySelector('h1')?.textContent === 'Draft');
  assert.equal(saves, 1);
  await frame.waitForFunction(() => document.scrollingElement.scrollTop > 0);

  await page.keyboard.press('F2');
  await page.waitForSelector(source, { visible: true });
  await page.$eval(source, el => { el.value = '# Keep this draft'; el.dispatchEvent(new Event('input')); });
  file = '# Other writer';
  revision = 'c'.repeat(64);
  await page.keyboard.down('Control');
  await page.keyboard.press('s');
  await page.keyboard.up('Control');
  await page.waitForFunction(() => document.body.textContent.includes('原文件已被修改'));
  assert.equal(await page.$eval(source, el => el.value), '# Keep this draft');
  assert.equal(file, '# Other writer');

  writable = false;
  await page.click('#refresh-folders');
  await page.waitForFunction(() => document.querySelector('#markdown-save').disabled);
  assert.equal(await page.$eval(source, el => el.value), '# Keep this draft');
});
