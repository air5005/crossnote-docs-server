import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const bundle = require.resolve('crossnote/cli');
const manifest = path.resolve(path.dirname(bundle), '../../package.json');
const { version } = JSON.parse(await readFile(manifest, 'utf8'));
if (version !== '0.9.44') {
  throw new Error(`需要为 Crossnote ${version} 重新验证文件监听补丁。`);
}

function replaceLine(source, pattern, lines) {
  if (source.includes(lines[0])) return source;
  if ([...source.matchAll(pattern)].length !== 1) {
    throw new Error(`未在 Crossnote ${version} 中找到唯一的补丁位置：${lines[0]}`);
  }
  return source.replace(pattern, (_, indent) => lines.map((line) => indent + line).join('\n'));
}

// Crossnote 0.9.44 bundles both functions into its CLI and exposes no watcher options.
const original = await readFile(bundle, 'utf8');
const serialized = replaceLine(original,
  /^([ \t]*)this\.pollTimer = setInterval\(\(\) => void this\.poll\(\), this\.pollIntervalMs\);\r?$/gm, [
    '// Wait for the previous directory scan before starting another one.',
    'let polling = false;',
    'this.pollTimer = setInterval(async () => {',
    '  if (polling) return;',
    '  polling = true;',
    '  try {',
    '    await this.poll();',
    '  } catch (error) {',
    '    console.error("crossnote serve: directory scan failed:", this.rootDirectory, error);',
    '  } finally {',
    '    polling = false;',
    '  }',
    '}, this.pollIntervalMs);',
  ]);
const patched = replaceLine(serialized, /^([ \t]*)void renderFile\(change\.absolutePath\);\r?$/gm, [
  '// A file without a preview does not need a Markdown engine in the cache.',
  'if (sse.clientCount === 0) return;',
  'const notebook = notebookForFile(change.absolutePath);',
  'if (notebook && Object.hasOwn(notebook.getNoteMarkdownEngines(), notebook.resolveNoteRelativePath(change.absolutePath))) {',
  '  void renderFile(change.absolutePath);',
  '}',
]);

if (patched !== original) {
  const temporary = `${bundle}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, patched, { flag: 'wx', mode: (await stat(bundle)).mode & 0o777 });
    await rename(temporary, bundle);
  } finally {
    await rm(temporary, { force: true });
  }
}

console.log(`Crossnote ${version} 大目录监听补丁已就绪。`);
