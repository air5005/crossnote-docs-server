import { once } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isIP } from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { launchCrossnote } from './crossnote.mjs';
import { createDocumentServer, httpOrigin } from './server.mjs';

const require = createRequire(import.meta.url);

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      host: { type: 'string', default: '127.0.0.1' },
      port: { type: 'string', default: '8080' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log('用法：npm start -- <文档目录> [--host 127.0.0.1] [--port 8080]');
    if (!values.help) process.exitCode = 1;
    return;
  }
  const host = values.host;
  if (!isIP(host) || host.includes('%')) throw new Error('--host 需要 IPv4 或 IPv6 地址（例如 192.168.1.179 或 0.0.0.0）');
  const port = Number(values.port);
  if (!/^\d+$/.test(values.port) || port > 65535) throw new Error('端口必须在 0 到 65535 之间');
  const root = await realpath(path.resolve(positionals[0]));
  if (!(await stat(root)).isDirectory()) throw new Error('请指定文档目录');
  const vendors = new Map([
    ['/vendor/jszip.js', require.resolve('jszip/dist/jszip.min.js')],
    ['/vendor/docx-preview.js', path.join(path.dirname(require.resolve('docx-preview')), 'docx-preview.js')],
  ]);
  const { child, ready } = launchCrossnote(root);
  let server;
  function stop() {
    child.kill();
    server?.close();
    server?.closeAllConnections();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    const upstream = await ready;
    server = createDocumentServer({ root, upstream, vendors });
    child.once('exit', () => {
      server.close();
      server.closeAllConnections();
    });
    server.listen(port, host);
    await once(server, 'listening');
    const address = server.address();
    if (address.address === '0.0.0.0' || address.address === '::') {
      console.log(`监听 ${httpOrigin(address.address, address.port)}，请用服务器的实际 IP 访问。`);
    } else {
      console.log(`浏览文档：${httpOrigin(address.address, address.port)}`);
    }
    console.log(`文档目录：${root}`);
  } catch (error) {
    stop();
    throw error;
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
