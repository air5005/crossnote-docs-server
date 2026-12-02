import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { createDocumentServer } from '../src/server.mjs';

test('manages remote files and folders with drag and drop and row actions', { timeout: 35_000 }, async (t) => {
  const executablePath = puppeteer.executablePath('chrome');
  try { await access(executablePath); } catch { return t.skip('Chrome is unavailable'); }
  const root = 'remote:manager';
  const rootInfo = {
    id: root, key: root, name: '远程挂载', remote: true, online: true, fileWrite: true, fileUpload: true, writable: true, fileManage: true,
  };
  const entries = new Map([
    ['work', 'directory'], ['work/readme.txt', 'file'], ['work/existing.txt', 'file'],
  ]);
  const mutations = [];
  let archiveRequested;
  const archiveRequest = new Promise(resolve => { archiveRequested = resolve; });
  const server = createDocumentServer({ roots: [], allowEmpty: true, vendors: new Map() });
  const [application] = server.listeners('request');
  server.removeListener('request', application);
  server.on('request', async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const location = searchParams.get('path');
    const json = (value, code = 200) => res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (pathname === '/api/remote-status') return json({ roots: [rootInfo] });
    if (pathname === '/api/tree') {
      const prefix = location ? location + '/' : '';
      return json({
        roots: [rootInfo],
        entries: [...entries].flatMap(([path, type]) => {
          const name = path.slice(prefix.length);
          return path.startsWith(prefix) && name && !name.includes('/') ? [{ path, name, type, root, rootKey: root, remote: true }] : [];
        }),
      });
    }
    if (pathname === '/view/remote-file') return res.end('<p>预览</p>');
    if (pathname === '/api/remote-text') return json({ text: 'original text', revision: 'r1' });
    if (pathname !== '/api/remote-file') return application(req, res);
    const action = searchParams.get('action');
    assert.equal(searchParams.get('root'), root);
    if (action === 'archive') {
      assert.equal(req.method, 'GET');
      archiveRequested(location);
      return res.writeHead(204).end();
    }
    assert.equal(req.method, 'POST');
    mutations.push([action, location, searchParams.get('name')]);
    if (action === 'rename') {
      const segments = location.split('/');
      segments[segments.length - 1] = searchParams.get('name');
      const target = segments.join('/');
      if (entries.has(target)) return json({ error: '同名文件已存在。' }, 409);
      for (const [oldPath, type] of [...entries]) {
        if (oldPath !== location && !oldPath.startsWith(location + '/')) continue;
        entries.delete(oldPath);
        entries.set(target + oldPath.slice(location.length), type);
      }
      return res.writeHead(204).end();
    }
    if (action === 'mkdir') {
      entries.set(location, 'directory');
      return res.writeHead(204).end();
    }
    if (action !== 'upload') return json({ error: 'unexpected action' }, 400);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    entries.set(location, 'file');
    return json({ size: Buffer.concat(chunks).length });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  await page.goto(origin);
  await (await page.waitForSelector('.tree-root')).click();
  await (await page.waitForSelector('.tree-row[title="work"]')).click();
  await page.waitForSelector('.tree-row[title="readme.txt"]');

  await page.focus('.tree-row[title="work"]');
  await page.keyboard.down('Shift');
  await page.keyboard.press('F10');
  await page.keyboard.up('Shift');
  const archiveLink = await page.waitForSelector('#tree-menu a[download="work.zip"]', { visible: true });
  const archiveUrl = new URL(await archiveLink.evaluate(link => link.href));
  assert.equal(archiveUrl.pathname, '/api/remote-file');
  assert.equal(archiveUrl.searchParams.get('action'), 'archive');
  assert.equal(archiveUrl.searchParams.get('path'), 'work');
  await archiveLink.click();
  assert.equal(await archiveRequest, 'work');
  await page.waitForSelector('#tree-menu', { hidden: true });
  for (const [title, type, filename, action, path] of [
    ['work', 'application/zip', 'work.zip', 'archive', 'work'],
    ['readme.txt', 'application/octet-stream', 'readme.txt', 'download', 'work/readme.txt'],
  ]) {
    const outgoing = await page.$eval(`.tree-row[title="${title}"]`, row => {
      const transfer = new DataTransfer();
      row.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: transfer }));
      return { draggable: row.draggable, download: transfer.getData('DownloadURL') };
    });
    assert.equal(outgoing.draggable, true);
    const destination = new URL('/api/remote-file', origin);
    destination.search = new URLSearchParams({ path, action, root });
    assert.equal(outgoing.download, `${type}:${filename}:${destination}`);
  }

  const fileRow = await page.$('.tree-row[title="readme.txt"]');
  const bounds = await fileRow.boundingBox();
  const from = { x: bounds.x + 20, y: bounds.y + bounds.height / 2 };
  const toward = { x: bounds.x + 65, y: from.y + 12 };
  const mouseSession = await page.createCDPSession();
  await page.setDragInterception(true);
  const dragData = await page.mouse.drag(from, toward);
  assert.equal(dragData.dragOperationsMask, 1);
  assert.ok(dragData.items.some(item => item.mimeType === 'text/uri-list' &&
    new URL(item.data).searchParams.get('path') === 'work/readme.txt'));
  await mouseSession.send('Input.dispatchDragEvent', { type: 'dragCancel', ...toward, data: dragData });
  await page.mouse.up();
  await page.setDragInterception(false);
  await mouseSession.detach();

  const drop = await page.$eval('.tree-row[title="work"]', row => {
    const transfer = new DataTransfer();
    const standalone = new File(['standalone'], '单独.txt');
    const nested = new File(['nested'], 'nested.txt');
    const makeFile = file => ({ name: file.name, isFile: true, file: succeed => succeed(file) });
    const makeDirectory = (name, ...pages) => ({
      name, isDirectory: true, createReader() {
        let pageIndex = 0;
        return { readEntries: succeed => succeed(pages[pageIndex++] ?? []) };
      },
    });
    const source = makeDirectory('本地目录', [makeFile(nested)], [makeDirectory('空目录')]);
    transfer.items.add(standalone);
    Object.defineProperty(transfer, 'items', {
      value: [standalone, source].map(file => ({
        kind: 'file', webkitGetAsEntry: () => file instanceof File ? makeFile(file) : file,
      })),
    });
    row.dispatchEvent(new DragEvent('dragover', { cancelable: true, bubbles: true, dataTransfer: transfer }));
    const highlighted = row.parentElement.classList.contains('is-drop-target');
    const accepted = !row.dispatchEvent(new DragEvent('drop', { cancelable: true, bubbles: true, dataTransfer: transfer }));
    return { highlighted, accepted };
  });
  assert.deepEqual(drop, { highlighted: true, accepted: true });
  await page.waitForFunction(() => document.querySelector('#upload-status').textContent.includes('已上传 2 个文件'));
  assert.deepEqual(mutations, [
    ['upload', 'work/单独.txt', null],
    ['mkdir', 'work/本地目录', null],
    ['upload', 'work/本地目录/nested.txt', null],
    ['mkdir', 'work/本地目录/空目录', null],
  ]);
  await page.click('#upload-cancel');
  await page.waitForSelector('.tree-row[title="本地目录"]');

  await page.click('.tree-row[title="readme.txt"]');
  await page.waitForSelector('#document-name', { visible: true });
  await page.click('.tree-row[title="readme.txt"] + .tree-more');
  await (await page.waitForSelector('#tree-menu .tree-rename', { visible: true })).click();
  await page.waitForSelector('#rename-input', { visible: true });
  assert.equal(await page.$eval('#rename-input', input => input.value), 'readme.txt');
  await page.$eval('#rename-input', input => { input.value = 'existing.txt'; input.dispatchEvent(new Event('input')); });
  await page.click('#rename-submit');
  await page.waitForFunction(() => document.querySelector('#rename-status').textContent.includes('同名文件'));
  await page.$eval('#rename-input', input => { input.value = '改名.txt'; input.dispatchEvent(new Event('input')); });
  await page.click('#rename-submit');
  await page.waitForFunction(() => document.querySelector('#document-name').textContent === '改名.txt');
  assert.deepEqual(await page.$$eval('.document-tab-label .file-name', labels => labels.map(label => label.textContent)), ['改名.txt']);
  await page.waitForFunction(() => new URL(document.querySelector('.document-pane:not([hidden]) iframe').src).searchParams.get('path') === 'work/改名.txt');
  await page.waitForSelector('.tree-row[title="改名.txt"]');

  // Some platforms emit contextmenu while the secondary button is still down.
  const browserMenuPrevented = await page.$eval('.tree-row[title="work"]', row => !row.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, buttons: 2 }),
  ));
  assert.equal(browserMenuPrevented, true);
  assert.equal(await page.$('#tree-menu:popover-open'), null);
  await page.click('.tree-row[title="work"]', { button: 'right' });
  await (await page.waitForSelector('#tree-menu .tree-rename', { visible: true })).click();
  await page.$eval('#rename-input', input => { input.value = '更名目录'; input.dispatchEvent(new Event('input')); });
  await page.click('#rename-submit');
  await page.waitForSelector('.tree-row[title="更名目录"][aria-expanded="true"]');
  await page.waitForFunction(() => document.querySelector('#document-location').textContent.includes('更名目录'));
  assert.ok(entries.has('更名目录/改名.txt'));

  await page.click('#markdown-edit');
  const editor = await page.waitForSelector('.markdown-source:not([hidden])');
  await editor.type('unsaved ');
  const before = mutations.length;
  await page.click('.tree-row[title="更名目录"] + .tree-more');
  await (await page.waitForSelector('#tree-menu .tree-rename', { visible: true })).click();
  await page.$eval('#rename-input', input => { input.value = '试图更名'; input.dispatchEvent(new Event('input')); });
  await page.click('#rename-submit');
  await page.waitForFunction(() => document.querySelector('#rename-status').textContent.includes('请先保存'));
  assert.equal(mutations.length, before);
  assert.ok((await editor.evaluate(input => input.value)).includes('unsaved '));
  assert.ok(entries.has('更名目录/改名.txt'));
  await page.click('#rename-cancel');

  rootInfo.writable = false;
  await page.click('#refresh-folders');
  await page.waitForSelector('.tree-row[title="更名目录"] + .tree-more');
  await page.click('.tree-row[title="更名目录"] + .tree-more');
  assert.ok(await page.waitForSelector('#tree-menu .tree-download', { visible: true }));
  assert.equal(await page.$('#tree-menu .tree-upload'), null);
  assert.equal(await page.$('#tree-menu .tree-rename'), null);
});
