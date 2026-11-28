import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import ssh2 from 'ssh2';

const { Client } = ssh2;
const hostKeyPattern = /^SHA256:[A-Za-z0-9+/]{43}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const agentPaths = new Set(['/v1/info', '/v1/tree', '/v1/search', '/v1/file']);
const requestHeaders = new Set(['range', 'if-range', 'if-none-match', 'if-modified-since']);
const platformNames = new Map([
  ['Linux x86_64', 'linux-x64'], ['Linux aarch64', 'linux-arm64'], ['Linux arm64', 'linux-arm64'],
  ['Darwin x86_64', 'macos-x64'], ['Darwin arm64', 'macos-arm64'],
]);

function remoteError(code, message, status = 502, extra) {
  return Object.assign(new Error(message), { code, status }, extra);
}

function invalid(message) {
  return remoteError('REMOTE_INVALID', message, 400);
}

function requiredText(value, name, maxBytes, allowControls = false) {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > maxBytes ||
      (allowControls ? value.includes('\0') : /[\0-\x1f\x7f]/.test(value))) {
    throw invalid(name + '无效');
  }
  return value;
}

function normalizeProfile(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalid('远程文档库配置无效');
  const name = requiredText(source.name, '名称', 256).trim();
  const inputHost = requiredText(source.host, 'SSH IP 地址', 64).trim();
  const unwrapped = inputHost.startsWith('[') && inputHost.endsWith(']') ? inputHost.slice(1, -1) : inputHost;
  const addressType = isIP(unwrapped);
  if (!addressType || unwrapped.includes('%')) throw invalid('SSH 主机需要 IPv4 或 IPv6 地址');
  let host = addressType === 6 ? new URL('http://[' + unwrapped + ']').hostname.slice(1, -1) : unwrapped;
  if (host.startsWith('::ffff:')) {
    const [upper = '0', lower] = host.slice(7).split(':');
    const result = (parseInt(upper, 16) << 16) | parseInt(lower, 16);
    host = [result >>> 24, result >>> 16 & 255, result >>> 8 & 255, result & 255].join('.');
  }

  const inputPort = source.port ?? 22;
  if ((typeof inputPort !== 'number' && typeof inputPort !== 'string') ||
      !/^\d+$/.test(String(inputPort)) || Number(inputPort) < 1 || Number(inputPort) > 65535) {
    throw invalid('SSH 端口需要 1 到 65535 之间的整数');
  }

  const username = requiredText(source.username, 'SSH 用户名', 256);
  const directory = requiredText(source.directory, '远程路径', 4096, true);
  if (!path.posix.isAbsolute(directory)) throw invalid('远程目录需要以 / 开头的绝对路径');
  const id = source.id ?? randomUUID();
  if (typeof id !== 'string' || !idPattern.test(id)) throw invalid('远程文档库编号无效');
  const fingerprint = source.fingerprint || undefined;
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !hostKeyPattern.test(fingerprint))) {
    throw invalid('SSH 主机指纹格式无效');
  }
  return { id, name, host, port: Number(inputPort), username, directory, fingerprint };
}

function hostIdentity({ host, port }) {
  return JSON.stringify([host, port]);
}

async function loadProfiles(file) {
  if (!file) return new Map();
  try {
    const value = JSON.parse(await readFile(file, 'utf8'));
    if (value?.version !== 1 || !Array.isArray(value.profiles)) throw new Error();
    const result = new Map();
    const keys = new Map();
    for (const row of value.profiles) {
      const profile = normalizeProfile(row);
      const identity = hostIdentity(profile);
      if (!row.id || !profile.fingerprint || result.has(profile.id) ||
          (keys.has(identity) && keys.get(identity) !== profile.fingerprint)) throw new Error();
      result.set(profile.id, profile);
      keys.set(identity, profile.fingerprint);
    }
    return result;
  } catch (error) {
    if (error.code === 'ENOENT') return new Map();
    throw remoteError('REMOTE_CONFIG_INVALID', '无法读取远程文档库配置', 500);
  }
}

