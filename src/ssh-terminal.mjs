import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { WebSocket, WebSocketServer } from 'ws';

const require = createRequire(import.meta.url);
const assets = new Map([
  ['/', ['text/html', () => new URL('../public/ssh-terminal.html', import.meta.url)]],
  ['/authorize', ['text/html', () => new URL('../public/ssh-authorize.html', import.meta.url)]],
  ['/authorize.mjs', ['text/javascript', () => new URL('../public/ssh-authorize.mjs', import.meta.url)]],
  ['/terminal.mjs', ['text/javascript', () => new URL('../public/ssh-terminal.mjs', import.meta.url)]],
  ['/terminal.css', ['text/css', () => new URL('../public/ssh-terminal.css', import.meta.url)]],
  ['/xterm.js', ['text/javascript', () => require.resolve('@xterm/xterm')]],
  ['/xterm.css', ['text/css', () => resolve(dirname(require.resolve('@xterm/xterm')), '../css/xterm.css')]],
  ['/addon-fit.js', ['text/javascript', () => require.resolve('@xterm/addon-fit')]],
]);
const ticketLifetime = 60_000;
const sessionLifetime = 8 * 60 * 60_000;

function issue(records, lifetime, limit) {
  const now = Date.now();
  for (const [key, until] of records) if (until <= now) records.delete(key);
  if (records.size >= limit) throw new Error('浏览器授权数量已达上限，请稍后再试');
  const value = randomBytes(32).toString('base64url');
  records.set(value, now + lifetime);
  return value;
}

function validSize({ cols, rows }) {
  return [cols, rows].every((value) => Number.isInteger(value) && value > 0 && value <= 1000);
}

function serveSession(ws, remoteRegistry, sessions) {
  const lifetime = new AbortController();
  let timer = setTimeout(() => finish('error', '终端连接超时'), 10_000);
  let started = false;
  let channel;
  let exitCode;

  function cleanup() {
    clearTimeout(timer);
    lifetime.abort();
    channel?.destroy();
    channel = undefined;
  }

  function finish(type, message) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type, message }));
      ws.close(type === 'exit' ? 1000 : 1008);
    }
    cleanup();
  }

  function output(bytes) {
    if (!channel || ws.readyState !== WebSocket.OPEN) return;
    ws.send(bytes, { binary: true }, (error) => {
      if (error) return ws.terminate();
      if (channel && ws.bufferedAmount < 64 * 1024) {
        channel.resume();
        channel.stderr?.resume();
      }
    });
    if (ws.bufferedAmount > 256 * 1024) {
      channel.pause();
      channel.stderr?.pause();
    }
  }

  async function open(message) {
    if (typeof message.node !== 'string' || message.node.length > 80 || !validSize(message) ||
        (message.password !== undefined && (typeof message.password !== 'string' || Buffer.byteLength(message.password) > 16_384))) {
      return finish('error', '终端请求无效');
    }
    const trusted = (sessions.get(message.session) ?? 0) > Date.now();
    if (!trusted && !message.password) return finish('auth', '请输入此节点的 SSH 密码');
    clearTimeout(timer);
    timer = setTimeout(() => finish('error', '远程终端打开超时'), 15_000);
    let target;
    try {
      target = await remoteRegistry.openTerminal(message.node, {
        trusted, password: message.password, cols: message.cols, rows: message.rows, signal: lifetime.signal,
      });
    } catch (error) {
      if (['SSH_PASSWORD_REQUIRED', 'SSH_AUTH_FAILED', 'REMOTE_PASSWORD_DECRYPT'].includes(error.code)) {
        return finish('auth', error.code === 'SSH_AUTH_FAILED' ? 'SSH 密码验证失败，请重试' : '请输入此节点的 SSH 密码');
      }
      const display = ['REMOTE_NOT_FOUND', 'REMOTE_OFFLINE', 'SSH_SHELL_FAILED', 'SSH_TIMEOUT', 'SSH_CONNECT_FAILED',
        'REMOTE_BUSY', 'SSH_LOGIN_LIMIT', 'HOST_KEY_CHANGED'].includes(error.code);
      return finish('error', display ? error.message : '无法打开远程终端');
    }
    const { stream } = target;
    if (lifetime.signal.aborted || ws.readyState !== WebSocket.OPEN) return stream.destroy();
    clearTimeout(timer);
    channel = stream;
    ws.send(JSON.stringify({ type: 'ready', name: target.name }));
    stream.on('data', output);
    stream.stderr?.on('data', output);
    stream.on('error', () => finish('error', '远程终端连接中断'));
    stream.on('exit', (code) => { if (Number.isInteger(code)) exitCode = code; });
    stream.once('close', () => finish('exit', Number.isInteger(exitCode)
      ? '远程终端已退出（' + exitCode + '）' : '远程终端已关闭'));
  }

  ws.on('error', cleanup);
  ws.once('close', cleanup);
  ws.on('message', (bytes, binary) => {
    if (lifetime.signal.aborted) return;
    try {
      const message = !binary && JSON.parse(bytes.toString());
      if (!started && message?.type === 'open') {
        started = true;
        void open(message).catch(() => finish('error', '无法打开远程终端'));
      } else if (channel && message?.type === 'input' && typeof message.data === 'string'
          && Buffer.byteLength(message.data) <= 32 * 1024) {
        if (channel.writableLength > 256 * 1024) return finish('error', '终端输入过快，请重新连接');
        if (!channel.write(message.data) && !ws.isPaused) {
          ws.pause();
          channel.once('drain', () => ws.resume());
        }
      } else if (channel && message?.type === 'resize' && validSize(message)) {
        channel.setWindow(message.rows, message.cols, 0, 0);
      } else {
        finish('error', '终端请求无效');
      }
    } catch {
      finish('error', '终端请求无效');
    }
  });
}

