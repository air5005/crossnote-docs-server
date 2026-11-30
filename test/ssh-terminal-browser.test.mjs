import assert from 'node:assert/strict';
import { once } from 'node:events';
import { access } from 'node:fs/promises';
import { Duplex } from 'node:stream';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { createTerminalService } from '../src/ssh-terminal.mjs';
import { createDocumentServer } from '../src/server.mjs';

test('embedded SSH terminal forwards input and resize, renders UTF-8 and isolates remote controls', async (t) => {
  let executablePath;
  try {
    executablePath = puppeteer.executablePath('chrome');
    await access(executablePath);
  } catch {
    return t.skip('Chrome is unavailable for the terminal browser test');
  }

  let input = '';
  let lastSize;
  let shell;
  const target = { id: 'fixture', name: '测试节点', host: '127.0.0.1', port: 22, username: 'reader' };
  const attempts = [];
  let service;
  const registry = {
    list: () => [target],
    mounts: () => [],
    terminalInfo: () => target,
    async openTerminal(id, { trusted, password, cols, rows }) {
      assert.equal(id, target.id);
      attempts.push({ trusted, password });
      if (!trusted && password !== 'fixture-pass') {
        throw Object.assign(new Error('SSH 密码有误，请重试'), { code: 'SSH_AUTH_FAILED' });
      }
      lastSize = { rows, cols };
      shell = new Duplex({
        read() {},
        write(chunk, encoding, done) { input += chunk.toString(); done(); },
      });
      shell.setWindow = (rows, cols) => { lastSize = { rows, cols }; };
      return { name: target.name, stream: shell };
    },
  };
  const docs = createDocumentServer({
    roots: [], allowEmpty: true, vendors: new Map(), remoteRegistry: registry, getTerminalService: () => service,
  });
  docs.listen(0, '127.0.0.1');
  await once(docs, 'listening');
  t.after(() => { docs.closeAllConnections(); docs.close(); });
  const documentOrigin = 'http://127.0.0.1:' + docs.address().port;
  service = await createTerminalService({ remoteRegistry: registry, documentOrigin });
  t.after(() => service.close());
  const address = await service.launchLibrary();
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 850 });
  // Keep this test independent of the user's system clipboard.
  await page.evaluateOnNewDocument(() => {
    let text = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(value) { text = value; },
      async readText() { return text; },
    } });
  });
  await page.goto(address);
  await page.waitForFunction(expected => location.origin === expected, {}, documentOrigin);
  await page.waitForSelector('#open-terminals', { visible: true });
  await page.click('#open-terminals');
  const frame = await page.waitForFrame(candidate => candidate.url() === service.origin + '/?node=fixture');
  await frame.waitForFunction(() => document.querySelector('#status')?.dataset.state === 'ready');
  assert.deepEqual(attempts, [{ trusted: true, password: undefined }]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('crossnote.ssh.session')), null);
  assert.equal(await page.$eval('iframe', el => el.contentDocument === null), true);
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await frame.$eval('#node-name', (el) => el.textContent), target.name);
  await page.keyboard.sendCharacter('测试');
  await page.keyboard.press('Enter');
  await page.keyboard.down('Control');
  await page.keyboard.press('c');
  await page.keyboard.up('Control');
  await t.waitFor(() => input === '测试\r\x03');
  const pasted = 'a'.repeat(4095) + '🌱粘贴';
  await frame.evaluate((text) => navigator.clipboard.writeText(text), pasted);
  await frame.click('#paste');
  await t.waitFor(() => input === '测试\r\x03' + pasted);

  const initialSize = lastSize;
  await page.setViewport({ width: 1010, height: 560 });
  await t.waitFor(() => lastSize.rows < initialSize.rows && lastSize.cols < initialSize.cols);
  const label = '远端输出';
  const escape = '\x1b]';
  shell.push(Buffer.from(escape + '2;changed title\x07' + escape + '52;c;dGVzdA==\x07'));
  const output = Buffer.from('\x1b[32m' + label + '\x1b[0m');
  shell.push(output.subarray(0, 7));
  shell.push(output.subarray(7));
  await frame.waitForFunction((expected) => document.querySelector('.xterm-rows')?.textContent.includes(expected), {}, label);
  assert.equal(await frame.title(), 'SSH 终端');
  assert.equal(await frame.evaluate(() => navigator.clipboard.readText()), pasted);
  const line = await frame.$('.xterm-rows > div');
  const bounds = await line.boundingBox();
  await page.mouse.click(bounds.x + 3, bounds.y + bounds.height / 2, { clickCount: 2 });
  await frame.waitForFunction(() => !document.querySelector('#copy').disabled);
  await frame.click('#copy');
  assert.equal(await frame.evaluate(() => navigator.clipboard.readText()), label);
  await page.close();
  await t.waitFor(() => shell.destroyed);

  const guest = await browser.newPage();
  await guest.goto(service.origin + '/?node=fixture');
  await guest.waitForFunction(() => document.querySelector('#status')?.dataset.state === 'error');
  assert.equal(await guest.$eval('#login', el => el.hidden), true);
  await guest.goto(documentOrigin);
  await guest.waitForSelector('#open-terminals', { visible: true });
  await guest.click('#open-terminals');
  const prompt = await guest.waitForFrame(candidate => candidate.url() === service.origin + '/?node=fixture');
  await prompt.waitForSelector('#password', { visible: true });
  assert.equal(await prompt.$eval('#account', el => el.textContent), 'reader@127.0.0.1:22');
  assert.equal(attempts.length, 1);
  await prompt.type('#password', 'incorrect');
  await prompt.click('#connect');
  await prompt.waitForSelector('#login-message', { visible: true });
  assert.equal(await prompt.$eval('#password', el => el.value), '');
  await prompt.type('#password', 'fixture-pass');
  await prompt.click('#connect');
  await prompt.waitForFunction(() => document.querySelector('#status')?.dataset.state === 'ready');
  assert.deepEqual(attempts.slice(1), [
    { trusted: false, password: 'incorrect' }, { trusted: false, password: 'fixture-pass' },
  ]);
  assert.equal(await prompt.evaluate(() => sessionStorage.length + localStorage.length), 0);
  await guest.close();
});