async function saveProfiles(file, profiles) {
  if (!file) return;
  const directory = path.dirname(file);
  const temporary = path.join(directory, '.crossnote-remote-' + randomUUID() + '.tmp');
  try {
    await mkdir(directory, { recursive: true });
    await writeFile(temporary, JSON.stringify({ version: 1, profiles: [...profiles.values()] }, null, 2) + '\n',
      { mode: 0o600, flag: 'wx' });
    await rename(temporary, file);
  } catch {
    throw remoteError('REMOTE_CONFIG_WRITE_FAILED', '无法保存远程文档库配置', 500);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

function newSession(onClose) {
  const client = new Client();
  const session = { client, ended: false, requests: 0 };
  session.closed = new Promise((resolve) => client.once('close', () => {
    session.ended = true;
    onClose();
    resolve();
  }));
  client.on('error', () => client.destroy());
  return session;
}

function connectSSH(session, profile, password, expectedKey) {
  const { client } = session;
  return new Promise((resolve, reject) => {
    let fingerprint;
    let hostError;
    let sent = false;
    function finish(error) {
      password.fill(0);
      client.removeListener('error', onError);
      client.removeListener('close', onClose);
      client.removeListener('ready', onReady);
      if (error) reject(error);
      else resolve(fingerprint);
    }
    function onError(error) {
      if (hostError) return finish(hostError);
      if (error.level === 'client-authentication') {
        return finish(remoteError('SSH_AUTH_FAILED', 'SSH 身份验证失败，请检查用户名和密码', 422));
      }
      if (error.level === 'client-timeout') {
        return finish(remoteError('SSH_TIMEOUT', 'SSH 连接超时', 504));
      }
      finish(remoteError('SSH_CONNECT_FAILED', '无法连接指定的 SSH 服务'));
    }
    function onClose() {
      finish(hostError ?? remoteError('SSH_CONNECT_FAILED', 'SSH 连接已经关闭'));
    }
    function onReady() {
      finish();
    }
    client.once('ready', onReady);
    client.once('error', onError);
    client.once('close', onClose);
    try {
      client.connect({
        host: profile.host, port: profile.port, username: profile.username,
        readyTimeout: 12_000, keepaliveInterval: 10_000, keepaliveCountMax: 3,
        hostVerifier(key) {
          fingerprint = 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '');
          if (expectedKey === fingerprint) return true;
          hostError = expectedKey
            ? remoteError('HOST_KEY_CHANGED', 'SSH 主机密钥与已确认的指纹不符', 409, { fingerprint })
            : remoteError('HOST_KEY_REQUIRED', '请先确认 SSH 主机指纹', 409, { fingerprint });
          return false;
        },
        authHandler(methods) {
          if (sent || !expectedKey || fingerprint !== expectedKey || (methods && !methods.includes('password'))) {
            return false;
          }
          sent = true;
          return { type: 'password', username: profile.username, password };
        },
      });
    } catch {
      finish(remoteError('SSH_CONNECT_FAILED', '无法连接指定的 SSH 服务'));
      client.destroy();
    }
  });
}

function sshCall(start, code, message) {
  return new Promise((resolve, reject) => {
    const done = (error, value) => error ? reject(remoteError(code, message)) : resolve(value);
    try {
      start(done);
    } catch {
      reject(remoteError(code, message));
    }
  });
}

function shellCommand(command) {
  return "/bin/sh -c '" + command.replaceAll("'", "'\"'\"'") + "'";
}

async function execChannel(client, command) {
  const stream = await sshCall((done) => client.exec(shellCommand(command), done), 'SSH_EXEC_FAILED', '远程 SSH 服务无法执行部署命令');
  stream.stderr.resume();
  return stream;
}

async function commandOutput(client, command) {
  const stream = await execChannel(client, command);
  return new Promise((resolve, reject) => {
    let result = '';
    const fail = () => reject(remoteError('SSH_EXEC_FAILED', '远程部署命令执行失败'));
    stream.on('error', fail);
    stream.on('data', (chunk) => {
      result += chunk;
      if (result.length > 8192) {
        fail();
        stream.destroy();
      }
    });
    stream.once('close', (code) => {
      if (code === 0) resolve(result.replace(/\r?\n$/, ''));
      else fail();
    });
  });
}

async function packagedBinary(binariesDirectory, platform, signal) {
  const relative = platformNames.get(platform);
  if (!relative) throw remoteError('SSH_PLATFORM_UNSUPPORTED', '远程系统需要 Linux 或 macOS 的 x64 或 ARM64 版本', 422);
  if (!binariesDirectory) throw remoteError('REMOTE_AGENT_MISSING', '当前安装缺少对应平台的远程节点程序', 503);
  const file = path.join(binariesDirectory, relative, 'crossnote-node');
  try {
    const entry = await stat(file);
    if (!entry.isFile() || entry.size === 0 || entry.size > 64 * 1024 * 1024) throw new Error();
    return await readFile(file, { signal });
  } catch {
    signal.throwIfAborted();
    throw remoteError('REMOTE_AGENT_MISSING', '当前安装缺少对应平台的远程节点程序', 503);
  }
}

async function uploadBinary(client, binary, destination) {
  const sftp = await sshCall((done) => client.sftp(done), 'SSH_SFTP_FAILED', '远程 SSH 服务未能打开 SFTP');
  sftp.on('error', () => {});
  try {
    await sshCall((done) => sftp.writeFile(destination, binary, { flag: 'wx', mode: 0o700 }, done),
      'SSH_UPLOAD_FAILED', '无法上传远程节点程序');
    await sshCall((done) => sftp.chmod(destination, 0o700, done),
      'SSH_UPLOAD_FAILED', '无法设置远程节点程序的执行权限');
  } finally {
    sftp.end();
  }
}

function agentPort(channel, directory, token) {
  return new Promise((resolve, reject) => {
    let line = '';
    const fail = () => reject(remoteError('REMOTE_AGENT_FAILED', '远程节点启动失败，请确认目录能由 SSH 用户读取'));
    function read(chunk) {
      line += chunk;
      if (line.length > 4096) {
        fail();
        channel.destroy();
        return;
      }
      const newline = line.indexOf('\n');
      if (newline === -1) return;
      try {
        const message = JSON.parse(line.slice(0, newline));
        if (message?.event !== 'listening' || !Number.isInteger(message.port) || message.port < 1 || message.port > 65535) {
          throw new Error();
        }
        resolve(message.port);
      } catch {
        fail();
      } finally {
        channel.removeListener('data', read);
        channel.resume();
      }
    }
    channel.on('error', fail);
    channel.once('close', fail);
    channel.on('data', read);
    channel.write(JSON.stringify({ directory, token }) + '\n');
  });
}

function stopSession(session) {
  if (session.stopping) return session.stopping;
  session.ended = true;
  session.stopping = new Promise((resolve) => {
    const timer = setTimeout(() => {
      session.client.destroy();
      resolve();
    }, 1_500);
    timer.unref();
    session.closed.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  if (session.channel && !session.channel.destroyed && !session.agentClosed) session.channel.end();
  else session.client.destroy();
  return session.stopping;
}

function requestEndpoint(endpoint, method, headers) {
  if (typeof endpoint !== 'string' || !endpoint.startsWith('/v1/') || /[#\\\u0000-\u0020]/.test(endpoint) ||
      !agentPaths.has(endpoint.split('?')[0]) || !['GET', 'HEAD'].includes(method)) {
    throw invalid('远程文档请求无效');
  }
  return Object.fromEntries(Object.entries(headers ?? {}).flatMap(([name, value]) =>
    typeof value === 'string' && requestHeaders.has(name.toLowerCase()) ? [[name.toLowerCase(), value]] : []));
}

async function requestAgent(session, endpoint, { method = 'GET', headers, signal, timeout = 60_000 } = {}) {
  const forwarded = requestEndpoint(endpoint, method, headers);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300_000) throw invalid('远程请求超时值无效');
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(timeout);
  const combined = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const timedOut = () => remoteError('REMOTE_TIMEOUT', '远程节点响应超时', 504);
  const unavailable = () => remoteError('REMOTE_UNAVAILABLE', '远程节点连接已中断', 502);
  if (session.requests >= 32) throw remoteError('REMOTE_BUSY', '远程文档请求过多，请稍后重试', 503);
  session.requests++;
  let released = false;
  function release() {
    if (released) return;
    released = true;
    session.requests--;
  }

  const socket = await new Promise((resolve, reject) => {
    function canceled() {
      reject(signal.reason);
    }
    function expired() {
      // An unacknowledged SSH channel-open cannot be canceled individually.
      reject(timedOut());
      session.client.destroy();
      release();
    }
    function received(error, channel) {
      signal?.removeEventListener('abort', canceled);
      deadline.removeEventListener('abort', expired);
      if (error || combined.aborted) {
        channel?.destroy();
        release();
        reject(signal?.aborted ? signal.reason : deadline.aborted ? timedOut() : unavailable());
      } else {
        resolve(channel);
      }
    }
    signal?.addEventListener('abort', canceled, { once: true });
    deadline.addEventListener('abort', expired, { once: true });
    try {
      session.client.forwardOut('127.0.0.1', 0, '127.0.0.1', session.port, received);
    } catch (error) {
      received(error);
    }
  });

  return new Promise((resolve, reject) => {
    socket.on('error', () => {});
    try {
      const request = httpRequest({
        host: '127.0.0.1', port: session.port, path: endpoint, method, signal: combined,
        headers: { ...forwarded, authorization: 'Bearer ' + session.token, connection: 'close' },
        createConnection: () => socket,
      }, resolve);
      request.once('error', () => reject(signal?.aborted ? signal.reason : deadline.aborted ? timedOut() : unavailable()));
      request.once('close', () => {
        release();
        socket.destroy();
      });
      request.end();
    } catch {
      release();
      socket.destroy();
      reject(invalid('远程请求参数无效'));
    }
  });
}

async function verifyAgent(session, signal) {
  const response = await requestAgent(session, '/v1/info', { signal, timeout: 6_000 });
  try {
    let output = '';
    for await (const part of response) {
      output += part;
      if (output.length > 4096) throw new Error();
    }
    if (response.statusCode !== 200 || JSON.parse(output)?.protocol !== 1) throw new Error();
  } catch {
    throw remoteError('REMOTE_AGENT_PROTOCOL', '远程节点的协议版本不受支持');
  } finally {
    response.destroy();
  }
}

async function startAgent(session, directory, binariesDirectory, signal) {
  const { client } = session;
  const platform = await commandOutput(client, 'LC_ALL=C uname -sm');
  const binary = await packagedBinary(binariesDirectory, platform, signal);
  // Only an application-generated hex UUID appears in the shell commands. Paths supplied by
  // the user go into the helper's JSON input and never become part of a command.
  const leaf = '.crossnote-node-' + randomUUID();
  const define = 'install="$HOME"/' + leaf + '; helper="$install/crossnote-node"; ';
  const cleanup = 'rm -f "$helper"; rmdir "$install"';
  let staged = false;
  let managedByHelper = false;
  try {
    const created = await commandOutput(client, define + 'umask 077; mkdir -m 700 "$install" && printf \'%s\\n\' "$install"');
    staged = true;
    if (!created.startsWith('/') || path.posix.basename(created) !== leaf || /[\0\r\n]/.test(created)) {
      throw remoteError('SSH_INSTALL_PATH', '远程 SSH 返回的安装路径无效');
    }
    await uploadBinary(client, binary, created + '/crossnote-node');
    session.token = randomBytes(32).toString('base64url');
    session.channel = await execChannel(client, define + "trap '" + cleanup + "' 0; \"$helper\"");
    managedByHelper = true;
    session.channel.once('close', () => {
      session.agentClosed = true;
      if (session.stopping) client.destroy();
      else void stopSession(session);
    });
    session.port = await agentPort(session.channel, directory, session.token);
    await verifyAgent(session, signal);
  } finally {
    if (staged && !managedByHelper && !signal.aborted && !session.ended) {
      await commandOutput(client, define + cleanup).catch(() => {});
    }
  }
}

export async function createRemoteRegistry({ configPath, binariesDirectory } = {}) {
  const file = configPath ? path.resolve(configPath) + '.remote.json' : null;
  if (binariesDirectory) binariesDirectory = path.resolve(binariesDirectory);
  let profiles = await loadProfiles(file);
  const sessions = new Map();
  const connections = new Set();
  const shutdown = new AbortController();
  let queue = Promise.resolve();
  let closing;

  function mutate(operation) {
    const next = queue.then(() => {
      shutdown.signal.throwIfAborted();
      return operation();
    });
    queue = next.catch(() => {});
    return next;
  }

  function known(id) {
    if (!profiles.has(id)) throw remoteError('REMOTE_NOT_FOUND', '找不到远程文档库', 404);
  }

  return {
    list() {
      return [...profiles.values()].map((profile) => ({
        ...profile, online: !!(sessions.get(profile.id) && !sessions.get(profile.id).ended),
      }));
    },

    async deploy(source) {
      const { fingerprint: confirmation, ...profile } = normalizeProfile(source);
      let password = source.password;
      if (typeof password !== 'string' || !password.length || Buffer.byteLength(password) > 16_384) {
        throw invalid('需要有效的 SSH 密码');
      }
      const update = source.id !== undefined && source.id !== null;
      try {
        return await mutate(async () => {
          if (update) known(profile.id);
          const existing = [...profiles.values()].find((row) => hostIdentity(row) === hostIdentity(profile));
          const session = newSession(() => {
            connections.delete(session);
            if (sessions.get(profile.id) === session) sessions.delete(profile.id);
          });
          connections.add(session);
          const deadline = AbortSignal.timeout(90_000);
          const signal = AbortSignal.any([deadline, shutdown.signal]);
          const abort = () => session.client.destroy();
          signal.addEventListener('abort', abort, { once: true });
          try {
            const authentication = connectSSH(session, profile, Buffer.from(password), existing?.fingerprint ?? confirmation);
            password = undefined;
            const fingerprint = await authentication;
            await startAgent(session, profile.directory, binariesDirectory, signal);
            signal.throwIfAborted();
            if (session.ended) throw remoteError('REMOTE_AGENT_FAILED', '远程节点已退出');

            const next = new Map(profiles).set(profile.id, { ...profile, fingerprint });
            await saveProfiles(file, next);
            profiles = next;
            const previous = sessions.get(profile.id);
            if (!session.ended) sessions.set(profile.id, session);
            if (previous) await stopSession(previous);
          } catch (error) {
            await stopSession(session);
            if (deadline.aborted) throw remoteError('DEPLOY_TIMEOUT', '远程节点部署超时', 504);
            shutdown.signal.throwIfAborted();
            throw error;
          } finally {
            signal.removeEventListener('abort', abort);
          }
        });
      } finally {
        password = undefined;
      }
    },

    async remove(id) {
      return mutate(async () => {
        known(id);
        const next = new Map(profiles);
        next.delete(id);
        await saveProfiles(file, next);
        profiles = next;
        const session = sessions.get(id);
        sessions.delete(id);
        if (session) await stopSession(session);
      });
    },

    async disconnect(id) {
      return mutate(async () => {
        known(id);
        const session = sessions.get(id);
        sessions.delete(id);
        if (session) await stopSession(session);
      });
    },

    async request(id, endpoint, options) {
      known(id);
      const session = sessions.get(id);
      if (!session || session.ended) throw remoteError('REMOTE_OFFLINE', '远程文档库未连接', 503);
      return requestAgent(session, endpoint, options);
    },

    close() {
      if (closing) return closing;
      shutdown.abort(remoteError('REMOTE_CLOSED', '远程文档库服务已关闭', 503));
      const pending = Array.from(connections, stopSession);
      sessions.clear();
      closing = Promise.all([queue, ...pending]);
      return closing;
    },
  };
}
