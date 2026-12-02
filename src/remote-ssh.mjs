import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { isIP } from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import ssh2 from 'ssh2';
import { readRemoteNodes, updateRemoteNodes } from './config.mjs';
import { maxRemoteFileBytes } from './files.mjs';
import { maxSourceBytes } from './markdown-source.mjs';
import { protectPassword, unprotectPassword } from './remote-password.mjs';

const { Client } = ssh2;
const { STATUS_CODE } = ssh2.utils.sftp;
const hostKeyPattern = /^SHA256:[A-Za-z0-9+/]{43}$/;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const markdownRoute = '/v1/markdown';
const textRoutes = new Set([markdownRoute, '/v1/text']);
const fileReplaceRoute = '/v1/file-replace';
const fileUploadRoute = '/v1/upload';
const archiveRoute = '/v1/archive';
const fileManageRoutes = new Set(['/v1/rename', '/v1/mkdir']);
const fileEditRoutes = new Set(['/v1/text', '/v1/file-version', fileReplaceRoute, fileUploadRoute]);
const transferRoutes = new Set([fileUploadRoute, '/v1/download', archiveRoute]);
const agentPaths = new Set(['/v1/info', '/v1/tree', '/v1/search', '/v1/file', '/v1/download', archiveRoute,
  markdownRoute, ...fileEditRoutes, ...fileManageRoutes]);
const requestHeaders = new Set(['range', 'if-range', 'if-none-match', 'if-modified-since']);
const platformNames = new Map([
  ['Linux x86_64', 'linux-x64'], ['Linux aarch64', 'linux-arm64'], ['Linux arm64', 'linux-arm64'],
  ['Darwin x86_64', 'macos-x64'], ['Darwin arm64', 'macos-arm64'],
]);
const defaultBinaryDirectories = ['runtime', 'dist'].map((folder) =>
  path.resolve(import.meta.dirname, '..', folder, 'remote-node'));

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

function normalizeConnection({ host: address, port: inputPort = 22, username }) {
  const inputHost = requiredText(address, 'SSH IP 地址', 64).trim();
  const unwrapped = inputHost.startsWith('[') && inputHost.endsWith(']') ? inputHost.slice(1, -1) : inputHost;
  const addressType = isIP(unwrapped);
  if (!addressType || unwrapped.includes('%')) throw invalid('SSH 主机需要 IPv4 或 IPv6 地址');
  let host = addressType === 6 ? new URL('http://[' + unwrapped + ']').hostname.slice(1, -1) : unwrapped;
  if (host.startsWith('::ffff:')) {
    const [upper = '0', lower] = host.slice(7).split(':');
    const result = (parseInt(upper, 16) << 16) | parseInt(lower, 16);
    host = [result >>> 24, result >>> 16 & 255, result >>> 8 & 255, result & 255].join('.');
  }

  if ((typeof inputPort !== 'number' && typeof inputPort !== 'string') ||
      !/^\d+$/.test(String(inputPort)) || Number(inputPort) < 1 || Number(inputPort) > 65535) {
    throw invalid('SSH 端口需要 1 到 65535 之间的整数');
  }

  return { host, port: Number(inputPort), username: requiredText(username, 'SSH 用户名', 256) };
}

function normalizeFingerprint(value) {
  const fingerprint = value || undefined;
  if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !hostKeyPattern.test(fingerprint))) {
    throw invalid('SSH 主机指纹格式无效');
  }
  return fingerprint;
}

function normalizeProfile(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalid('远程文档库配置无效');
  const name = requiredText(source.name, '名称', 256).trim();
  const id = source.id ?? randomUUID();
  if (typeof id !== 'string' || !idPattern.test(id)) throw invalid('远程文档库编号无效');
  return { id, name, ...normalizeConnection(source), fingerprint: normalizeFingerprint(source.fingerprint) };
}

function remotePath(value) {
  const directory = requiredText(value, '远程路径', 4096, true);
  if (!path.posix.isAbsolute(directory)) throw invalid('远程目录需要以 / 开头的绝对路径');
  return directory;
}