export async function createTerminalService({ remoteRegistry, documentOrigin }) {
  const library = new URL(documentOrigin);
  const bindAddress = library.hostname === 'localhost' ? '127.0.0.1' : library.hostname.replace(/^\[|\]$/g, '');
  if (library.protocol !== 'http:' || library.username || library.password ||
      !(bindAddress === '::1' || /^127\.\d+\.\d+\.\d+$/.test(bindAddress))) {
    throw new Error('网页终端需要本机文档库地址');
  }
  const port = library.port ? ':' + library.port : '';
  const frameOrigins = [...new Set([library.origin, ...['localhost', '127.0.0.1', '[::1]'].map(h => 'http://' + h + port)])].join(' ');
  const tickets = new Map();
  const sessions = new Map();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  let host;
  let origin;
  let closing;
  const http = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cross-origin-resource-policy', 'same-origin');
    if (!host || req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
      return res.writeHead(403).end();
    }
    try {
      if (req.url === '/authorize' && req.method === 'POST') {
        if (req.headers.origin !== origin || req.headers['content-type']?.split(';')[0] !== 'application/json') {
          return res.writeHead(403).end();
        }
        const parts = [];
        let size = 0;
        for await (const part of req) {
          size += part.length;
          if (size > 1024) return res.writeHead(413).end();
          parts.push(part);
        }
        let key;
        try { key = JSON.parse(Buffer.concat(parts).toString())?.ticket; } catch {}
        const until = tickets.get(key);
        if (!until || until <= Date.now()) return res.writeHead(403).end();
        tickets.delete(key);
        const session = issue(sessions, sessionLifetime, 128);
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ session, documentUrl: library.origin }));
      }
      if (!['HEAD', 'GET'].includes(req.method)) return res.writeHead(404).end();
      const url = new URL(req.url, origin);
      if (url.origin !== origin) return res.writeHead(403).end();
      if (url.pathname === '/target') {
        const id = url.searchParams.get('node');
        res.setHeader('content-type', 'application/json');
        try { return res.end(JSON.stringify(remoteRegistry.terminalInfo(id))); }
        catch { return res.writeHead(404).end(); }
      }
      const asset = assets.get(url.pathname);
      if (!asset) return res.writeHead(404).end();
      const body = await readFile(asset[1]());
      const allowFrame = url.pathname === '/';
      if (!allowFrame) res.setHeader('x-frame-options', 'DENY');
      res.writeHead(200, {
        'content-type': asset[0] + '; charset=utf-8',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws://" + host
          + '; frame-ancestors ' + (allowFrame ? frameOrigins : "'none'") + "; base-uri 'none'; form-action 'none'",
      }).end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(500).end();
    }
  });
  http.maxConnections = 64;
  http.on('upgrade', (req, socket, head) => {
    if (closing || !host || req.url !== '/ws' || req.headers.host !== host || req.headers.origin !== origin) {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    }
    if (sockets.clients.size >= 16) return socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    sockets.handleUpgrade(req, socket, head, (ws) => serveSession(ws, remoteRegistry, sessions));
  });
  http.listen(0, bindAddress);
  await once(http, 'listening');
  host = (bindAddress === '::1' ? '[::1]' : bindAddress) + ':' + http.address().port;
  origin = 'http://' + host;
  return {
    origin,
    launchLibrary() {
      if (closing) throw new Error('终端服务已关闭');
      return origin + '/authorize#' + issue(tickets, ticketLifetime, 32);
    },
    close() {
      if (closing) return closing;
      tickets.clear();
      sessions.clear();
      for (const ws of sockets.clients) ws.terminate();
      closing = Promise.all([
        new Promise((done) => sockets.close(done)),
        new Promise((done) => http.close(done)),
      ]);
      http.closeAllConnections();
      return closing;
    },
  };
}
