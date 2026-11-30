import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { HttpError } from './files.mjs';

export const maxSourceBytes = 8 * 1024 * 1024;
const pendingOperations = new Map();
const revisionOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
const conflict = () => new HttpError(409, '原文件已被修改。请保留草稿并重新载入原文件后再保存。');

export async function withMarkdownFile(file, task) {
  // Hard links are different document paths to the same writable file.
  const key = file.info.ino ? file.info.dev + ':' + file.info.ino : file.absolutePath;
  const pending = (pendingOperations.get(key) ?? Promise.resolve()).catch(() => {}).then(task);
  pendingOperations.set(key, pending);
  try {
    return await pending;
  } finally {
    if (pendingOperations.get(key) === pending) pendingOperations.delete(key);
  }
}

function checkFile(expected, actual) {
  if (!actual.isFile() || expected.dev !== actual.dev || expected.ino !== actual.ino) throw conflict();
}

async function accessSource(file, flags, operation) {
  let handle;
  try {
    handle = await open(file.absolutePath, flags | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    checkFile(file.info, info);
    if (info.size > maxSourceBytes) throw new HttpError(413, 'Markdown 文件超过 8 MiB 编辑上限');
    const bytes = await handle.readFile();
    if (bytes.length > maxSourceBytes) throw new HttpError(413, 'Markdown 文件超过 8 MiB 编辑上限');
    return await operation(bytes, handle, info);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ELOOP') throw conflict();
    if (['EACCES', 'EPERM', 'EROFS'].includes(error.code)) throw new HttpError(403, '没有读写此 Markdown 文件的权限');
    throw error;
  } finally {
    await handle?.close();
  }
}

function decodeSource(bytes) {
  let source;
  try {
    source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new HttpError(415, '仅支持编辑 UTF-8 编码的 Markdown');
  }
  return {
    text: source.replace(/\r\n?/g, '\n'), revision: revisionOf(bytes),
    bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
    newline: source.match(/\r\n|\r|\n/)?.[0] ?? '\n',
  };
}

export async function readMarkdownSource(file) {
  return accessSource(file, constants.O_RDONLY, (bytes) => {
    const { text, revision } = decodeSource(bytes);
    return { text, revision };
  });
}

async function replaceContents(handle, bytes) {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
    if (!bytesWritten) throw new Error('未能写入 Markdown 文件');
    offset += bytesWritten;
  }
  await handle.truncate(bytes.length);
}

export async function saveMarkdownSource(file, text, revision) {
  if (typeof revision !== 'string' || !/^[0-9a-f]{64}$/.test(revision)) throw new HttpError(400, '缺少有效的 Markdown 版本');
  return accessSource(file, constants.O_RDWR, async (original, handle, info) => {
    const current = decodeSource(original);
    const normalized = text.replace(/\r\n?/g, '\n');
    if (current.text === normalized) return { revision: current.revision };
    if (current.revision !== revision) throw conflict();
    const output = Buffer.from((current.bom ? '\ufeff' : '') + normalized.replaceAll('\n', current.newline));
    if (output.length > maxSourceBytes) throw new HttpError(413, 'Markdown 文件超过 8 MiB 编辑上限');
    const latest = await stat(file.absolutePath);
    checkFile(info, latest);
    if (latest.mtimeMs !== info.mtimeMs || latest.size !== info.size) throw conflict();
    try {
      await replaceContents(handle, output);
    } catch (error) {
      try {
        await replaceContents(handle, original);
      } catch {
        throw new HttpError(500, '写入中断，无法完整恢复原文件。请保留编辑器中的草稿。');
      }
      throw error;
    }
    checkFile(info, await stat(file.absolutePath));
    return { revision: revisionOf(output) };
  });
}