function normalizeDirectories(directories) {
  if (!Array.isArray(directories) || directories.length > 64) throw invalid('远程文档库最多支持 64 个目录');
  return [...new Set(directories.map((directory) => remotePath(directory).replace(/\/+$/, '') || '/'))];
}

function buildRoots(directories, previous, firstId, writableDirectories) {
  const prior = new Map(previous?.map((root) => [root.path, root]));
  const writable = writableDirectories === undefined ? undefined : new Set(normalizeDirectories(writableDirectories));
  if (writable && [...writable].some((directory) => !directories.includes(directory))) {
    throw invalid('只可为已添加的远程目录开启编辑');
  }
  return directories.map((directory, index) => {
    const existing = prior.get(directory);
    const enabled = writable ? writable.has(directory) : existing ? existing.writable : true;
    return {
      id: existing?.id ?? (index === 0 && firstId ? firstId : randomUUID()),
      path: directory,
      ...(enabled ? { writable: true } : {}),
    };
  });
}

function passwordBuffer(value) {
  if (typeof value !== 'string' || !value.length || Buffer.byteLength(value) > 16_384) {
    throw invalid('需要有效的 SSH 密码');
  }
  return Buffer.from(value);
}

function hostIdentity({ host, port }) {
  return JSON.stringify([host, port]);
}

function parseProfiles(rows) {
  try {
    if (!Array.isArray(rows)) throw new Error();
    const result = new Map();
    const keys = new Map();
    const mountIds = new Set();
    for (const row of rows) {
      const profile = normalizeProfile(row);
      if (Object.hasOwn(row, 'password')) throw new Error();
      if (row.passwordEncrypted !== undefined) {
        if (typeof row.passwordEncrypted !== 'string' || !row.passwordEncrypted.length ||
            row.passwordEncrypted.length > 65536) throw new Error();
        profile.passwordEncrypted = row.passwordEncrypted;
      }
      if (row.roots === undefined) {
        const [directory] = normalizeDirectories([row.directory]);
        profile.roots = [{ id: profile.id, path: directory }];
      } else {
        const directories = normalizeDirectories(row.roots.map((root) => root.path));
        if (directories.length !== row.roots.length) throw new Error();
        profile.roots = row.roots.map((root, index) => {
          if (root.writable !== undefined && typeof root.writable !== 'boolean') throw new Error();
          return { id: root.id, path: directories[index], ...(root.writable ? { writable: true } : {}) };
        });
      }
      for (const root of profile.roots) {
        if (typeof root.id !== 'string' || !idPattern.test(root.id) || mountIds.has(root.id)) throw new Error();
        mountIds.add(root.id);
      }
      const identity = hostIdentity(profile);
      if (!row.id || !profile.fingerprint || result.has(profile.id) ||
          (keys.has(identity) && keys.get(identity) !== profile.fingerprint)) throw new Error();
      result.set(profile.id, profile);
      keys.set(identity, profile.fingerprint);
    }
    return result;
  } catch {
    throw remoteError('REMOTE_CONFIG_INVALID', '无法读取远程文档库配置', 500);
  }
}

