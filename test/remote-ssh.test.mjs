import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import ssh2 from 'ssh2';
import { createRemoteRegistry } from '../src/remote-ssh.mjs';

const { Server, utils } = ssh2;
const password = 'a password + that stays in memory';
const bundle = Buffer.from('packaged helper bytes');
const source = { name: '开发机', host: '127.0.0.1', username: 'dev', directory: "/srv/工程 Bob's \$HOME; docs", password };

async function testSSH(port = 0) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const hostKey = privateKey.export({ type: 'pkcs1', format: 'pem' });
  const fingerprint = 'SHA256:' + createHash('sha256').update(utils.parseKey(hostKey).getPublicSSH()).digest('base64').replace(/=+$/, '');
  const trace = { auth: [], commands: [], received: [], connections: new Set() };
  const installed = new Map();
  const configs = new Map();
  const agent = createServer((request, response) => {
    if (!configs.has(request.headers.authorization)) return response.writeHead(401).end();
    if (request.url === '/v1/info') return response.end('{"protocol":1}');
    if (request.url === '/v1/tree?path=') return response.end('{"entries":[]}');
    if (request.url === '/v1/search?q=hang') return;
    if (request.url === '/v1/file?path=stream.md') {
      response.writeHead(200, { 'content-length': '6' }).write('abc');
      setTimeout(() => response.end('def'), 50);
      return;
    }
    if (request.url === '/v1/file?path=note.md' && request.headers.range === 'bytes=0-2' && !request.headers.cookie) {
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
      if (context.method === 'password' && context.username === source.username && context.password === password) {
        context.accept();
      } else {
        context.reject(['password']);
      }
    });
    client.on('session', (accept) => {
      const session = accept();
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
            if (message.includes('\n')) {
              const config = JSON.parse(message);
              bearer = 'Bearer ' + config.token;
              configs.set(bearer, config);
              trace.received.push(config);
              channel.write(JSON.stringify({ event: 'listening', port: nodePort }) + '\n');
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
      session.on('sftp', (acceptSFTP) => {
        const sftp = acceptSFTP();
        let destination;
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
        sftp.on('CLOSE', (request) => sftp.status(request, utils.sftp.STATUS_CODE.OK));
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

test('requires and pins the host key, forwards read-only HTTP, and persists a credential-free roster', { timeout: 30_000 }, async (t) => {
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
  const registry = await createRemoteRegistry({ configPath, binariesDirectory });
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
    fingerprint: server.fingerprint, online: true,
  });
  assert.equal(server.trace.received[0].directory, source.directory);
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

  const persisted = await readFile(configPath + '.remote.json', 'utf8');
  assert.ok(!persisted.includes(password) && !persisted.includes(server.trace.received[0].token));
  await registry.disconnect(id);
  assert.equal(registry.list()[0].online, false);
  await assert.rejects(registry.request(id, '/v1/info'), { code: 'REMOTE_OFFLINE' });
  await registry.close();
  const reloaded = await createRemoteRegistry({ configPath, binariesDirectory });
  t.after(() => reloaded.close());
  assert.equal(reloaded.list()[0].id, id);
  assert.equal(reloaded.list()[0].online, false);

  await reloaded.deploy({ ...connection, id });
  assert.equal(reloaded.list()[0].online, true);
  await Promise.all([
    reloaded.deploy({ ...connection, name: '资料库 B' }),
    reloaded.deploy({ ...connection, name: '资料库 C' }),
  ]);
  assert.equal(reloaded.list().length, 3);
  assert.ok(reloaded.list().every((item) => item.online));
  const others = reloaded.list().filter((item) => item.id !== id);
  await Promise.all([...others.map((item) => reloaded.remove(item.id)), reloaded.disconnect(id)]);
  await reloaded.deploy({ ...connection, id });
  server.trace.holdForward = true;
  await assert.rejects(reloaded.request(id, '/v1/info', { timeout: 120 }), { code: 'REMOTE_TIMEOUT' });
  await reloaded.disconnect(id);
  assert.equal(reloaded.list()[0].online, false);
  const originalPort = server.port;
  const originalFingerprint = server.fingerprint;
  await server.close();
  server = await testSSH(originalPort);
  assert.notEqual(server.fingerprint, originalFingerprint);
  await assert.rejects(reloaded.deploy({ ...connection, id, fingerprint: server.fingerprint }),
    { code: 'HOST_KEY_CHANGED', fingerprint: server.fingerprint });
  assert.deepEqual(server.trace.auth, []);
  await reloaded.remove(id);
  assert.deepEqual(reloaded.list(), []);
});

async function text(stream) {
  const parts = [];
  for await (const chunk of stream) parts.push(chunk);
  return Buffer.concat(parts).toString('utf8');
}
