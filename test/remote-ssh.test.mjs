import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import ssh2 from 'ssh2';
import WebSocket from 'ws';
import { parse, stringify } from 'yaml';
import { createRemoteRegistry } from '../src/remote-ssh.mjs';
import { createTerminalService } from '../src/ssh-terminal.mjs';

const { Server, utils } = ssh2;
const password = 'a password + that stays in memory';
const bundle = Buffer.from('packaged helper bytes');
const source = { name: '开发机', host: '127.0.0.1', username: 'dev', directory: "/srv/工程 Bob's \$HOME; docs", password };

function testPasswordCodec() {
  const secrets = new Map();
  const account = ({ id, host, port, username, fingerprint }) => JSON.stringify([id, host, port, username, fingerprint]);
  return {
    async protect(bytes, profile) {
      const token = 'dpapi:v1:' + randomBytes(24).toString('base64');
      secrets.set(token, { account: account(profile), bytes: Buffer.from(bytes) });
      return token;
    },
    async unprotect(token, profile) {
      const saved = secrets.get(token);
      if (!saved || saved.account !== account(profile)) throw Object.assign(new Error('wrong bound account'), { code: 'REMOTE_PASSWORD_DECRYPT' });
      return Buffer.from(saved.bytes);
    },
  };
}

async function testSSH(port = 0) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const hostKey = privateKey.export({ type: 'pkcs1', format: 'pem' });
  const fingerprint = 'SHA256:' + createHash('sha256').update(utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  const trace = { auth: [], commands: [], received: [], roots: [], listed: [], handles: 0, connections: new Set(), password };
  const installed = new Map();
  const configs = new Map();
  const agent = createServer((request, response) => {
    const config = configs.get(request.headers.authorization);
    if (!config) return response.writeHead(401).end();
    const url = new URL(request.url, 'http://localhost');
    if (url.pathname === '/v1/info') return response.end(JSON.stringify({
      protocol: 1, multiRoot: !trace.legacy, ...(trace.markdownWrite ? { markdownWrite: true } : {}),
      ...(trace.fileWrite ? { fileWrite: true } : {}),
      ...(trace.fileManage ? { fileManage: true } : {}),
    }));
    const root = config.roots.find((item) => item.id === url.searchParams.get('root'));
    if (!root) return response.writeHead(404).end();
    if (trace.fileManage && url.pathname === '/v1/archive') {
      trace.archive = { method: request.method, headers: request.headers, root, path: url.searchParams.get('path') };
      return response.writeHead(200, { 'content-type': 'application/zip' }).end('ZIP stream');
    }
    if (trace.fileManage && ['/v1/rename', '/v1/mkdir'].includes(url.pathname) && root.writable) {
      trace.management = { method: request.method, headers: request.headers, root, url };
      return response.writeHead(204).end();
    }
    if (url.pathname === '/v1/markdown' && trace.markdownWrite) {
      if (!root.writable) return response.writeHead(403).end();
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.once('end', () => {
        trace.markdown = { method: request.method, headers: request.headers, body: Buffer.concat(chunks), root };
        response.end('{}');
      });
      return;
    }
    if (url.pathname === '/v1/file-replace' && trace.fileWrite && root.writable) {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.once('end', () => {
        trace.replacement = { root, headers: request.headers, payload: Buffer.concat(chunks) };
        response.end('{}');
      });
      return;
    }
    if (url.pathname === '/v1/tree' && url.searchParams.get('path') === '') return response.end(JSON.stringify({ path: root.path }));
    if (url.pathname === '/v1/search' && url.searchParams.get('q') === 'hang') return;
    if (url.pathname === '/v1/file' && url.searchParams.get('path') === 'stream.md') {
      response.writeHead(200, { 'content-length': '6' }).write('abc');
      setTimeout(() => response.end('def'), 50);
      return;
    }
    if (url.pathname === '/v1/file' && url.searchParams.get('path') === 'note.md' &&
        request.headers.range === 'bytes=0-2' && !request.headers.cookie) {
      return response.writeHead(206, { 'content-range': 'bytes 0-2/5' }).end('abc');
    }
    response.writeHead(404).end();
  });
  agent.listen(0, '127.0.0.1');
  await once(agent, 'listening');
  const nodePort = agent.address().port;

  const ssh = new Server({ hostKeys: [hostKey] }, (client) => {
    trace.connections.add(client);
    client.on('error', () => {});
    client.on('close', () => trace.connections.delete(client));
    client.on('authentication', (context) => {
      if (context.method === 'password') trace.auth.push([context.username, context.password]);
      if (context.method === 'password' && context.username === source.username && context.password === trace.password) {
        context.accept();
      } else {
        context.reject(['password']);
      }
    });
    client.on('session', (accept) => {
      const session = accept();
      session.on('pty', (allow, reject, info) => {
        trace.pty = info;
        allow();
      });
      session.on('window-change', (allow, reject, info) => {
        trace.window = info;
        allow?.();
      });
      session.on('shell', (allow) => {
        const stream = allow();
        trace.shell = stream;
        stream.on('data', (bytes) => stream.write(bytes));
        stream.on('end', () => stream.end());
      });
      session.on('exec', (begin, reject, { command }) => {
        trace.commands.push(command);
        const leaf = command.match(/\.crossnote-node-[a-f0-9-]{36}/)?.[0];
        if (command === "/bin/sh -c 'LC_ALL=C uname -sm'") {
          const channel = begin();
          channel.write('Linux x86_64\n');
          channel.exit(0);
          return channel.end();
        }
        if (!leaf || command.includes(source.directory) || command.includes(password)) return reject();
        if (command.includes('mkdir -m 700')) {
          const channel = begin();
          installed.set('/home/dev/' + leaf + '/crossnote-node', Buffer.alloc(0));
          channel.write('/home/dev/' + leaf + '\n');
          channel.exit(0);
          return channel.end();
        }
        if (command.includes('trap ')) {
          const channel = begin();
          assert.deepEqual(installed.get('/home/dev/' + leaf + '/crossnote-node'), bundle);
          let message = '';
          let bearer;
          channel.on('data', (chunk) => {
            message += chunk;
            let newline;
            while ((newline = message.indexOf('\n')) !== -1) {
              const command = JSON.parse(message.slice(0, newline));
              message = message.slice(newline + 1);
              if (!bearer) {
                bearer = 'Bearer ' + command.token;
                configs.set(bearer, command);
                trace.received.push(command);
                channel.write(JSON.stringify({ event: 'listening', port: nodePort }) + '\n');
              } else {
                assert.equal(command.action, 'roots');
                const ok = !command.roots.some((root) => root.path === '/denied');
                if (ok) {
                  trace.roots.push(command.roots);
                  configs.get(bearer).roots = command.roots;
                }
                if (!trace.holdRootAck) {
                  channel.write(JSON.stringify({ event: 'roots', requestId: command.requestId, ok }) + '\n');
                }
              }
            }
          });
          channel.on('end', () => {
            configs.delete(bearer);
            channel.exit(0);
            channel.end();
          });
          return;
        }
        if (command.includes('rmdir ')) {
          const channel = begin();
          channel.exit(0);
          return channel.end();
        }
        reject();
      });
      function serveSFTP(acceptSFTP) {
        const sftp = acceptSFTP();
        const status = utils.sftp.STATUS_CODE;
        let destination;
        let reading;
        sftp.on('OPEN', (request, file) => {
          assert.ok(installed.has(file));
          destination = file;
          sftp.handle(request, Buffer.from([0]));
        });
        sftp.on('WRITE', (request, handle, offset, contents) => {
          const previous = installed.get(destination);
          assert.equal(offset, previous.length);
          installed.set(destination, Buffer.concat([previous, contents]));
          sftp.status(request, utils.sftp.STATUS_CODE.OK);
        });
        sftp.on('SETSTAT', (request, file, attributes) => {
          assert.equal(file, destination);
          assert.equal(attributes.mode & 0o777, 0o700);
          sftp.status(request, utils.sftp.STATUS_CODE.OK);
        });
        sftp.on('OPENDIR', (request, directory) => {
          trace.listed.push(directory);
          if (directory !== '/data') return sftp.status(request, status.NO_SUCH_FILE);
          reading = false;
          trace.handles++;
          sftp.handle(request, Buffer.from([1]));
        });
        sftp.on('READDIR', (request) => {
          if (reading) return sftp.status(request, status.EOF);
          reading = true;
          const dirs = ['Beta', 'Blue', '..', 'Other'].map((filename) => ({ filename, longname: filename, attrs: { mode: 0o40755 } }));
          sftp.name(request, [...dirs,
            { filename: 'Binary.txt', longname: 'Binary.txt', attrs: { mode: 0o100644 } },
            { filename: 'BrokenLink', longname: 'BrokenLink', attrs: { mode: 0o120755 } },
          ]);
        });
        sftp.on('CLOSE', (request, handle) => {
          if (handle[0] === 1) trace.handles--;
          sftp.status(request, status.OK);
        });
        return sftp;
      }
      session.on('sftp', (acceptSFTP) => {
        if (trace.delaySFTP) trace.completeSFTP = () => once(serveSFTP(acceptSFTP), 'close');
        else serveSFTP(acceptSFTP);
      });
    });
    client.on('tcpip', (accept, reject, { destIP, destPort }) => {
      if (destIP !== '127.0.0.1' || destPort !== nodePort) return reject();
      if (trace.holdForward) return;
      const channel = accept();
      const socket = connect(nodePort, '127.0.0.1');
      socket.on('error', () => channel.destroy());
      channel.on('error', () => socket.destroy());
      channel.on('close', () => socket.destroy());
      socket.pipe(channel).pipe(socket);
    });
  });
  ssh.listen(port, '127.0.0.1');
  await once(ssh, 'listening');
  return {
    trace,
    port: ssh.address().port,
    fingerprint,
    async close() {
      for (const client of trace.connections) client.end();
      await Promise.all([
        new Promise((resolve) => ssh.close(resolve)),
        new Promise((resolve) => agent.close(resolve)),
      ]);
    },
  };
}

