import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';

const require = createRequire(import.meta.url);

export function launchCrossnote(roots) {
  const cli = require.resolve('crossnote/cli');
  const bin = path.resolve(path.dirname(cli), '../../bin/crossnote.js');
  const directories = Array.isArray(roots) ? roots : [roots];
  const child = spawn(process.execPath, [
    bin, 'serve', '--host', '127.0.0.1', '--port', '0', '--json', ...directories,
  ], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });

  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('Crossnote 启动超时'));
    }, 30_000);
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
