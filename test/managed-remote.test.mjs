import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('serves a remote-only Windows library and accepts management only on the private pipe', { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'crossnote-managed-remote-'));
  const config = path.join(directory, 'config.yaml');
  await writeFile(config, 'host: 127.0.0.1\nport: 0\ndirectories: []\n');
  const entry = fileURLToPath(new URL('../src/index.mjs', import.meta.url));
  const child = spawn(process.execPath, [entry, '--config', config], {
    env: { ...process.env, CROSSNOTE_MANAGER_STDIN: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const exited = once(child, 'close');
  const output = [];
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });

  async function expectMessage(predicate, details) {
    const signal = AbortSignal.timeout(5000);
    return new Promise((resolve, reject) => {
      const timeout = () => {
        lines.off('line', read);
        reject(new Error('未收到管理进程响应。' + details + '\n' + output.join('')));
      };
      function read(line) {
        output.push(line);
        let data;
        try { data = JSON.parse(line); } catch { return; }
        if (!predicate(data)) return;
        lines.off('line', read);
        signal.removeEventListener('abort', timeout);
        resolve(data);
      }
      signal.addEventListener('abort', timeout, { once: true });
      lines.on('line', read);
    });
  }

  async function send(request) {
    const response = expectMessage((reply) => reply.event === 'remote-result' && reply.requestId === request.requestId,
      '请求未获处理');
    child.stdin.write(JSON.stringify(request) + '\n');
    return response;
  }

  try {
    const { url } = await expectMessage(({ event }) => event === 'listening', '文档库启动失败');
    assert.deepEqual(await (await fetch(new URL('/api/tree', url))).json(), { entries: [], roots: [] });
    assert.deepEqual(await send({ action: 'list', requestId: 'fixture-list' }),
      { event: 'remote-result', requestId: 'fixture-list', ok: true, result: [] });
    const missing = await send({ action: 'directories', id: 'missing', source: { directories: [] }, requestId: 'fixture-dirs' });
    assert.equal(missing.code, 'REMOTE_NOT_FOUND');
    const catalog = await (await fetch(new URL('/api/ssh-terminals', url))).json();
    assert.deepEqual(catalog, { origin: null, nodes: [] });
    const library = await send({ action: 'open-library', requestId: 'fixture-library' });
    assert.equal(library.ok, true);
    const launch = new URL(library.result);
    assert.equal(launch.hostname, '127.0.0.1');
    assert.notEqual(launch.origin, url);
    assert.equal(launch.pathname, '/authorize');
    assert.match(launch.hash, /^#[\w-]{43}$/);
    const authorize = () => fetch(launch.origin + '/authorize', {
      method: 'POST', headers: { Origin: launch.origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: launch.hash.slice(1) }),
    });
    const grant = await (await authorize()).json();
    assert.equal(new URL(grant.documentUrl).origin, url);
    assert.ok(grant.session);
    assert.ok(!(await authorize()).ok);
    for (const route of ['/api/remote/terminal', '/ws', '/authorize', '/ssh-terminal.html']) {
      assert.equal((await fetch(new URL(route, url))).status, 404);
    }
    const secret = '测试口令-仅通过本机管道';
    const source = { name: '远程节点', host: 'not-an-ip.test', port: 22, username: 'fixture', password: secret, directory: '/docs' };
    assert.equal((await send({ action: 'deploy', requestId: 'fixture-deploy', source })).ok, false);
    assert.equal((await send({ action: 'suggest', requestId: 'fixture-suggest', source })).code, 'REMOTE_INVALID');
    assert.equal((await fetch(new URL('/api/remote/deploy', url), {
      method: 'POST', headers: { Origin: url, 'Content-Type': 'application/json' }, body: '{}',
    })).status, 404);
    assert.deepEqual(await readdir(directory), ['config.yaml']);
    assert.ok(!output.join('').includes(secret));
    child.stdin.end();
    assert.deepEqual(await exited, [0, null]);
  } finally {
    lines.close();
    child.kill();
    await exited.catch(() => {});
    await rm(directory, { recursive: true, force: true });
  }
});