test('deployment resolves the detected platform again after a missing helper is restored', { timeout: 25_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crossnote-repair-'));
  const portable = path.join(root, 'runtime', 'remote-node');
  const built = path.join(root, 'dist', 'remote-node');
  await mkdir(path.join(portable, 'macos-arm64'), { recursive: true });
  const server = await testSSH();
  const registry = await createRemoteRegistry({
    configPath: path.join(root, 'config.yaml'), binaryDirectories: [portable, built], passwordCodec: testPasswordCodec(),
  });
  t.after(async () => {
    await registry.close();
    await server.close();
    await rm(root, { recursive: true, force: true });
  });
  const connection = { ...source, port: server.port, fingerprint: server.fingerprint };
  await assert.rejects(registry.deploy(connection), { code: 'REMOTE_AGENT_MISSING',
    message: /runtime\/remote-node\/linux-x64\/crossnote-node/ });
  const target = path.join(built, 'linux-x64', 'crossnote-node');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, '');
  await assert.rejects(registry.deploy(connection), { code: 'REMOTE_AGENT_INVALID' });
  await writeFile(target, bundle);
  await registry.deploy(connection);
  const [profile] = registry.list();
  assert.equal(profile.online, true);
  await registry.disconnect(profile.id);
  await rm(target);
  const repaired = path.join(portable, 'linux-x64', 'crossnote-node');
  await mkdir(path.dirname(repaired), { recursive: true });
  await writeFile(repaired, bundle);
  await registry.deploy({ id: profile.id });
  assert.equal(registry.list()[0].online, true);
});

