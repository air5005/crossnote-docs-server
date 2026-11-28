import { once } from 'node:events';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { resolveSettings } from './config.mjs';
import { launchCrossnote } from './crossnote.mjs';
import { createDocumentServer, httpOrigin } from './server.mjs';

const require = createRequire(import.meta.url);

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      host: { type: 'string' },
      port: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
      'check-config': { type: 'boolean' },
    },
  });
  if (values.help || (!values.config && !positionals.length)) {
    console.log('用法：npm start -- [--config 配置.yaml] [文档目录 ...] [--host 127.0.0.1] [--port 8080]');
    if (!values.help) process.exitCode = 1;
    return;
  }
  const { host, port, directories: roots } = await resolveSettings(values, positionals);
  if (values['check-config']) return;
  const vendors = new Map([
    ['/vendor/jszip.js', require.resolve('jszip/dist/jszip.min.js')],
    ['/vendor/docx-preview.js', path.join(path.dirname(require.resolve('docx-preview')), 'docx-preview.js')],
    ['/vendor/exceljs.js', require.resolve('exceljs/dist/exceljs.min.js')],
  ]);
  const { child, ready } = launchCrossnote(roots);
  let server;
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    child.kill();
    server?.close();
    server?.closeAllConnections();
    if (managed) process.stdin.pause();
  }
  const managed = process.env.CROSSNOTE_MANAGER_STDIN === '1';
  if (managed) {
    process.stdin.once('end', stop);
    process.stdin.resume();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    const upstream = await ready;
    if (stopping) return;
    server = createDocumentServer({ roots, upstream, vendors });
    child.once('exit', (code, signal) => {
      if (!stopping) {
        console.error(`Crossnote 渲染进程 PID ${child.pid} 意外退出（${signal ?? `退出码 ${code}`}）`);
        process.exitCode = 1;
        stop();
      }
    });
    server.listen(port, host);
    await once(server, 'listening');
    const address = server.address();
    const wildcard = address.address === '0.0.0.0' || address.address === '::';
    const accessAddress = address.address === '0.0.0.0' ? '127.0.0.1' : address.address === '::' ? '::1' : address.address;
    const url = httpOrigin(accessAddress, address.port);
    if (wildcard) {
      console.log(`监听 ${httpOrigin(address.address, address.port)}，请用服务器的实际 IP 访问。`);
    } else {
      console.log(`浏览文档：${url}`);
    }
    for (const root of roots) console.log(`文档目录：${root}`);
    if (managed) console.log(JSON.stringify({ event: 'listening', url, host, port: address.port }));
  } catch (error) {
    if (stopping) return;
    stop();
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
