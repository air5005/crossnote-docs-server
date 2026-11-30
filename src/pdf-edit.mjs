import { execFile } from 'node:child_process';
import { mkdtemp, open, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, pdfType, sendFile } from './files.mjs';

const maxBytes = 64 * 1024 * 1024;
const platform = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];
const executable = fileURLToPath(new URL(`../runtime/pdf-tool/${platform}-${process.arch}/crossnote-pdf${process.platform === 'win32' ? '.exe' : ''}`, import.meta.url));

function operationFromHeader(header) {
  try {
    const op = JSON.parse(decodeURIComponent(header));
    if (['watermark', 'removeWatermark', 'text', 'rotate', 'delete'].includes(op?.type)) return op;
  } catch {}
  throw new HttpError(400, 'PDF 编辑操作无效');
}

async function* limitedPdf(request) {
  let received = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    received += chunk.length;
    if (received > maxBytes) {
      request.resume();
      throw new HttpError(413, 'PDF 编辑支持最大 64 MiB 的文件');
    }
    yield chunk;
  }
  if (!received) throw new HttpError(400, 'PDF 内容为空');
}

function runTool(directory, command, operation, signal) {
  const args = [command, 'input.pdf'];
  if (command === 'apply') args.push('edited.pdf');
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, {
      cwd: directory, windowsHide: true, timeout: 60_000, killSignal: 'SIGKILL', signal,
      maxBuffer: 1024 * 1024,
      // Include the font cache in this job's cleanup, even if the helper times out.
      env: { ...process.env, TMPDIR: directory, TMP: directory, TEMP: directory, GOMEMLIMIT: '512MiB' },
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout);
      if (error.code === 'ENOENT') return reject(new HttpError(503, '缺少 PDF 编辑组件，请运行 npm run build:pdf-tool 或重新解压便携包'));
      if (error.killed || signal.aborted) return reject(new HttpError(408, 'PDF 处理已取消或超时'));
      reject(new HttpError(422, stderr.trim().slice(0, 400) || '无法处理此 PDF 文件'));
    });
    // A rejected file can make the helper exit before consuming the operation.
    child.stdin.on('error', () => {});
    child.stdin.end(operation ? JSON.stringify(operation) : undefined);
  });
}

export function createPdfEditHandler() {
  let running = 0;
  return async function editPdf(request, response, command, signal) {
    if (command !== 'inspect' && command !== 'apply') throw new HttpError(400, '未知的 PDF 操作');
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== pdfType) throw new HttpError(415, '需要 PDF 文件');
    if (Number(request.headers['content-length']) > maxBytes) throw new HttpError(413, 'PDF 编辑支持最大 64 MiB 的文件');
    const operation = command === 'apply' ? operationFromHeader(request.headers['x-pdf-operation']) : undefined;
    if (running >= 2) throw new HttpError(429, 'PDF 处理正在进行中，请稍后再试');
    running++;
    let directory;
    try {
      directory = await mkdtemp(path.join(os.tmpdir(), 'crossnote-pdf-'));
      const handle = await open(path.join(directory, 'input.pdf'), 'wx', 0o600);
      try {
        await handle.writeFile(limitedPdf(request), { signal });
      } finally {
        await handle.close();
      }
      const result = await runTool(directory, command, operation, signal);
      response.setHeader('Cache-Control', 'no-store');
      if (command === 'inspect') {
        const { pageCount, watermarkPages } = JSON.parse(result);
        response.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ pageCount, watermarkPages }));
        return;
      }
      const absolutePath = path.join(directory, 'edited.pdf');
      const info = await stat(absolutePath);
      if (info.size > maxBytes) throw new HttpError(413, '生成的 PDF 超过 64 MiB，请缩小原文件后再试');
      await sendFile(request, response, { absolutePath, info }, pdfType, { 'Content-Disposition': 'attachment; filename="edited.pdf"' });
    } finally {
      running--;
      if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  };
}