test('a web shell requires SSH login or a private browser grant and stays independent of document mounts', { timeout: 25_000 }, async (t) => {
  const binariesDirectory = await mkdtemp(path.join(os.tmpdir(), 'crossnote-terminal-'));
  const platform = path.join(binariesDirectory, 'linux-x64');
  await mkdir(platform);
  await writeFile(path.join(platform, 'crossnote-node'), bundle);
  let server = await testSSH();
  const registry = await createRemoteRegistry({ binariesDirectory, passwordCodec: testPasswordCodec(),
    configPath: path.join(binariesDirectory, 'config.yaml') });
  const documentOrigin = 'http://127.0.0.1:12345';
  const terminal = await createTerminalService({ remoteRegistry: registry, documentOrigin });
  t.after(async () => {
    await terminal.close();
    await registry.close();
    await server.close();
    await rm(binariesDirectory, { recursive: true, force: true });
  });
  await registry.deploy({ ...source, port: server.port, fingerprint: server.fingerprint });
  const [{ id }] = registry.list();
  const url = new URL(terminal.launchLibrary());
  const endpoint = 'ws://' + url.host + '/ws';
  const ticket = url.hash.slice(1);
  assert.match(ticket, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(url.search, '');
  assert.equal(url.pathname, '/authorize');
  assert.equal(terminal.origin, url.origin);
  const frame = await fetch(url.origin + '/?node=' + id);
  assert.equal(frame.status, 200);
  assert.ok(frame.headers.get('content-security-policy').includes(documentOrigin));
  assert.equal((await fetch(url.origin + '/authorize')).headers.get('x-frame-options'), 'DENY');
  const target = await (await fetch(url.origin + '/target?node=' + id)).json();
  assert.deepEqual(target, { host: source.host, name: source.name, port: server.port, username: source.username });
  function redeem(origin, value) {
    return fetch(url.origin + '/authorize', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket: value }) });
  }
  assert.equal((await redeem(documentOrigin, ticket)).status, 403);
  const grant = await redeem(url.origin, ticket);
  assert.equal(grant.status, 200);
  const { session, documentUrl } = await grant.json();
  assert.match(session, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(new URL(documentUrl).origin, documentOrigin);
  assert.equal((await redeem(url.origin, ticket)).status, 403);
  assert.equal((await fetch(url.origin + '/issue-ticket')).status, 404);
  const [wrongHost] = await once(get(url.origin, { headers: { host: 'other.example' } }), 'response');
  assert.equal(wrongHost.statusCode, 403);
  wrongHost.resume();

  for (const headers of [{ origin: documentOrigin }, { origin: 'http://example.com' }, { host: 'other.example', origin: url.origin }, {}]) {
    const foreign = new WebSocket(endpoint, { headers });
    const [response] = await once(foreign, 'error');
    assert.match(response.message, /403/);
  }

  async function openSocket(credentials) {
    const ws = new WebSocket(endpoint, { origin: url.origin });
    await once(ws, 'open');
    const message = once(ws, 'message');
    ws.send(JSON.stringify({ type: 'open', node: id, ...credentials, cols: 96, rows: 35 }));
    const [data, binary] = await message;
    assert.equal(binary, false);
    return { ws, result: JSON.parse(data.toString()) };
  }

  assert.equal((await openSocket({ session: 'A'.repeat(43) })).result.type, 'auth');
  assert.equal((await openSocket({ trusted: true, host: source.host, username: source.username })).result.type, 'auth');
  assert.equal((await openSocket({})).result.type, 'auth');
  const { ws, result } = await openSocket({ session });
  assert.deepEqual(result, { type: 'ready', name: source.name });
  assert.equal(server.trace.pty.term, 'xterm-256color');
  assert.equal(server.trace.pty.cols, 96);
  assert.equal(server.trace.pty.rows, 35);
  ws.send(JSON.stringify({ type: 'resize', cols: 107, rows: 46 }));
  const input = '中文\u0003\u001b[A';
  const echoed = once(ws, 'message');
  ws.send(JSON.stringify({ type: 'input', data: input }));
  const [raw, binary] = await echoed;
  assert.equal(binary, true);
  assert.equal(raw.toString(), input);
  assert.equal(server.trace.window.cols, 107);
  assert.equal(server.trace.window.rows, 46);
  assert.deepEqual(server.trace.auth, [[source.username, password]]);
  const eof = once(server.trace.shell, 'close');
  ws.close();
  await eof;
  assert.equal(registry.list()[0].online, true);
  assert.equal((await openSocket({ password: 'wrong' })).result.type, 'auth');
  assert.deepEqual(server.trace.auth.at(-1), [source.username, 'wrong']);
  const second = await openSocket({ password });
  assert.equal(second.result.type, 'ready');
  const exited = once(second.ws, 'message');
  server.trace.shell.exit(42);
  server.trace.shell.end();
  assert.match(JSON.parse((await exited)[0]).message, /42/);

  const last = await openSocket({ session });
  const closed = once(last.ws, 'close');
  await registry.disconnect(id);
  await closed;
  const commandCount = server.trace.commands.length;
  assert.equal((await openSocket({})).result.type, 'auth');
  const offline = await openSocket({ session });
  assert.equal(offline.result.type, 'ready');
  assert.equal(registry.list()[0].online, false);
  const manual = await openSocket({ password });
  assert.equal(manual.result.type, 'ready');
  assert.equal(server.trace.commands.length, commandCount);
  const stopped = Promise.all([once(offline.ws, 'close'), once(manual.ws, 'close')]);
  await registry.disconnect(id);
  await stopped;
  const staleTicket = new URL(terminal.launchLibrary()).hash.slice(1);
  const clock = t.mock.method(Date, 'now', () => Date.parse('2099-01-01'));
  assert.equal((await openSocket({ session })).result.type, 'auth');
  assert.equal((await redeem(url.origin, staleTicket)).status, 403);
  clock.mock.restore();
  const beforeFailures = server.trace.auth.length;
  for (let i = 0; i < 4; i++) assert.equal((await openSocket({ password: 'wrong' })).result.type, 'auth');
  assert.equal((await openSocket({ password: 'blocked' })).result.type, 'error');
  assert.equal(server.trace.auth.length, beforeFailures + 4);
  const port = server.port;
  await server.close();
  server = await testSSH(port);
  const afterCooldown = Date.now() + 61_000;
  const later = t.mock.method(Date, 'now', () => afterCooldown);
  assert.match((await openSocket({ password })).result.message, /主机密钥/);
  later.mock.restore();
  assert.deepEqual(server.trace.auth, []);
  await registry.remove(id);
  assert.equal((await openSocket({ session })).result.type, 'error');
});

