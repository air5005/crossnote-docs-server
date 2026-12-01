import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const directory = process.argv[2];
if (!directory) throw new Error('Usage: node scripts/smoke-portable.mjs <portable-directory>');
const root = path.resolve(directory);
const windows = process.platform === 'win32';
const executable = path.join(root, windows ? 'runtime/node.exe' : 'start.sh');
const args = windows ? ['src/index.mjs', 'examples', '--port', '0'] : ['examples', '--port', '0'];
const mountId = randomUUID();
const configPath = path.join(tmpdir(), `crossnote-portable-${mountId}.yaml`);
if (windows) {
  const launcher = await readFile(path.join(root, 'CrossnoteDocs.exe'));
  const peOffset = launcher.readUInt32LE(0x3c);
  assert.equal(launcher.readUInt32LE(peOffset), 0x4550, 'Windows launcher must be a PE executable');
  assert.equal(launcher.readUInt16LE(peOffset + 92), 2, 'Launcher must use the Windows GUI subsystem');
  for (const [platform, machine] of Object.entries({
    'linux-x64': 62, 'linux-arm64': 183, 'macos-x64': 0x01000007, 'macos-arm64': 0x0100000c,
  })) {
    const file = path.join(root, 'runtime', 'remote-node', platform, 'crossnote-node');
    const binary = await readFile(file);
    assert.ok(binary.length >= 64 && binary.length <= 64 * 1024 * 1024, `Invalid helper size: ${file}`);
    if (platform.startsWith('linux-')) {
      assert.equal(binary.subarray(0, 6).toString('hex'), '7f454c460201', file);
      assert.equal(binary.readUInt16LE(18), machine, file);
    } else {
      assert.equal(binary.readUInt32LE(0), 0xfeedfacf, file);
      assert.equal(binary.readUInt32LE(4), machine, file);
    }
  }
  for (const file of ['windows/remote-manager.ps1', 'windows/config-cli.mjs',
    'public/ssh-terminal.html', 'public/ssh-terminal.mjs', 'public/ssh-authorize.html', 'public/ssh-authorize.mjs',
    'config.example.yaml', 'README.md']) {
    assert.ok((await stat(path.join(root, file))).size > 0, `Windows package is missing ${file}`);
  }
  // Start the managed service with a saved, disconnected node. It needs no SSH server.
  const profile = {
    id: randomUUID(), name: 'Smoke node', host: '192.0.2.1', port: 22, username: 'reader',
    fingerprint: 'SHA256:' + 'A'.repeat(43), roots: [{ id: mountId, path: '/docs' }],
  };
  await writeFile(configPath, JSON.stringify({ remoteNodes: [profile] }), { flag: 'wx' });
  args.push('--config', configPath);
}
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
const timeout = setTimeout(() => service.kill(), 90_000);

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
  const { entries, roots } = await tree.json();
  if (windows) {
    const remote = roots.find((entry) => entry.id === 'remote:' + mountId);
    assert.ok(remote?.remote, 'Packaged Windows manager must load remote mounts from its YAML');
    assert.equal(remote.host, '192.0.2.1');
    assert.equal(remote.online, false);
    const catalog = await (await fetch(address('/api/ssh-terminals'))).json();
    assert.equal(catalog.nodes.length, 1);
    assert.equal(catalog.nodes[0].name, 'Smoke node');
    const frame = await fetch(new URL('/?node=' + catalog.nodes[0].id, catalog.origin));
    assert.equal(frame.status, 200);
    await frame.body.cancel();
  }
  const note = entries.find((entry) => entry.type === 'markdown');
  assert.ok(note, 'Packaged examples include a Markdown file');
  const preview = await fetch(address(`/view/markdown?${new URLSearchParams({ path: note.path })}`), {
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /crossnote-data/);
  const markdown = address('/api/markdown?' + new URLSearchParams({ path: note.path }));
  const source = await fetch(markdown, { signal: AbortSignal.timeout(10_000) });
  assert.equal(source.status, 200);
  const { revision } = await source.json();
  assert.match(revision, /^[0-9a-f]{64}$/);
  const draftText = '## Portable draft\n\n**Not yet saved**';
  const draft = await fetch(markdown, {
    method: 'POST',
    headers: { Origin: markdown.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ command: 'previewDraft', text: draftText }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(draft.status, 200, 'Packaged Crossnote must render an unsaved draft');
  assert.match((await draft.json()).html, /<strong>Not yet saved<\/strong>/);
  const afterPreview = await fetch(markdown, { signal: AbortSignal.timeout(10_000) });
  assert.equal((await afterPreview.json()).revision, revision, 'Preview must leave the example file intact');
  const vendor = await fetch(address('/vendor/docx-preview.js'), { signal: AbortSignal.timeout(10_000) });
  assert.equal(vendor.status, 200);
  await vendor.body.cancel();
  const excel = await fetch(address('/vendor/exceljs.js'), { signal: AbortSignal.timeout(10_000) });
  assert.equal(excel.status, 200);
  await excel.body.cancel();
  const pdfWorker = await fetch(address('/vendor/pdf.worker.mjs'), { signal: AbortSignal.timeout(10_000) });
  assert.equal(pdfWorker.status, 200);
  await pdfWorker.body.cancel();
  for (const asset of ['/pdf-body-worker.mjs', '/pdf-body-engine.mjs', '/vendor/pdfium.wasm',
    '/vendor/pdf-body-font.ttf', '/vendor/ocr/recognize.mjs', '/vendor/ocr/chi_sim.traineddata.gz',
    '/vendor/ocr/eng.traineddata.gz', '/vendor/ocr/tesseract-core-lstm.wasm.js']) {
    const response = await fetch(address(asset), { method: 'HEAD', signal: AbortSignal.timeout(10_000) });
    assert.equal(response.status, 200, 'Missing packaged PDF editing asset ' + asset);
  }
  const pdf = await readFile(new URL('./fixtures/two-pages.pdf', import.meta.url));
  const mark = { type: 'watermark', pages: '2', text: '内部资料', position: 'center', fontSize: 24, angle: 35, opacity: 0.35 };
  const marked = await fetch(address('/api/pdf/edit?command=apply'), {
    method: 'POST', body: pdf, headers: {
      Origin: url, 'Content-Type': 'application/pdf', 'X-Pdf-Operation': encodeURIComponent(JSON.stringify(mark)),
    }, signal: AbortSignal.timeout(30_000),
  });
  assert.equal(marked.status, 200, 'Packaged PDF editor must apply a Chinese watermark');
  const inspected = await fetch(address('/api/pdf/edit?command=inspect'), {
    method: 'POST', body: await marked.arrayBuffer(), headers: { Origin: url, 'Content-Type': 'application/pdf' },
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(inspected.status, 200);
  assert.deepEqual(await inspected.json(), { pageCount: 2, watermarkPages: [2] });
  console.log('Bundled Node, Markdown previews, PDF watermark round trip, and Word/Excel assets passed.');
} finally {
  service.stdin.end();
  try {
    const [code] = await exited;
    assert.equal(code, 0, stderr || 'Packaged service did not exit cleanly');
  } finally {
    clearTimeout(timeout);
    output.close();
    if (windows) await rm(configPath, { force: true });
  }
}
