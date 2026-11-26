import { once } from 'node:events';
import { realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { launchCrossnote } from './crossnote.mjs';
import { createDocumentServer } from './server.mjs';

const require = createRequire(import.meta.url);

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      port: { type: 'string', default: '8080' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help || positionals.length !== 1) {
    console.log('用法：npm start -- <文档目录> [--port 8080]');
    if (!values.help) process.exitCode = 1;
    return;
  }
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
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    console.log(`浏览文档：http://127.0.0.1:${server.address().port}`);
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