test('pins the host key, forwards read-only HTTP and reuses a YAML-bound password after restart', { timeout: 90_000 }, async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'crossnote-ssh-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const configPath = path.join(scratch, 'config.yaml');
  const binariesDirectory = path.join(scratch, 'agents');
  const platformDirectory = path.join(binariesDirectory, 'linux-x64');
  await mkdir(platformDirectory, { recursive: true });
  await writeFile(path.join(platformDirectory, 'crossnote-node'), bundle);

  let server = await testSSH();
  t.after(() => server.close());
  const connection = { ...source, port: server.port };
  // Exercise Windows DPAPI together with SSH on Windows; the portable fixture models the same account binding.
  const passwordCodec = process.platform === 'win32' ? undefined : testPasswordCodec();
  const settings = { configPath, binariesDirectory, passwordCodec };
  const registry = await createRemoteRegistry(settings);
  t.after(() => registry.close());
  await assert.rejects(registry.deploy({ ...connection, host: 'example.com' }), { status: 400 });
  assert.deepEqual(server.trace.auth, []);
  await assert.rejects(registry.deploy(connection), { code: 'HOST_KEY_REQUIRED', fingerprint: server.fingerprint });
  assert.deepEqual(server.trace.auth, []);
  await assert.rejects(registry.deploy({ ...connection, fingerprint: server.fingerprint, password: 'incorrect' }),
    { code: 'SSH_AUTH_FAILED' });

  await registry.deploy({ ...connection, fingerprint: server.fingerprint });
  assert.deepEqual(server.trace.auth, [[source.username, 'incorrect'], [source.username, password]]);
  const [{ id, ...saved }] = registry.list();
  assert.deepEqual(saved, {
    name: source.name, host: source.host, port: server.port, username: source.username, directory: source.directory,
    directories: [source.directory], roots: [{ id, path: source.directory, writable: true }],
    fingerprint: server.fingerprint, online: true, hasSavedPassword: true,
  });
  assert.deepEqual(server.trace.received[0].roots, [{ id, path: source.directory, writable: true }]);
  assert.equal(typeof server.trace.received[0].token, 'string');
  assert.ok(server.trace.received[0].token.length >= 32);
  const range = await registry.request(id, '/v1/file?path=note.md', {
    headers: { Range: 'bytes=0-2', Cookie: 'never forward this', Authorization: 'not the agent token' },
  });
  assert.equal(range.statusCode, 206);
  assert.equal(range.headers['content-range'], 'bytes 0-2/5');
  assert.equal(await text(range), 'abc');
  const stream = await registry.request(id, '/v1/file?path=stream.md');
  assert.equal(await text(stream), 'abcdef');
  await assert.rejects(registry.request(id, '/v1/search?q=hang', { timeout: 120 }), { code: 'REMOTE_TIMEOUT' });
  const current = await registry.request(id, '/v1/info');
  assert.equal(JSON.parse(await text(current)).protocol, 1);
  await assert.rejects(registry.request(id, '/v1/file?path=note.md', { method: 'POST' }), { status: 400 });
  await assert.rejects(registry.request(id, '//evil.test/v1/info'), { status: 400 });
  const alreadyAborted = AbortSignal.abort();
  await assert.rejects(registry.request(id, '/v1/info', { signal: alreadyAborted }), { name: 'AbortError' });

  const persisted = await readFile(configPath, 'utf8');
  assert.ok(!persisted.includes(password) && !persisted.includes(server.trace.received[0].token));
  const originalSecret = parse(persisted).remoteNodes[0].passwordEncrypted;
  assert.match(originalSecret, /^dpapi:v1:/);
  assert.ok(!JSON.stringify(registry.list()).includes(originalSecret));
  assert.ok(!JSON.stringify(registry.mounts()).includes(originalSecret));
  await assert.rejects(readFile(configPath + '.remote.json'), { code: 'ENOENT' });
  await registry.disconnect(id);
  assert.equal(registry.list()[0].online, false);
  await assert.rejects(registry.request(id, '/v1/info'), { code: 'REMOTE_OFFLINE' });
  await registry.close();
  const reloaded = await createRemoteRegistry(settings);
  t.after(() => reloaded.close());
  assert.equal(reloaded.list()[0].id, id);
  assert.equal(reloaded.list()[0].online, false);
  assert.equal(reloaded.list()[0].hasSavedPassword, true);
  const attempts = server.trace.auth.length;
  await assert.rejects(reloaded.deploy({ id, username: 'other' }), { code: 'REMOTE_INVALID' });
  await assert.rejects(reloaded.suggestDirectories({ id, username: 'other' }), { code: 'REMOTE_INVALID' });
  assert.equal(server.trace.auth.length, attempts);
  assert.deepEqual(await reloaded.suggestDirectories({ id, directory: '/data/B' }), ['/data/Beta', '/data/Blue']);
  await reloaded.deploy({ id });
  assert.equal(reloaded.list()[0].online, true);

  await assert.rejects(reloaded.deploy({ id, password: 'wrong replacement' }), { code: 'SSH_AUTH_FAILED' });
  assert.equal(reloaded.list()[0].online, true);
  assert.equal(parse(await readFile(configPath, 'utf8')).remoteNodes[0].passwordEncrypted, originalSecret);
  await Promise.all([
    reloaded.deploy({ ...connection, name: '资料库 B' }),
    reloaded.deploy({ ...connection, name: '资料库 C' }),
  ]);
  assert.equal(reloaded.list().length, 3);
  assert.ok(reloaded.list().every((item) => item.online));
  const others = reloaded.list().filter((item) => item.id !== id);
  const copiedConfig = path.join(scratch, 'copied.yaml');
  const copied = parse(await readFile(configPath, 'utf8'));
  copied.remoteNodes.find((row) => row.id === others[0].id).passwordEncrypted = originalSecret;
  await writeFile(copiedConfig, stringify(copied));
  const moved = await createRemoteRegistry({ ...settings, configPath: copiedConfig });
  t.after(() => moved.close());
  const beforeMoved = server.trace.auth.length;
  await assert.rejects(moved.deploy({ id: others[0].id }), { code: 'REMOTE_PASSWORD_DECRYPT' });
  assert.equal(server.trace.auth.length, beforeMoved);
  await moved.deploy({ id: others[0].id, password });
  await moved.close();
  assert.equal(parse(await readFile(copiedConfig, 'utf8')).remoteNodes.find((row) => row.id === id).passwordEncrypted, originalSecret);
  await Promise.all([...others.map((item) => reloaded.remove(item.id)), reloaded.disconnect(id)]);
  server.trace.password = 'rotated 密码 🔑';
  await reloaded.deploy({ id, password: server.trace.password });
  const rotated = await readFile(configPath, 'utf8');
  assert.ok(!rotated.includes(server.trace.password));
  assert.notEqual(parse(rotated).remoteNodes[0].passwordEncrypted, originalSecret);
  await reloaded.disconnect(id);
  await reloaded.deploy({ id });
  assert.deepEqual(server.trace.auth.at(-1), [source.username, server.trace.password]);
  server.trace.holdForward = true;
  await assert.rejects(reloaded.request(id, '/v1/info', { timeout: 120 }), { code: 'REMOTE_TIMEOUT' });
  await reloaded.disconnect(id);
  assert.equal(reloaded.list()[0].online, false);
  const originalPort = server.port;
  const originalFingerprint = server.fingerprint;
  await server.close();
  server = await testSSH(originalPort);
  assert.notEqual(server.fingerprint, originalFingerprint);
  await assert.rejects(reloaded.deploy({ id, fingerprint: server.fingerprint }),
    { code: 'HOST_KEY_CHANGED', fingerprint: server.fingerprint });
  assert.deepEqual(server.trace.auth, []);
  await reloaded.remove(id);
  assert.deepEqual(reloaded.list(), []);
});

