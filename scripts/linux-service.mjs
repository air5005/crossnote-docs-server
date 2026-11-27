import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, open, stat, unlink } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crossnoteStartupTimeout } from '../src/crossnote.mjs';

const controller = fileURLToPath(import.meta.url);
const project = fileURLToPath(new URL('..', import.meta.url));
const entry = path.join(project, 'src', 'index.mjs');
const uid = process.getuid?.();
const key = (value) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const stateHome = process.env.XDG_STATE_HOME;
const state = process.env.CROSSNOTE_STATE_DIR
  ? path.resolve(process.env.CROSSNOTE_STATE_DIR)
  : path.join(stateHome && path.isAbsolute(stateHome) ? stateHome : path.join(os.homedir(), '.local', 'state'),
    'crossnote-docs-server', key(project));
const log = path.join(state, 'service.log');
const socketName = `${key(`${project}\0${state}`)}.sock`;
const socketDirectory = (base) => path.join(base, `crossnote-docs-${uid}`);
const runtimeHome = process.env.XDG_RUNTIME_DIR;
let socketFolder = socketDirectory(runtimeHome && path.isAbsolute(runtimeHome) ? runtimeHome : '/tmp');
if (Buffer.byteLength(path.join(socketFolder, socketName)) > 103) socketFolder = socketDirectory('/tmp');
const socketPath = path.join(socketFolder, socketName);
const lockPath = `${socketPath}.lock`;

const stopTimeout = 15_000;
const responseTimeout = 10_000;

function startupWait() {
  return crossnoteStartupTimeout() + responseTimeout;
}

async function makePrivateDirectory(directory) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0) {
    throw new Error(`管理目录必须由当前用户拥有且不可被其他用户访问：${directory}`);
  }
}

function childResult(child) {
  return once(child, 'close').then(([code, signal]) => ({ code, signal }), (error) => ({ error }));
}

async function validate(args) {
  const check = spawn(process.execPath, [entry, '--check-config', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  check.stderr.setEncoding('utf8');
  check.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4096); });
  const result = await childResult(check);
  if (result.code !== 0) throw new Error(stderr.trim() || result.error?.message || '启动参数校验失败');
}

async function launchArgs(input) {
  if (input.length) return input;
  for (const candidate of new Set([path.resolve('config.yaml'), path.join(project, 'config.yaml')])) {
    try {
      if ((await stat(candidate)).isFile()) return ['--config', candidate];
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('请指定文档目录或使用 start --config <YAML 文件>');
}

function send(command, timeout = responseTimeout) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath, () => socket.write(`${command}\n`));
    let reply = '';
    socket.setEncoding('utf8');
    socket.on('data', (data) => { reply += data; });
    socket.setTimeout(timeout, () => socket.destroy(new Error('响应超时')));
    socket.once('error', (error) => {
      if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) resolve(null);
      else reject(error);
    });
    socket.once('end', () => {
      try { resolve(JSON.parse(reply)); }
      catch { reject(new Error('服务管理器未返回有效响应')); }
    });
  });
}

function printRunning(info, label = '运行中') {
  console.log(`${label} (PID ${info.pid})：${info.url}`);
  console.log(`日志：${log}`);
}

async function runCommand(command, input) {
  const current = await send('status');
  if (command === 'status') {
    if (current?.url) printRunning(current);
    else {
      console.log(current ? '启动中' : '未运行');
      process.exitCode = 1;
    }
    return;
  }
  if (command === 'reload' || command === 'stop') {
    if (!current && command === 'stop') {
      console.log('未运行');
      return;
    }
    if (!current) throw new Error('服务未运行，请先启动');
    const wait = command === 'reload' ? (current.startTimeout ?? startupWait()) : 0;
    const result = await send(command, wait + stopTimeout + responseTimeout);
    if (!result?.ok) throw new Error(result?.error || '服务管理器已退出');
    if (command === 'reload') printRunning(result, '已重新加载');
    else console.log('已停止');
    return;
  }
  if (current) {
    if (!current.url) throw new Error('服务已在启动中');
    printRunning(current, '服务已在运行');
    return;
  }

  const args = await launchArgs(input);
  const startTimeout = startupWait();
  await validate(args);
  try { await unlink(socketPath); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }

  const logfile = await open(log, 'a', 0o600);
  let daemon;
  try {
    daemon = spawn(process.execPath, [controller, '--daemon', ...args], {
      detached: true, stdio: ['ignore', logfile.fd, logfile.fd],
    });
    await once(daemon, 'spawn');
    daemon.unref();
  } finally {
    await logfile.close();
  }

  const deadline = Date.now() + startTimeout;
  while (Date.now() < deadline) {
    const info = await send('status');
    if (info?.url) {
      printRunning(info, '已启动');
      return;
    }
    if (daemon.exitCode !== null || daemon.signalCode) break;
    await delay(150);
  }
  if (daemon.exitCode === null && !daemon.signalCode) await send('stop', stopTimeout + responseTimeout);
  throw new Error(`服务启动失败，请查看日志：${log}`);
}

