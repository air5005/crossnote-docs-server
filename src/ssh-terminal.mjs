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
  ['/terminal.mjs', ['text/javascript', () => new URL('../public/ssh-terminal.mjs', import.meta.url)]],
  ['/terminal.css', ['text/css', () => new URL('../public/ssh-terminal.css', import.meta.url)]],
  ['/xterm.js', ['text/javascript', () => require.resolve('@xterm/xterm')]],
  ['/xterm.css', ['text/css', () => resolve(dirname(require.resolve('@xterm/xterm')), '../css/xterm.css')]],
  ['/addon-fit.js', ['text/javascript', () => require.resolve('@xterm/addon-fit')]],
]);
const ticketLifetime = 60_000;

function validSize({ cols, rows }) {
  return [cols, rows].every((value) => Number.isInteger(value) && value > 0 && value <= 1000);
}

function serveSession(ws, tickets) {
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
    const target = tickets.get(message.ticket);
    if (!target || target.expires <= Date.now() || !validSize(message)) {
      return finish('error', '终端授权无效或已过期，请从管理窗口重新打开');
    }
    tickets.delete(message.ticket);
    clearTimeout(target.timer);
    clearTimeout(timer);
    timer = setTimeout(() => finish('error', '远程终端打开超时'), 15_000);
    let stream;
    try {
      stream = await target.shell(message.cols, message.rows, lifetime.signal);
    } catch (error) {
      const display = ['REMOTE_OFFLINE', 'SSH_SHELL_FAILED', 'REMOTE_BUSY'].includes(error.code);
      return finish('error', display ? error.message : '无法打开远程终端');
    }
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

export async function createTerminalService({ remoteRegistry }) {
  const tickets = new Map();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024, perMessageDeflate: false });
  let host;
  let origin;
  let closing;
  const http = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, async (req, res) => {
    if (!host || req.headers.host !== host || (req.headers.origin && req.headers.origin !== origin)) {
      return res.writeHead(403).end();
    }
    const asset = assets.get(req.url);
    if (!asset || !['HEAD', 'GET'].includes(req.method)) return res.writeHead(404).end();
    try {
      const body = await readFile(asset[1]());
      res.writeHead(200, {
        'content-type': asset[0] + '; charset=utf-8',
        'cache-control': 'no-store',
        'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src ws://" + host
          + "; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'cross-origin-resource-policy': 'same-origin',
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
    sockets.handleUpgrade(req, socket, head, (ws) => serveSession(ws, tickets));
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  host = '127.0.0.1:' + http.address().port;
  origin = 'http://' + host;
  return {
    open(id) {
      if (closing) throw new Error('终端服务已关闭');
      const target = remoteRegistry.terminalTarget(id);
      const now = Date.now();
      if (tickets.size >= 32) throw new Error('等待打开的终端过多，请稍后重试');
      const ticket = randomBytes(32).toString('base64url');
      const timer = setTimeout(() => tickets.delete(ticket), ticketLifetime).unref();
      tickets.set(ticket, { ...target, expires: now + ticketLifetime, timer });
      return origin + '/#' + ticket;
    },
    close() {
      if (closing) return closing;
      for (const { timer } of tickets.values()) clearTimeout(timer);
      tickets.clear();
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