async function loadRemoteRows(file) {
  const current = await readRemoteNodes(file);
  if (current !== undefined) return current;
  let sidecar;
  try {
    sidecar = await readFile(file + '.remote.json', 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw remoteError('REMOTE_CONFIG_INVALID', '无法读取旧版远程节点配置', 500);
  }
  let legacy;
  try {
    const { version, profiles } = JSON.parse(sidecar);
    if (version !== 1) throw new Error();
    legacy = [...parseProfiles(profiles).values()];
  } catch {
    throw remoteError('REMOTE_CONFIG_INVALID', '旧版远程节点配置无效', 500);
  }
  return updateRemoteNodes(file, (rows) => rows === undefined ? legacy : undefined);
}

function newSession(onClose) {
  const client = new Client();
  const session = { client, ended: false, requests: 0, shells: 0 };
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

async function packagedBinary(directories, platform, signal) {
  const relative = platformNames.get(platform);
  if (!relative) throw remoteError('SSH_PLATFORM_UNSUPPORTED', '远程系统需要 Linux 或 macOS 的 x64 或 ARM64 版本', 422);
  let problem;
  for (const directory of directories) {
    const file = path.join(directory, relative, 'crossnote-node');
    try {
      const entry = await stat(file);
      if (entry.isFile() && entry.size > 0 && entry.size <= 64 * 1024 * 1024) {
        return await readFile(file, { signal });
      }
      problem ??= remoteError('REMOTE_AGENT_INVALID', '节点程序文件无效，请从安装包恢复 ' + file, 503);
    } catch (error) {
      signal.throwIfAborted();
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        problem ??= remoteError('REMOTE_AGENT_UNREADABLE', '无法读取节点程序，请检查 ' + file, 503);
      }
    }
  }
  signal.throwIfAborted();
  throw problem ?? remoteError('REMOTE_AGENT_MISSING',
    `请从安装包补齐 runtime/remote-node/${relative}/crossnote-node，然后重新连接。`, 503);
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

function abortable(operation, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function listSFTPDirectories(session, directory, signal) {
  const typed = remotePath(directory || '/');
  const trailing = typed.endsWith('/');
  const folder = trailing ? typed.replace(/\/+$/, '') || '/' : path.posix.dirname(typed);
  const prefix = trailing ? '' : path.posix.basename(typed);
  const message = '无法读取远程目录列表，请检查 SSH 账号权限';
  if (session.sftpBusy) throw remoteError('REMOTE_BUSY', '远程目录查询正在处理，请稍后重试', 503);
  session.sftpBusy = true;
  const release = () => { session.sftpBusy = false; };
  function closeChannel(sftp) {
    try {
      sftp.end();
    } finally {
      release();
    }
  }
  const opening = sshCall((done) => session.client.sftp(done), 'SSH_SFTP_FAILED', message);
  let sftp;
  try {
    sftp = await abortable(opening, signal);
  } catch (error) {
    if (signal.aborted) {
      // Retain one slot until a delayed subsystem can be closed from this session.
      opening.then(closeChannel, release).catch(release);
    } else release();
    throw error;
  }
  sftp.on('error', () => {});
  function call(operation, ignoredCode) {
    return abortable(sshCall((done) => operation((error, result) => {
      done(error && error.code === ignoredCode ? null : error, result);
    }), 'SSH_SFTP_DIRECTORY_FAILED', message), signal);
  }
  let handle;
  try {
    handle = await call((done) => sftp.opendir(folder, done), STATUS_CODE.NO_SUCH_FILE);
    if (!handle) return [];
    const candidates = new Set();
    let scanned = 0;
    for (let pages = 0; pages < 128 && scanned < 4096 && candidates.size < 25; pages++) {
      const entries = await call((done) => sftp.readdir(handle, done), STATUS_CODE.EOF);
      if (!entries) break;
      for (const { filename, attrs } of entries) {
        if (++scanned > 4096 || candidates.size === 25) break;
        if (!attrs?.isDirectory() || !filename || filename === '.' || filename === '..' ||
            filename.includes('/') || filename.includes('\0') || !filename.startsWith(prefix)) continue;
        const candidate = (folder === '/' ? '' : folder) + '/' + filename;
        if (Buffer.byteLength(candidate) <= 4096) candidates.add(candidate);
      }
    }
    return [...candidates].sort((left, right) => left.localeCompare(right));
  } finally {
    if (handle) await call((done) => sftp.close(handle, done)).catch(() => {});
    closeChannel(sftp);
    signal.throwIfAborted();
  }
}

function agentPort(session, roots, installDirectory) {
  const { channel, token } = session;
  return new Promise((resolve, reject) => {
    let line = '';
    let started = false;
    function fail() {
      reject(remoteError('REMOTE_AGENT_FAILED', '远程节点启动失败，请确认目录能由 SSH 用户读取'));
      session.rootChange?.finish(remoteError('REMOTE_UNAVAILABLE', '远程节点连接已中断'));
    }
    channel.setEncoding('utf8');
    channel.on('data', (chunk) => {
      line += chunk;
      let newline;
      while ((newline = line.indexOf('\n')) !== -1 && newline <= 16_384) {
        const event = line.slice(0, newline);
        line = line.slice(newline + 1);
        try {
          const message = JSON.parse(event);
          if (!started) {
            if (message?.event !== 'listening' || !Number.isInteger(message.port) || message.port < 1 || message.port > 65535) {
              throw new Error();
            }
            started = true;
            resolve(message.port);
          } else if (message?.event === 'roots' && session.rootChange?.id === message.requestId) {
            if (typeof message.ok !== 'boolean') throw new Error();
            session.rootChange.finish(message.ok ? null
              : remoteError('REMOTE_ROOTS_REJECTED', '远程节点无法读取选定的目录，请检查 SSH 账号权限', 422));
          }
        } catch {
          fail();
          channel.destroy();
          return;
        }
      }
      if (line.length > 16_384) {
        fail();
        channel.destroy();
      }
    });
    channel.on('error', fail);
    channel.once('close', fail);
    // A stale single-root binary gets a private directory and can identify its capability.
    // The current helper uses the explicit roots array, including an empty one.
    channel.write(JSON.stringify({ roots, token, directory: installDirectory }) + '\n');
  });
}

function updateAgentRoots(session, roots) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    function finish(error) {
      clearTimeout(timer);
      session.rootChange = undefined;
      if (error) reject(error);
      else resolve();
    }
    const timer = setTimeout(() => {
      finish(remoteError('REMOTE_ROOTS_TIMEOUT', '更新远程目录超时，已断开此节点', 504));
      void stopSession(session);
    }, 5_000);
    timer.unref();
    session.rootChange = { id, finish };
    try {
      session.channel.write(JSON.stringify({ action: 'roots', requestId: id, roots }) + '\n');
    } catch {
      finish(remoteError('REMOTE_UNAVAILABLE', '远程节点连接已中断'));
      void stopSession(session);
    }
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

function requestEndpoint(endpoint, method, headers, body) {
  const route = typeof endpoint === 'string' ? endpoint.split('?')[0] : '';
  const textRoute = textRoutes.has(route);
  const binaryWrite = route === fileReplaceRoute || route === fileUploadRoute;
  const manage = fileManageRoutes.has(route);
  const writeRequest = method === 'POST' && (textRoute || binaryWrite);
  const manageRequest = method === 'POST' && manage;
  const readRequest = !manage && ((method === 'GET' && !binaryWrite) ||
    (method === 'HEAD' && !textRoute && !fileEditRoutes.has(route)));
  if (typeof endpoint !== 'string' || !endpoint.startsWith('/v1/') || /[#\\\u0000-\u0020]/.test(endpoint) ||
      !agentPaths.has(route) || (!writeRequest && !readRequest && !manageRequest)) {
    throw invalid('远程文档请求无效');
  }
  if (writeRequest && binaryWrite) {
    const size = headers?.['content-length'];
    if (!(body instanceof Readable) || typeof size !== 'string' || !/^\d+$/.test(size) || !Number.isSafeInteger(Number(size))) {
      throw invalid('远程文件上传需要有效的内容大小');
    }
    if (route === fileReplaceRoute && Number(size) > maxRemoteFileBytes) {
      throw remoteError('REMOTE_FILE_TOO_LARGE', '远程文件超过 256 MiB 上限', 413);
    }
    return { 'content-type': 'application/octet-stream', 'content-length': size };
  }
  if (writeRequest) {
    if (!Buffer.isBuffer(body) || !body.length) throw invalid('远程 Markdown 请求需要 JSON 内容');
    if (body.length > maxSourceBytes * 6 + 1024) throw remoteError('REMOTE_MARKDOWN_TOO_LARGE', 'Markdown 文件过大', 413);
    return { 'content-type': 'application/json', 'content-length': String(body.length) };
  }
  if (body !== undefined) throw invalid('远程文档请求无效');
  if (textRoute || manage || route === archiveRoute || route === '/v1/file-version') return {};
  return Object.fromEntries(Object.entries(headers ?? {}).flatMap(([name, value]) =>
    typeof value === 'string' && requestHeaders.has(name.toLowerCase()) ? [[name.toLowerCase(), value]] : []));
}

async function requestAgent(session, endpoint, { method = 'GET', headers, body, signal, timeout = 60_000, transfer = false } = {}, root) {
  const forwarded = requestEndpoint(endpoint, method, headers, body);
  if (transfer && !transferRoutes.has(endpoint.split('?')[0])) {
    throw invalid('此请求不支持持续文件传输');
  }
  if (root) {
    const queryAt = endpoint.indexOf('?');
    const parameters = new URLSearchParams(queryAt === -1 ? '' : endpoint.slice(queryAt + 1));
    parameters.set('root', root);
    endpoint = (queryAt === -1 ? endpoint : endpoint.slice(0, queryAt)) + '?' + parameters;
  }
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 300_000) throw invalid('远程请求超时值无效');
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(transfer ? 15_000 : timeout);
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
        host: '127.0.0.1', port: session.port, path: endpoint, method, signal: transfer ? signal : combined,
        headers: { ...forwarded, authorization: 'Bearer ' + session.token, connection: 'close' },
        createConnection: () => socket,
      }, resolve);
      request.once('error', () => reject(signal?.aborted ? signal.reason : !transfer && deadline.aborted ? timedOut() : unavailable()));
      request.once('close', () => {
        release();
        socket.destroy();
      });
      if (body instanceof Readable) {
        const fail = (error) => request.destroy(error);
        body.once('error', fail);
        request.once('close', () => body.removeListener('error', fail));
        body.pipe(request);
      } else {
        request.end(body);
      }
    } catch {
      release();
      socket.destroy();
      reject(invalid('远程请求参数无效'));
    }
  });
}

