import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolveSettings } from './config.mjs';
import { pdfOcrAssets } from './pdf-ocr-assets.mjs';
import { launchCrossnote } from './crossnote.mjs';
import { createDocumentServer, httpOrigin, isLoopback } from './server.mjs';

const require = createRequire(import.meta.url);

async function handleManagerLine(line, remoteRegistry, launchLibrary) {
  // This control channel is the private, redirected stdin of the Windows child.
  // Keep its input out of HTTP, arguments, and diagnostic logs.
  if (line.length > 1024 * 1024) return;
  let command;
  try {
    command = JSON.parse(line);
  } catch {
    return;
  }
  const { requestId, action, source, id } = command ?? {};
  if (typeof requestId !== 'string' || !/^[a-zA-Z0-9-]{1,80}$/.test(requestId)) return;
  const reply = { event: 'remote-result', requestId };
  try {
    if (action === 'open-library') reply.result = await launchLibrary();
    else if (!remoteRegistry) throw new Error('远端节点配置无法加载，请查看运行日志');
    else if (action === 'deploy') await remoteRegistry.deploy(source);
    else if (action === 'directories') await remoteRegistry.setDirectories(id, source?.directories);
    else if (action === 'suggest') reply.result = await remoteRegistry.suggestDirectories(source);
    else if (action === 'remove') await remoteRegistry.remove(id);
    else if (action === 'disconnect') await remoteRegistry.disconnect(id);
    else if (action !== 'list') throw new Error('未知的远端节点操作');
    reply.ok = true;
    reply.result ??= remoteRegistry.list();
  } catch (error) {
    reply.ok = false;
    reply.error = error.message;
    reply.code = error.code;
    reply.fingerprint = error.fingerprint;
  }
  console.log(JSON.stringify(reply));
}

function binariesDirectory() {
  const portable = fileURLToPath(new URL('../runtime/remote-node/', import.meta.url));
  return existsSync(portable) ? portable : fileURLToPath(new URL('../dist/remote-node/', import.meta.url));
}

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
  const managed = process.env.CROSSNOTE_MANAGER_STDIN === '1';
  const configPath = values.config && await realpath(values.config);
  const { host, port, directories: roots } = await resolveSettings(values, positionals, { allowEmpty: managed });
  if (values['check-config']) return;
  const vendors = new Map([
    ...pdfOcrAssets(),
    ['/vendor/jszip.js', require.resolve('jszip/dist/jszip.min.js')],
    ['/vendor/docx-preview.js', path.join(path.dirname(require.resolve('docx-preview')), 'docx-preview.js')],
    ['/vendor/exceljs.js', require.resolve('exceljs/dist/exceljs.min.js')],
    ['/vendor/pdf.mjs', require.resolve('pdfjs-dist/build/pdf.min.mjs')],
    ['/vendor/pdf.worker.mjs', require.resolve('pdfjs-dist/build/pdf.worker.min.mjs')],
    ['/vendor/pdfium.mjs', path.join(path.dirname(require.resolve('@embedpdf/pdfium')), 'index.browser.js')],
    ['/vendor/pdfium.wasm', [require.resolve('@embedpdf/pdfium/pdfium.wasm'), 'application/wasm']],
    ['/vendor/pdf-body-font.ttf', [fileURLToPath(new URL('../runtime/pdf-tool/fonts/CrossnoteSans.ttf', import.meta.url)), 'font/ttf']],
  ]);
  const pdfAssets = path.dirname(require.resolve('pdfjs-dist/package.json'));
  for (const directory of ['cmaps', 'standard_fonts', 'iccs', 'wasm']) {
    for (const name of await readdir(path.join(pdfAssets, directory))) {
      if (!/\.(?:bcmap|pfb|ttf|icc|wasm|js)$/.test(name)) continue;
      const mime = name.endsWith('.wasm') ? 'application/wasm' : name.endsWith('.js') ? 'text/javascript' : 'application/octet-stream';
      vendors.set('/vendor/pdfjs/' + directory + '/' + name, [path.join(pdfAssets, directory, name), mime]);
    }
  }
  let child;
  let server;
  let remoteRegistry;
  let terminalService;
  let documentUrl;
  let localLibrary = false;
  let control;
  let stopping = false;
  async function getTerminalService() {
    if (stopping || !localLibrary || !remoteRegistry) throw new Error('本机网页终端尚未就绪');
    terminalService ??= import('./ssh-terminal.mjs')
      .then(({ createTerminalService }) => createTerminalService({ remoteRegistry, documentOrigin: documentUrl }))
      .catch(error => { terminalService = undefined; throw error; });
    const service = await terminalService;
    if (stopping) throw new Error('文档服务正在关闭');
    return service;
  }
  async function launchLibrary() {
    if (!documentUrl || stopping) throw new Error('文档库尚未就绪');
    if (!localLibrary || !remoteRegistry) return documentUrl;
    return (await getTerminalService()).launchLibrary();
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    child?.kill();
    control?.close();
    terminalService?.then(service => service.close()).catch(() => {});
    remoteRegistry?.close();
    server?.close();
    server?.closeAllConnections();
    if (managed) process.stdin.pause();
  }
  if (managed) process.stdin.once('end', stop);
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  try {
    if (managed) {
      const { createRemoteRegistry } = await import('./remote-ssh.mjs');
      try {
        remoteRegistry = await createRemoteRegistry({
          configPath: values.config && path.resolve(values.config),
          binariesDirectory: binariesDirectory(),
        });
      } catch {
        console.error('远端节点配置无法加载。请检查所选 YAML 的 remoteNodes 配置、旧版节点文件及其读写权限。');
      }
      if (!stopping) {
        control = createInterface({ input: process.stdin, crlfDelay: Infinity });
        control.on('line', (line) => { if (!stopping) void handleManagerLine(line, remoteRegistry, launchLibrary); });
      }
    }
    if (stopping) {
      remoteRegistry?.close();
      return;
    }
    const renderer = roots.length ? launchCrossnote(roots) : undefined;
    child = renderer?.child;
    const upstream = await renderer?.ready;
    if (stopping) return;
    server = createDocumentServer({ roots, configPath, upstream, vendors, remoteRegistry, getTerminalService, allowEmpty: managed });
    child?.once('exit', (code, signal) => {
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
    documentUrl = url;
    localLibrary = isLoopback(accessAddress);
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
