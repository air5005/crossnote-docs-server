import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { createDocumentServer } from '../src/server.mjs';

test('opens remote nodes in persistent isolated web tabs alongside documents', async (t) => {
  let executablePath;
  try {
    executablePath = puppeteer.executablePath('chrome');
    await access(executablePath);
  } catch { return t.skip('Chrome is unavailable'); }

  const terminal = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' }).end('<input aria-label="terminal input">');
  });
  const server = createDocumentServer({ roots: [], allowEmpty: true, vendors: new Map() });
  for (const service of [terminal, server]) {
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    t.after(() => { service.closeAllConnections(); service.close(); });
  }
  const origin = 'http://127.0.0.1:' + server.address().port;
  const sshOrigin = 'http://127.0.0.1:' + terminal.address().port;
  const nodes = [
    { id: 'work', name: '工作机', host: '192.0.2.1', port: 22, online: true },
    { id: 'build', name: '构建机', host: '192.0.2.1', port: 2222, online: false },
    { id: 'other', name: '备用节点', host: '192.0.2.2', port: 22, online: false },
  ];
  const roots = ['目录 A', '目录 B'].map((name, i) => ({ id: 'remote:' + i, key: 'remote:' + i,
    name, host: nodes[0].host, remote: true, online: true }));
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const u = new URL(req.url());
    const local = u.origin === origin;
    let body;
    if (local && u.pathname === '/api/ssh-terminals') body = { origin: sshOrigin, nodes };
    if (local && u.pathname === '/api/remote-status') body = { roots };
    if (local && u.pathname === '/api/tree') body = u.searchParams.has('root')
      ? { entries: [{ name: 'note.pdf', path: 'note.pdf', type: 'pdf', root: roots[0].id, rootKey: roots[0].key, remote: true }] }
      : { roots, entries: [] };
    if (body) return req.respond({ contentType: 'application/json', body: JSON.stringify(body) });
    if (local && u.pathname === '/view/pdf') return req.respond({ contentType: 'text/html', body: '<p>Document</p>' });
    return req.continue();
  });
  await page.goto(origin);
  const hostButton = '#file-tree [data-host="192.0.2.1"] .host-terminal';
  await page.waitForSelector(hostButton);
  assert.equal(await page.$$eval('.host-terminal', rows => rows.length), 2);
  await page.click('#source-filter [data-source="local"]');
  assert.equal(await page.$eval(hostButton, button => Boolean(button.closest('[hidden]'))), true);
  await page.click('#source-filter [data-source="remote"]');
  await page.click(hostButton);
  assert.equal(await page.$$eval('#terminal-options button', rows => rows.length), 2);
  await page.click('#terminal-options [data-node="build"]');
  const iframe = await page.waitForSelector('iframe[title="SSH 终端 · 构建机"]');
  const ssh = await iframe.contentFrame();
  await ssh.waitForSelector('input');
  assert.equal(ssh.url(), sshOrigin + '/?node=build');
  await ssh.evaluate(() => parent.postMessage({ command: '__serverAppShortcut', args: ['close-tab'] }, '*'));
  await ssh.type('input', 'draft command');
  assert.equal(await page.evaluate(() => document.querySelector('.document-frame').contentDocument), null);
  await page.click('.tree-root');
  await page.waitForSelector('[title="note.pdf"]');
  await page.click('[title="note.pdf"]');
  assert.equal(await page.$$eval('[role="tab"]', tabs => tabs.length), 2);
  await page.click(hostButton);
  await page.click('#terminal-options [data-node="build"]');
  assert.equal(await page.$$eval('[role="tab"]', tabs => tabs.length), 2);
  assert.equal(await ssh.$eval('input', el => el.value), 'draft command');
  assert.ok(!(await page.evaluate(() => localStorage.getItem('crossnote-docs-server.recent'))).includes('build'));
  await page.click('.is-active .document-tab-close');
  await page.waitForFunction(() => !document.querySelector('iframe[title^="SSH 终端"]'));
  assert.equal(await page.$eval('[role="tab"][aria-selected="true"]', tab => tab.textContent.includes('note.pdf')), true);
  await page.setViewport({ width: 375, height: 600 });
  await page.click('#open-terminals');
  assert.equal(await page.$$eval('#terminal-options button', rows => rows.length), 3);
  await page.click('#terminal-options [data-node="other"]');
  await page.waitForSelector('iframe[title="SSH 终端 · 备用节点"]');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});