test('migrates roots, applies and rolls back live edits, and lists real SFTP folders', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crossnote-ssh-roots-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'config.yaml');
  const sidecar = configPath + '.remote.json';
  const binariesDirectory = path.join(root, 'agents');
  await mkdir(path.join(binariesDirectory, 'linux-x64'), { recursive: true });
  await writeFile(path.join(binariesDirectory, 'linux-x64', 'crossnote-node'), bundle);
  const server = await testSSH();
  t.after(() => server.close());
  const connection = { ...source, port: server.port };
  const empty = await createRemoteRegistry({ binariesDirectory });
  t.after(() => empty.close());

  await assert.rejects(empty.suggestDirectories({ ...connection, directory: '/data/B' }),
    { code: 'HOST_KEY_REQUIRED', fingerprint: server.fingerprint });
  assert.deepEqual(server.trace.auth, []);
  assert.deepEqual(await empty.suggestDirectories({ ...connection, directory: '/data/B', fingerprint: server.fingerprint }),
    ['/data/Beta', '/data/Blue']);
  assert.deepEqual(server.trace.listed, ['/data']);
  assert.equal(server.trace.handles, 0);
  assert.deepEqual(server.trace.commands, []);

  server.trace.legacy = true;
  await assert.rejects(empty.deploy({ ...connection, fingerprint: server.fingerprint }), { code: 'REMOTE_AGENT_LEGACY' });
  server.trace.legacy = false;

  const id = '00000000-0000-4000-8000-000000000001';
  const { password: unused, ...profile } = connection;
  await writeFile(sidecar, JSON.stringify({ version: 1, profiles: [{ ...profile, id, fingerprint: server.fingerprint }] }));
  const registry = await createRemoteRegistry({ configPath, binariesDirectory, passwordCodec: testPasswordCodec() });
  t.after(() => registry.close());
  assert.deepEqual(registry.mounts(), [{ id, name: source.name, host: source.host, online: false }]);
  assert.equal(registry.list()[0].hasSavedPassword, false);
  assert.deepEqual(parse(await readFile(configPath, 'utf8')).remoteNodes[0].roots, [{ id, path: source.directory }]);
  const stale = await createRemoteRegistry({ configPath });
  t.after(() => stale.close());
  await registry.deploy({ ...connection, id });
  await assert.rejects(stale.setDirectories(id, ['/overwritten']), { code: 'REMOTE_CONFIG_CONFLICT' });
  const authBefore = server.trace.auth.length;
  assert.deepEqual(await registry.suggestDirectories({ id, directory: '/data/' }), ['/data/Beta', '/data/Blue', '/data/Other']);
  assert.deepEqual(await registry.suggestDirectories({ id, directory: '/missing/' }), []);
  assert.equal(server.trace.auth.length, authBefore);
  await assert.rejects(registry.suggestDirectories({ id, host: '127.0.0.2', directory: '/' }), { status: 400 });
  server.trace.delaySFTP = true;
  await assert.rejects(registry.suggestDirectories({ id, directory: '/data/' }), { code: 'SSH_SFTP_TIMEOUT' });
  assert.equal(registry.mounts()[0].online, true);
  await assert.rejects(registry.suggestDirectories({ id, directory: '/data/' }), { code: 'REMOTE_BUSY' });
  const unaffected = await registry.request(id, '/v1/tree?path=');
  assert.deepEqual(JSON.parse(await text(unaffected)), { path: source.directory });
  server.trace.delaySFTP = false;
  await server.trace.completeSFTP();
  assert.deepEqual(await registry.suggestDirectories({ id, directory: '/data/B' }), ['/data/Beta', '/data/Blue']);
  assert.equal(server.trace.handles, 0);

  await registry.setDirectories(id, ['/team/a/docs', source.directory, '/team/b/docs', '/team/b/docs/']);
  const [first, original, last] = registry.list()[0].roots;
  assert.equal(original.id, id);
  assert.deepEqual([first.writable, original.writable, last.writable], [true, undefined, true]);
  assert.notEqual(first.id, last.id);
  assert.notEqual(registry.mounts()[0].name, registry.mounts()[2].name);
  const tree = await registry.request(last.id, '/v1/tree?root=' + first.id + '&root=other&path=');
  assert.deepEqual(JSON.parse(await text(tree)), { path: last.path });
  await assert.rejects(registry.setDirectories(id, ['/denied']), { code: 'REMOTE_ROOTS_REJECTED' });
  assert.deepEqual(registry.list()[0].roots, [first, original, last]);

  await rename(configPath, configPath + '.saved');
  await mkdir(configPath);
  try {
    await assert.rejects(registry.setDirectories(id, ['/failed-persistence']), { code: 'REMOTE_CONFIG_WRITE_FAILED' });
    assert.deepEqual(registry.list()[0].roots, [first, original, last]);
    assert.deepEqual(server.trace.roots.at(-1), [first, original, last]);
  } finally {
    await rm(configPath, { recursive: true, force: true });
    await rename(configPath + '.saved', configPath);
  }
  await registry.setDirectories(id, [last.path]);
  assert.deepEqual(registry.list()[0].roots, [last]);
  assert.deepEqual(registry.mounts(), [{ id: last.id, name: source.name, host: source.host, online: true }]);
  await assert.rejects(registry.request(id, '/v1/tree?path='), { code: 'REMOTE_NOT_FOUND' });
  await registry.setDirectories(id, []);
  assert.deepEqual(registry.mounts(), []);
  assert.equal(registry.list()[0].online, true);
  await registry.disconnect(id);
  await registry.setDirectories(id, ['/offline']);
  assert.deepEqual(registry.list()[0].directories, ['/offline']);
  const savedRow = parse(await readFile(configPath, 'utf8')).remoteNodes[0];
  assert.equal(savedRow.roots[0].path, '/offline');
  assert.equal(savedRow.password, undefined);
  assert.ok(savedRow.passwordEncrypted);
  await registry.remove(id);
  assert.deepEqual(parse(await readFile(configPath, 'utf8')).remoteNodes, []);
  // An old sidecar can remain as a backup; even an empty YAML roster takes precedence.
  const cleaned = await createRemoteRegistry({ configPath });
  assert.deepEqual(cleaned.list(), []);
  await cleaned.close();
});

