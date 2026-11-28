import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';

const directory = process.argv[2];
if (!directory) throw new Error('Usage: node scripts/smoke-portable.mjs <portable-directory>');
const root = path.resolve(directory);
const windows = process.platform === 'win32';
if (windows) {
  const launcher = await readFile(path.join(root, 'CrossnoteDocs.exe'));
  const peOffset = launcher.readUInt32LE(0x3c);
  assert.equal(launcher.readUInt32LE(peOffset), 0x4550, 'Windows launcher must be a PE executable');
  assert.equal(launcher.readUInt16LE(peOffset + 92), 2, 'Launcher must use the Windows GUI subsystem');
}
const executable = path.join(root, windows ? 'runtime/node.exe' : 'start.sh');
const args = windows ? ['src/index.mjs', 'examples', '--port', '0'] : ['examples', '--port', '0'];
const environment = { ...process.env, CROSSNOTE_MANAGER_STDIN: '1' };
delete environment.NODE_PATH;
delete environment.NODE_OPTIONS;
const service = spawn(executable, args, { cwd: root, env: environment, windowsHide: true });
let stderr = '';
service.stderr.setEncoding('utf8');
service.stderr.on('data', (part) => { stderr = (stderr + part).slice(-6000); });
service.stdin.on('error', () => {});
const exited = once(service, 'close');
const output = createInterface({ input: service.stdout });
const timeout = setTimeout(() => service.kill(), 45_000);

try {
  const ready = (async () => {
    for await (const line of output) {
      if (!line.startsWith('{"event":"listening",')) continue;
      return JSON.parse(line).url;
    }
    throw new Error(stderr || 'Packaged service exited before listening');
  })();
  const url = await Promise.race([ready, exited.then(([code]) => {
    throw new Error(stderr || `Packaged service exited (${code})`);
  })]);
  const address = (route) => new URL(route, url);
  const tree = await fetch(address('/api/tree'), { signal: AbortSignal.timeout(10_000) });
  assert.equal(tree.status, 200);
  const { entries } = await tree.json();
  const note = entries.find((entry) => entry.type === 'markdown');
  assert.ok(note, 'Packaged examples include a Markdown file');
  const preview = await fetch(address(`/view/markdown?${new URLSearchParams({ path: note.path })}`), {
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /crossnote-data/);
  const vendor = await fetch(address('/vendor/docx-preview.js'), { signal: AbortSignal.timeout(10_000) });
  assert.equal(vendor.status, 200);
  await vendor.body.cancel();
  const excel = await fetch(address('/vendor/exceljs.js'), { signal: AbortSignal.timeout(10_000) });
  assert.equal(excel.status, 200);
  await excel.body.cancel();
  console.log('Bundled Node, Crossnote Markdown preview, example tree, and Word/Excel runtime assets passed.');
} finally {
  service.stdin.end();
  try {
    const [code] = await exited;
    assert.equal(code, 0, stderr || 'Packaged service did not exit cleanly');
  } finally {
    clearTimeout(timeout);
    output.close();
  }
}