function launchWorker(args) {
  const processEnv = { ...process.env, CROSSNOTE_MANAGER_STDIN: '1' };
  const child = spawn(process.execPath, [entry, ...args], { env: processEnv, stdio: ['pipe', 'pipe', 'inherit'] });
  child.stdin.on('error', () => {});
  const ended = childResult(child);
  let ready;
  const worker = { child, ended, url: null, ready: new Promise((resolve) => { ready = resolve; }) };
  const output = createInterface({ input: child.stdout });
  output.on('line', (line) => {
    console.log(line);
    if (!line.startsWith('{"event":"listening",')) return;
    try {
      const event = JSON.parse(line);
      if (typeof event.url === 'string') {
        worker.url = event.url;
        ready(true);
      }
    } catch {
      // This is a regular log entry.
    }
  });
  void ended.then((result) => {
    worker.exited = true;
    worker.url = null;
    if (result.error) console.error(result.error.message);
    ready(false);
  });
  return worker;
}

async function runDaemon(args) {
  const startTimeout = startupWait();
  let worker;
  let busy = false;

  function launch() {
    const current = launchWorker(args);
    void current.ended.then(() => {
      if (!busy && worker === current) server.close();
    });
    return current;
  }

  async function stopWorker() {
    worker.child.stdin.end();
    const stopped = await Promise.race([worker.ended, delay(stopTimeout, null, { ref: false })]);
    if (!stopped) throw new Error('服务停止超时，请查看日志');
  }

  async function command(action) {
    if (action === 'status') return { url: worker?.url, pid: worker?.child.pid, startTimeout };
    if (!['reload', 'stop'].includes(action)) return { ok: false, error: '不支持的操作' };
    if (busy || !worker) return { ok: false, error: '正在处理另一项服务操作' };
    busy = true;
    try {
      if (action === 'reload') await validate(args);
      await stopWorker();
      if (action === 'stop') {
        server.close();
        return { ok: true };
      }
      worker = launch();
      const ready = await Promise.race([worker.ready, delay(startTimeout, false, { ref: false })]);
      if (!ready) {
        await stopWorker();
        server.close();
        throw new Error('重新启动失败，请查看日志');
      }
      return { ok: true, url: worker.url, pid: worker.child.pid };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      busy = false;
      if (worker.exited && server.listening) server.close();
    }
  }

  const server = createServer((socket) => {
    let input = '';
    socket.setEncoding('utf8');
    socket.on('error', () => {});
    socket.setTimeout(startTimeout + stopTimeout + responseTimeout, () => socket.destroy());
    function read(data) {
      input += data;
      if (input.length > 64) { socket.destroy(); return; }
      if (!input.includes('\n')) return;
      socket.off('data', read);
      void command(input.trim()).then((reply) => socket.end(JSON.stringify(reply)));
    }
    socket.on('data', read);
  });
  process.umask(0o077);
  server.listen(socketPath);
  await once(server, 'listening');
  worker = launch();
  const shutdown = () => { void command('stop'); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

async function showLogs(follow) {
  await makePrivateDirectory(state);
  const lines = follow ? ['-n', '100', '-F', '--', log] : ['-n', '100', '--', log];
  const tail = spawn('tail', lines, { stdio: 'inherit' });
  const interrupt = () => tail.kill('SIGINT');
  const terminate = () => tail.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    const result = await childResult(tail);
    if (result.error) throw result.error;
    process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 143);
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

async function main() {
  if (process.platform !== 'linux') throw new Error('crossnote.sh 仅支持 Linux');
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command === '--daemon') return runDaemon(args);
  if (command === '--locked') return runCommand(args[0], args.slice(1));
  if (command === '--help' || command === '-h' || !command) {
    console.log('用法：./crossnote.sh start [--config FILE | 文档目录...]\n      ./crossnote.sh stop | reload | status | logs [-f]');
    return;
  }
  if (command === 'logs') {
    if (args.length && (args.length !== 1 || args[0] !== '-f')) throw new Error('用法：./crossnote.sh logs [-f]');
    return showLogs(args.length !== 0);
  }
  if (!['start', 'stop', 'reload', 'status'].includes(command) || (command !== 'start' && args.length)) {
    throw new Error('不支持的命令或选项。请运行 ./crossnote.sh --help');
  }
  if (command === 'start' && args.some((arg) => ['--help', '-h', '--check-config'].includes(arg))) {
    throw new Error('请直接运行 ./crossnote.sh --help');
  }
  await makePrivateDirectory(socketFolder);
  if (command === 'start') await makePrivateDirectory(state);
  const locked = spawn('flock', ['--close', '-w', '90', lockPath, process.execPath, controller, '--locked', command, ...args], { stdio: 'inherit' });
  const result = await childResult(locked);
  if (result.error?.code === 'ENOENT') throw new Error('缺少 flock，请安装 util-linux');
  if (result.error) throw result.error;
  process.exitCode = result.code ?? 1;
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
