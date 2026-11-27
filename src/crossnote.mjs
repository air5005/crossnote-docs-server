import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';

const require = createRequire(import.meta.url);

export function crossnoteStartupTimeout() {
  const value = process.env.CROSSNOTE_STARTUP_TIMEOUT_SECONDS;
  if (value === undefined) return process.platform === 'linux' ? 120_000 : 30_000;
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || seconds < 1 || seconds > 3600) {
    throw new Error('CROSSNOTE_STARTUP_TIMEOUT_SECONDS 必须是 1 到 3600 之间的整数');
  }
  return seconds * 1000;
}

export function launchCrossnote(roots) {
  const timeout = crossnoteStartupTimeout();
  const cli = require.resolve('crossnote/cli');
  const bin = path.resolve(path.dirname(cli), '../../bin/crossnote.js');
  const directories = Array.isArray(roots) ? roots : [roots];
  console.log(`正在启动 Crossnote（${directories.length} 个文档目录，最长等待 ${timeout / 1000} 秒）`);
  const child = spawn(process.execPath, [
    bin, 'serve', '--host', '127.0.0.1', '--port', '0', '--json', ...directories,
  ], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  child.once('spawn', () => console.log(`文档服务 PID ${process.pid}，Crossnote 渲染进程 PID ${child.pid}`));

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Crossnote 启动超时（等待 ${timeout / 1000} 秒，${directories.length} 个文档目录）。可设置 CROSSNOTE_STARTUP_TIMEOUT_SECONDS 延长等待时间。`));
    }, timeout);
    const lines = createInterface({ input: child.stdout });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Crossnote 提前退出 (${code ?? 'signal'})`));
    });
    lines.on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        console.error(line);
        return;
      }
      if (event?.event === 'listening' && Number.isInteger(event.port) && event.port > 0) {
        clearTimeout(timer);
        resolve(new URL(`http://127.0.0.1:${event.port}`));
      }
    });
  });

  return { child, ready };
}
