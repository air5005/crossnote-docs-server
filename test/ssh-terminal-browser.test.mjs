import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { Duplex } from 'node:stream';
import test from 'node:test';
import puppeteer from 'puppeteer-core';
import { createTerminalService } from '../src/ssh-terminal.mjs';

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
  const shell = new Duplex({
    read() {},
    write(chunk, encoding, done) { input += chunk.toString(); done(); },
  });
  shell.setWindow = (rows, cols) => { lastSize = { rows, cols }; };
  const target = {
    name: '测试节点',
    async shell(cols, rows) { lastSize = { rows, cols }; return shell; },
  };
  const service = await createTerminalService({ remoteRegistry: { terminalTarget: () => target } });
  t.after(() => service.close());
  const address = await service.open('fixture');
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  // Keep this test independent of the user's system clipboard.
  await page.evaluateOnNewDocument(() => {
    let text = '';
    Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(value) { text = value; },
      async readText() { return text; },
    } });
  });
  await page.goto(address);
  await page.waitForFunction(() => document.querySelector('#status')?.dataset.state === 'ready');
  assert.equal(new URL(page.url()).hash, '');
  assert.equal(await page.$eval('#node-name', (el) => el.textContent), target.name);
  await page.keyboard.sendCharacter('测试');
  await page.keyboard.press('Enter');
  await page.keyboard.down('Control');
  await page.keyboard.press('c');
  await page.keyboard.up('Control');
  await t.waitFor(() => input === '测试\r\x03');
  const pasted = 'a'.repeat(4095) + '🌱粘贴';
  await page.evaluate((text) => navigator.clipboard.writeText(text), pasted);
  await page.click('#paste');
  await t.waitFor(() => input === '测试\r\x03' + pasted);

  const initialSize = lastSize;
  await page.setViewport({ width: 475, height: 250 });
  await t.waitFor(() => lastSize.rows < initialSize.rows && lastSize.cols < initialSize.cols);
  const label = '远端输出';
  const escape = '\x1b]';
  shell.push(Buffer.from(escape + '2;changed title\x07' + escape + '52;c;dGVzdA==\x07'));
  const output = Buffer.from('\x1b[32m' + label + '\x1b[0m');
  shell.push(output.subarray(0, 7));
  shell.push(output.subarray(7));
  await page.waitForFunction((expected) => document.querySelector('.xterm-rows')?.textContent.includes(expected), {}, label);
  assert.equal(await page.title(), 'SSH 终端');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), pasted);
  const line = await page.$eval('.xterm-rows > div', (el) => {
    const { left, top, height } = el.getBoundingClientRect();
    return { x: left + 3, y: top + height / 2 };
  });
  await page.mouse.click(line.x, line.y, { clickCount: 2 });
  await page.waitForFunction(() => !document.querySelector('#copy').disabled);
  await page.click('#copy');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), label);
  await page.close();
  await t.waitFor(() => shell.destroyed);
});