async function text(stream) {
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}

test('scopes Markdown writes to an enabled mount and a node advertising support', { timeout: 30_000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'crossnote-ssh-markdown-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = path.join(root, 'config.yaml');
  const binariesDirectory = path.join(root, 'agents');
  await mkdir(path.join(binariesDirectory, 'linux-x64'), { recursive: true });
  await writeFile(path.join(binariesDirectory, 'linux-x64', 'crossnote-node'), bundle);
  const server = await testSSH();
  t.after(() => server.close());
  const settings = { configPath, binariesDirectory, passwordCodec: testPasswordCodec() };
  const registry = await createRemoteRegistry(settings);
  t.after(() => registry.close());
  const connection = { ...source, port: server.port, fingerprint: server.fingerprint };
  const endpoint = '/v1/markdown?root=untrusted&path=note.md';
  const body = Buffer.from(JSON.stringify({ text: '# 草稿', revision: 'a'.repeat(64) }));
  const post = { method: 'POST', body, headers: { 'content-type': 'text/plain', range: 'bytes=0-1' } };

  await registry.deploy({ ...connection, writableDirectories: [] });
  const [{ id }] = registry.list();
  await assert.rejects(registry.request(id, endpoint, post), { status: 403 });
  await assert.rejects(registry.setDirectories(id, [source.directory], ['/outside']), { status: 400 });
  await registry.setDirectories(id, [source.directory], [source.directory]);
  assert.deepEqual(registry.list()[0].roots, [{ id, path: source.directory, writable: true }]);
  assert.equal(registry.mounts()[0].writable, undefined, 'Old agent cannot advertise edit support');
  await assert.rejects(registry.request(id, endpoint, post), { status: 503 });
  assert.equal(parse(await readFile(configPath, 'utf8')).remoteNodes[0].roots[0].writable, true);
  const loaded = await createRemoteRegistry(settings);
  t.after(() => loaded.close());
  assert.equal(loaded.list()[0].roots[0].writable, true);

  server.trace.markdownWrite = true;
  await registry.deploy({ id });
  assert.equal(registry.mounts()[0].writable, true);
  assert.equal(await text(await registry.request(id, endpoint, post)), '{}');
  assert.equal(server.trace.markdown.method, 'POST');
  assert.equal(server.trace.markdown.root.id, id);
  assert.equal(server.trace.markdown.headers['content-type'], 'application/json');
  assert.equal(server.trace.markdown.headers['content-length'], String(body.length));
  assert.equal(server.trace.markdown.headers.range, undefined);
  assert.deepEqual(server.trace.markdown.body, body);
  await assert.rejects(registry.request(id, '/v1/file?path=note.md', post), { status: 400 });
  await assert.rejects(registry.request(id, endpoint, { method: 'GET', body }), { status: 400 });

  const fileEndpoint = '/v1/file-replace?root=untrusted&path=unknown.bin&revision=' + 'a'.repeat(64);
  const fileBytes = Buffer.from([253, 0, 1, 255, 0]);
  const replace = () => ({ method: 'POST', body: Readable.from([fileBytes.subarray(0, 2), fileBytes.subarray(2)]),
    headers: { 'content-length': String(fileBytes.length), cookie: 'must not be forwarded' } });
  await assert.rejects(registry.request(id, fileEndpoint, replace()), { status: 503 });
  server.trace.fileWrite = true;
  await registry.deploy({ id });
  assert.equal(registry.mounts()[0].fileWrite, true);
  const replaced = await registry.request(id, fileEndpoint, replace());
  assert.equal(replaced.statusCode, 200);
  await text(replaced);
  assert.equal(server.trace.replacement.root.id, id);
  assert.equal(server.trace.replacement.headers['content-type'], 'application/octet-stream');
  assert.equal(server.trace.replacement.headers['content-length'], String(fileBytes.length));
  assert.equal(server.trace.replacement.headers.cookie, undefined);
  assert.deepEqual(server.trace.replacement.payload, fileBytes);

  const archiveRoute = '/v1/archive?root=untrusted&path=nested';
  const renameRoute = '/v1/rename?root=untrusted&path=nested%2Fnote.md&name=renamed.md';
  await assert.rejects(registry.request(id, archiveRoute, { transfer: true }), { status: 503 });
  await assert.rejects(registry.request(id, renameRoute, { method: 'POST' }), { status: 503 });
  server.trace.fileManage = true;
  await registry.deploy({ id });
  assert.equal(registry.mounts()[0].fileManage, true);
  assert.equal(await text(await registry.request(id, archiveRoute, { transfer: true, headers: { range: 'bytes=1-2' } })), 'ZIP stream');
  assert.equal(server.trace.archive.root.id, id);
  assert.equal(server.trace.archive.headers.range, undefined);
  assert.equal(server.trace.archive.path, 'nested');
  await assert.rejects(registry.request(id, renameRoute), { status: 400 });
  await assert.rejects(registry.request(id, renameRoute, { method: 'POST', body }), { status: 400 });
  const renamed = await registry.request(id, renameRoute, { method: 'POST', headers: { cookie: 'do not forward' } });
  assert.equal(renamed.statusCode, 204);
  await text(renamed);
  assert.equal(server.trace.management.root.id, id);
  assert.equal(server.trace.management.url.searchParams.get('name'), 'renamed.md');
  assert.equal(server.trace.management.headers.cookie, undefined);
  const created = await registry.request(id, '/v1/mkdir?path=nested%2Ffolder', { method: 'POST' });
  assert.equal(created.statusCode, 204);
  await text(created);
  assert.equal(server.trace.management.url.searchParams.get('path'), 'nested/folder');

  await registry.setDirectories(id, [source.directory], []);
  assert.equal(registry.mounts()[0].writable, undefined);
  await assert.rejects(registry.request(id, endpoint), { status: 403 });
  await assert.rejects(registry.request(id, fileEndpoint, replace()), { status: 403 });
  await assert.rejects(registry.request(id, renameRoute, { method: 'POST' }), { status: 403 });
  await assert.rejects(registry.request(id, '/v1/mkdir?path=nested%2Ffolder', { method: 'POST' }), { status: 403 });
  assert.equal(await text(await registry.request(id, archiveRoute, { transfer: true })), 'ZIP stream');
  await registry.deploy({ id });
  assert.deepEqual(registry.list()[0].roots, [{ id, path: source.directory }]);
  await registry.setDirectories(id, ['/new-path']);
  const [newRoot] = registry.list()[0].roots;
  assert.notEqual(newRoot.id, id);
  assert.equal(newRoot.writable, true);
  await registry.setDirectories(id, ['/new-path', '/explicit-read-only'], ['/new-path']);
  assert.equal(registry.list()[0].roots[1].writable, undefined);
});