async function verifyAgent(session, signal) {
  const response = await requestAgent(session, '/v1/info', { signal, timeout: 6_000 });
  let info;
  try {
    let output = '';
    for await (const part of response) {
      output += part;
      if (output.length > 4096) throw new Error();
    }
    info = JSON.parse(output);
    if (response.statusCode !== 200 || info?.protocol !== 1) throw new Error();
  } catch {
    throw remoteError('REMOTE_AGENT_PROTOCOL', '远程节点的协议版本不受支持');
  } finally {
    response.destroy();
  }
  if (info.multiRoot !== true) {
    throw remoteError('REMOTE_AGENT_LEGACY', '当前随附的远程节点程序只支持单目录，请更新便携包', 503);
  }
  session.markdownWrite = info.markdownWrite === true;
  session.fileWrite = info.fileWrite === true;
  session.fileUpload = info.fileUpload === true;
  session.fileManage = info.fileManage === true;
}

async function startAgent(session, roots, binaryDirectories, signal) {
  const { client } = session;
  const platform = await commandOutput(client, 'LC_ALL=C uname -sm');
  const binary = await packagedBinary(binaryDirectories, platform, signal);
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
    session.port = await agentPort(session, roots, created);
    await verifyAgent(session, signal);
  } finally {
    if (staged && !managedByHelper && !signal.aborted && !session.ended) {
      await commandOutput(client, define + cleanup).catch(() => {});
    }
  }
}

export async function createRemoteRegistry({
  configPath, binariesDirectory, binaryDirectories = binariesDirectory ? [binariesDirectory] : defaultBinaryDirectories,
  passwordCodec = { protect: protectPassword, unprotect: unprotectPassword },
} = {}) {
  const file = configPath ? path.resolve(configPath) : null;
  const binarySearchPaths = binaryDirectories.map((directory) => path.resolve(directory));
  let storedRows = file ? await loadRemoteRows(file) : undefined;
  let profiles = parseProfiles(storedRows ?? []);
  const sessions = new Map();
  const connections = new Set();
  const terminals = new Map();
  const loginAttempts = new Set();
  const shutdown = new AbortController();
  let queue = Promise.resolve();
  let closing;
  let suggestions = 0;

  function mutate(operation) {
    const next = queue.then(() => {
      shutdown.signal.throwIfAborted();
      return operation();
    });
    queue = next.catch(() => {});
    return next;
  }

  function known(id) {
    const profile = profiles.get(id);
    if (!profile) throw remoteError('REMOTE_NOT_FOUND', '找不到远程文档库', 404);
    return profile;
  }

  function createConnection(id) {
    const session = newSession(() => {
      connections.delete(session);
      if (sessions.get(id) === session) sessions.delete(id);
    });
    connections.add(session);
    return session;
  }

  function isOnline(id) {
    const session = sessions.get(id);
    return !!session && !session.ended;
  }

  function hostPin(profile) {
    return [...profiles.values()].find((row) => hostIdentity(row) === hostIdentity(profile))?.fingerprint;
  }

  async function saveProfiles(next) {
    if (file) {
      try {
        storedRows = await updateRemoteNodes(file, (rows) => {
          if (!isDeepStrictEqual(rows, storedRows)) {
            throw remoteError('REMOTE_CONFIG_CONFLICT', '远程节点配置已在其他位置修改，请重启本地服务载入最新配置', 409);
          }
          const updated = [...next.values()];
          return isDeepStrictEqual(updated, rows) ? undefined : updated;
        });
      } catch (error) {
        if (error.code === 'REMOTE_CONFIG_CONFLICT') throw error;
        throw remoteError('REMOTE_CONFIG_WRITE_FAILED', '无法保存 YAML 中的远程节点配置', 500);
      }
    }
    profiles = next;
  }

  async function connectionPassword(value, selected) {
    if (value !== undefined && value !== '') return passwordBuffer(value);
    if (!selected?.passwordEncrypted) throw invalid('请输入 SSH 密码');
    return passwordCodec.unprotect(selected.passwordEncrypted, selected);
  }

  function disconnectTerminals(id) {
    for (const controller of terminals.get(id) ?? []) controller.abort();
  }

  function reserveLogin(id) {
    const now = Date.now();
    for (const item of loginAttempts) if (item.until <= now) loginAttempts.delete(item);
    if (loginAttempts.size >= 30 || [...loginAttempts].filter(item => item.id === id).length >= 5) {
      throw remoteError('SSH_LOGIN_LIMIT', 'SSH 登录尝试过多，请一分钟后再试', 429);
    }
    const attempt = { id, until: now + 60_000 };
    loginAttempts.add(attempt);
    return attempt;
  }

  return {
    list() {
      return [...profiles.values()].map(({ passwordEncrypted, ...profile }) => ({
        ...profile,
        hasSavedPassword: !!passwordEncrypted,
        roots: profile.roots.map((root) => ({ ...root })),
        directories: profile.roots.map((root) => root.path),
        directory: profile.roots[0]?.path ?? '',
        online: isOnline(profile.id),
      }));
    },

    mounts() {
      return [...profiles.values()].flatMap((profile) => {
        const online = isOnline(profile.id);
        const fileWrite = online && sessions.get(profile.id).fileWrite;
        const fileUpload = online && sessions.get(profile.id).fileUpload;
        const fileManage = online && sessions.get(profile.id).fileManage;
        const markdownWrite = online && sessions.get(profile.id).markdownWrite;
        return profile.roots.map((root) => ({
          id: root.id,
          name: profile.roots.length === 1 ? profile.name : profile.name + ' · ' + root.path,
          host: profile.host,
          online,
          ...(fileWrite ? { fileWrite: true } : {}),
          ...(fileUpload ? { fileUpload: true } : {}),
          ...(fileManage ? { fileManage: true } : {}),
          ...((fileWrite || markdownWrite || fileManage) && root.writable ? { writable: true } : {}),
        }));
      });
    },

    terminalInfo(id) {
      const { name, host, port, username } = known(id);
      return { name, host, port, username };
    },

    async openTerminal(id, { trusted, password, cols, rows, signal: socketSignal }) {
      const profile = known(id);
      const shared = trusted && !password && isOnline(id) ? sessions.get(id) : undefined;
      if (!shared && !password && !(trusted && profile.passwordEncrypted)) {
        throw remoteError('SSH_PASSWORD_REQUIRED', '请输入此节点的 SSH 密码', 401);
      }
      const active = terminals.get(id) ?? new Set();
      if (active.size >= 8 || shared?.shells >= 8) throw remoteError('REMOTE_BUSY', '此节点的终端数已达上限', 503);
      const controller = new AbortController();
      const signal = AbortSignal.any([controller.signal, socketSignal, shutdown.signal]);
      signal.throwIfAborted();
      terminals.set(id, active);
      active.add(controller);
      let standalone;
      let stream;
      function release() {
        signal.removeEventListener('abort', release);
        active.delete(controller);
        if (!active.size && terminals.get(id) === active) terminals.delete(id);
        stream?.destroy();
        if (standalone) void stopSession(standalone);
      }
      signal.addEventListener('abort', release, { once: true });
      try {
        if (!shared) {
          const attempt = reserveLogin(id);
          // An ordinary browser must prove possession of this account's password,
          // even when the manager already has an authenticated connection.
          const secret = password ? passwordBuffer(password) : await connectionPassword(undefined, profile);
          try {
            signal.throwIfAborted();
            standalone = createConnection(id);
            await abortable(connectSSH(standalone, profile, secret, profile.fingerprint), signal);
            loginAttempts.delete(attempt);
          } finally { secret.fill(0); }
        }
        signal.throwIfAborted();
        const session = shared ?? standalone;
        session.shells++;
        const opening = sshCall(done => session.client.shell({ term: 'xterm-256color', cols, rows }, done),
          'SSH_SHELL_FAILED', 'SSH 服务拒绝打开交互终端').then(channel => {
          channel.on('error', () => {});
          channel.once('close', () => { session.shells--; });
          if (signal.aborted || session.ended) {
            channel.destroy();
            throw remoteError('REMOTE_OFFLINE', '远程节点连接已结束', 503);
          }
          return channel;
        }, error => { session.shells--; throw error; });
        stream = await abortable(opening, signal);
        signal.throwIfAborted();
        stream.once('close', release);
        return { name: profile.name, stream };
      } catch (error) {
        release();
        throw error;
      }
    },

    async deploy(source) {
      if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalid('远程文档库配置无效');
      const input = source.directories ?? (source.directory === undefined ? undefined : [source.directory]);
      const directories = input === undefined ? undefined : normalizeDirectories(input);
      return mutate(async () => {
        const prior = source.id == null ? undefined : known(source.id);
        const { fingerprint: confirmation, ...profile } = normalizeProfile({ ...prior, ...source, fingerprint: source.fingerprint });
        const sameAccount = prior && hostIdentity(prior) === hostIdentity(profile) && prior.username === profile.username;
        const account = sameAccount ? prior : undefined;
        const paths = directories ?? prior?.roots.map((root) => root.path) ?? [];
        const roots = buildRoots(paths, account?.roots, prior ? undefined : profile.id, source.writableDirectories);
        const typed = source.password;
        const password = await connectionPassword(typed, account);
        const session = createConnection(profile.id);
        const deadline = AbortSignal.timeout(90_000);
        const signal = AbortSignal.any([deadline, shutdown.signal]);
        const abort = () => session.client.destroy();
        signal.addEventListener('abort', abort, { once: true });
        try {
          signal.throwIfAborted();
          const fingerprint = await connectSSH(session, profile, password, hostPin(profile) ?? confirmation);
          await startAgent(session, roots, binarySearchPaths, signal);
          const record = { ...profile, fingerprint, roots };
          if (file && typed) {
            const verified = passwordBuffer(typed);
            try {
              record.passwordEncrypted = await passwordCodec.protect(verified, record);
            } finally {
              verified.fill(0);
            }
          } else if (account?.passwordEncrypted) {
            record.passwordEncrypted = account.passwordEncrypted;
          }
          signal.throwIfAborted();
          if (session.ended) throw remoteError('REMOTE_AGENT_FAILED', '远程节点已退出');
          await saveProfiles(new Map(profiles).set(profile.id, record));
          const previous = sessions.get(profile.id);
          if (prior) disconnectTerminals(profile.id);
          if (!session.ended) sessions.set(profile.id, session);
          if (previous) await stopSession(previous);
        } catch (error) {
          await stopSession(session);
          if (deadline.aborted) throw remoteError('DEPLOY_TIMEOUT', '远程节点部署超时', 504);
          shutdown.signal.throwIfAborted();
          throw error;
        } finally {
          password.fill(0);
          signal.removeEventListener('abort', abort);
        }
      });
    },

    async setDirectories(id, directories, writableDirectories) {
      const paths = normalizeDirectories(directories);
      return mutate(async () => {
        const profile = known(id);
        const roots = buildRoots(paths, profile.roots, undefined, writableDirectories);
        if (isDeepStrictEqual(profile.roots, roots)) return;
        const next = new Map(profiles).set(id, { ...profile, roots });
        const session = isOnline(id) ? sessions.get(id) : undefined;
        if (session) await updateAgentRoots(session, roots);
        try {
          await saveProfiles(next);
        } catch (error) {
          if (session && !session.ended) {
            try {
              await updateAgentRoots(session, profile.roots);
            } catch {
              await stopSession(session);
            }
          }
          throw error;
        }
      });
    },

    async suggestDirectories(source) {
      shutdown.signal.throwIfAborted();
      if (!source || typeof source !== 'object' || Array.isArray(source)) throw invalid('远程目录请求无效');
      const directory = source.directory === undefined || source.directory === '' ? '/' : remotePath(source.directory);
      const selected = source.id == null ? undefined : known(source.id);
      const account = normalizeConnection({
        host: source.host ?? selected?.host, port: source.port ?? selected?.port,
        username: source.username ?? selected?.username,
      });
      function sameAccount(profile) {
        return hostIdentity(profile) === hostIdentity(account) && profile.username === account.username;
      }
      if (selected && !sameAccount(selected)) throw invalid('SSH 地址、端口或用户与已保存的节点不一致');
      const confirmation = normalizeFingerprint(source.fingerprint);
      const reusable = selected && isOnline(selected.id) ? selected
        : [...profiles.values()].find((profile) => isOnline(profile.id) && sameAccount(profile));
      if (suggestions >= 4) throw remoteError('REMOTE_BUSY', '远程目录查询过多，请稍后重试', 503);
      suggestions++;
      const deadline = AbortSignal.timeout(reusable ? 4_000 : 8_000);
      const signal = AbortSignal.any([deadline, shutdown.signal]);
      let standalone;
      try {
        let session = reusable ? sessions.get(reusable.id) : undefined;
        if (!session) {
          const password = await connectionPassword(source.password, selected);
          standalone = session = createConnection();
          try {
            signal.throwIfAborted();
            await abortable(connectSSH(session, account, password, hostPin(account) ?? confirmation), signal);
          } finally {
            password.fill(0);
          }
        }
        signal.throwIfAborted();
        return await listSFTPDirectories(session, directory, signal);
      } catch (error) {
        if (deadline.aborted) throw remoteError('SSH_SFTP_TIMEOUT', '读取远程目录超时', 504);
        throw error;
      } finally {
        if (standalone) await stopSession(standalone);
        suggestions--;
      }
    },

    async remove(id) {
      return mutate(async () => {
        known(id);
        const next = new Map(profiles);
        next.delete(id);
        await saveProfiles(next);
        disconnectTerminals(id);
        const session = sessions.get(id);
        sessions.delete(id);
        if (session) await stopSession(session);
      });
    },

    async disconnect(id) {
      return mutate(async () => {
        known(id);
        disconnectTerminals(id);
        const session = sessions.get(id);
        sessions.delete(id);
        if (session) await stopSession(session);
      });
    },

    async request(id, endpoint, options) {
      const profile = [...profiles.values()].find((row) => row.roots.some((root) => root.id === id));
      if (!profile) throw remoteError('REMOTE_NOT_FOUND', '找不到远程文档库', 404);
      const session = sessions.get(profile.id);
      if (!session || session.ended) throw remoteError('REMOTE_OFFLINE', '远程文档库未连接', 503);
      const route = typeof endpoint === 'string' ? endpoint.split('?')[0] : '';
      const readingArchive = route === archiveRoute;
      const managing = fileManageRoutes.has(route);
      if (readingArchive || managing || route === markdownRoute || fileEditRoutes.has(route)) {
        if (!readingArchive && !profile.roots.find((root) => root.id === id).writable) {
          throw remoteError('REMOTE_FILE_READ_ONLY', '此远程目录未开启编辑', 403);
        }
        const supported = readingArchive || managing ? session.fileManage : route === markdownRoute ? session.markdownWrite :
          route === fileUploadRoute ? session.fileUpload : session.fileWrite;
        if (!supported) throw remoteError('REMOTE_FILE_UNSUPPORTED', '请更新管理端后重新连接远程节点', 503);
      }
      return requestAgent(session, endpoint, options, id);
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
