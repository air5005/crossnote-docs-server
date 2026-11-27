import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const directory = process.argv[2];
if (!directory || process.platform !== 'linux') {
  throw new Error('Usage on Linux: node scripts/smoke-linux-service.mjs <portable-directory>');
}

const service = path.resolve(directory, 'crossnote.sh');
const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-service-'));
const first = path.join(temp, 'first docs');
const second = path.join(temp, 'second docs');
const firstMarkdown = path.join(first, 'first.md');
const unopenedMarkdown = path.join(first, 'unopened.md');
const watchLog = path.join(temp, 'crossnote-watcher.log');
const config = path.join(temp, 'test config.yaml');
const env = { ...process.env, CROSSNOTE_STATE_DIR: path.join(temp, 'state') };
const run = promisify(execFile);
let follower;
let followClosed;

function command(args, cwd = temp, environment = env) {
  return run(service, args, { cwd, env: environment, timeout: 55_000 });
}

function address(output) {
  return new URL(output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0]);
}

async function getFiles(url) {
  const response = await fetch(new URL('/api/tree', url), { signal: AbortSignal.timeout(8000) });
  assert.equal(response.status, 200);
  return (await response.json()).entries.map(({ name }) => name);
}

async function configure(directory) {
  // JSON object notation is valid YAML and keeps spaces in the relative directory.
  await writeFile(config, JSON.stringify({ directories: [directory] }), 'utf8');
}

async function waitForWatchScans(minimum) {
  for (let attempt = 0; attempt < 150; attempt++) {
    const events = (await readFile(watchLog, 'utf8')).split('\n');
    assert.ok(!events.includes('scan overlap'), 'Crossnote watcher scans must not overlap');
    const completed = events.filter((event) => event === 'scan complete').length;
    if (completed >= minimum) return completed;
    await sleep(100);
  }
  assert.fail(`Crossnote watcher did not finish ${minimum} scans`);
}

async function waitForPreviewUpdate(response, file, markdown) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      assert.ok(!done, 'preview update stream ended before the file changed');
      pending += value;
      const messages = pending.split('\n\n');
      pending = messages.pop();
      for (const message of messages) {
        if (!message.startsWith('data: ')) continue;
        const event = JSON.parse(message.slice(6));
        if (event.type === 'updateHtml' && event.file === file && event.payload.markdown === markdown) return;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

try {
  await Promise.all([mkdir(first), mkdir(second)]);
  await Promise.all([writeFile(firstMarkdown, '# First'), writeFile(path.join(second, 'second.md'), '# Second')]);
  await writeFile(watchLog, '');
  await configure('first docs');
  const args = ['start', '--config', path.basename(config), '--host', '127.0.0.1', '--port', '0'];
  const preload = path.join(temp, 'delay-crossnote.mjs');
  await writeFile(preload, `import { appendFileSync, promises as fs } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

if (process.argv[1]?.endsWith('/crossnote/bin/crossnote.js')) {
    await sleep(2000);
    const log = ${JSON.stringify(watchLog)};
    const { readdir, readFile } = fs;
    let scansInFlight = 0;
    fs.readdir = async (directory, ...args) => {
      if (directory !== ${JSON.stringify(first)}) return readdir(directory, ...args);
      if (++scansInFlight > 1) appendFileSync(log, 'scan overlap\\n');
      try {
        // A traversal lasting longer than Crossnote's 1 s polling interval.
        await sleep(1400);
        const entries = await readdir(directory, ...args);
        appendFileSync(log, 'scan complete\\n');
        return entries;
      } finally {
        scansInFlight--;
      }
    };
    fs.readFile = (file, ...args) => {
      if (file === ${JSON.stringify(unopenedMarkdown)}) appendFileSync(log, 'unopened read\\n');
      return readFile(file, ...args);
    };
  }`);
  const delayed = { ...env, NODE_OPTIONS: `--import=${pathToFileURL(preload)}` };
  await assert.rejects(command(args, temp, { ...delayed, CROSSNOTE_STARTUP_TIMEOUT_SECONDS: '1' }));
  assert.match((await command(['logs'])).stdout, /Crossnote 启动超时（等待 1 秒/);
  const started = await command(args, temp, { ...delayed, CROSSNOTE_STARTUP_TIMEOUT_SECONDS: '30' });
  const firstUrl = address(started.stdout);
  const initialScans = await waitForWatchScans(1);
  assert.deepEqual(await getFiles(firstUrl), ['first.md'], 'start returns with the server running in the background');
  assert.equal(address((await command(['status'])).stdout).href, firstUrl.href);
  assert.equal(address((await command(args)).stdout).href, firstUrl.href, 'repeat start preserves running instance');
  assert.ok((await command(['logs'])).stdout.includes(first), 'logs include the first service start');

  await writeFile(config, 'directories: "unterminated\n');
  await assert.rejects(command(['reload']));
  assert.deepEqual(await getFiles(firstUrl), ['first.md'], 'invalid reload preserves the running service');

  await waitForWatchScans(initialScans + 2);
  const preview = await fetch(new URL('/view/markdown?path=first.md', firstUrl), { signal: AbortSignal.timeout(8000) });
  assert.equal(preview.status, 200);
  await preview.text();
  const events = await fetch(new URL('/api/events', firstUrl), { signal: AbortSignal.timeout(15_000) });
  assert.equal(events.status, 200);
  const beforeEdits = await waitForWatchScans(1);
  const editedMarkdown = '# First updated by watcher';
  await writeFile(unopenedMarkdown, '# Never opened');
  await writeFile(firstMarkdown, editedMarkdown);
  await waitForPreviewUpdate(events, firstMarkdown, editedMarkdown);
  await waitForWatchScans(beforeEdits + 2);
  assert.ok(!(await readFile(watchLog, 'utf8')).includes('unopened read'), 'watching must not render an unopened file');

  follower = spawn(service, ['logs', '-f'], { cwd: temp, env, stdio: ['ignore', 'pipe', 'ignore'] });
  followClosed = once(follower, 'close');
  let followed = '';
  follower.stdout.setEncoding('utf8');
  follower.stdout.on('data', (chunk) => { followed = (followed + chunk).slice(-20_000); });
  await configure('second docs');
  const reloaded = await command(['reload'], first);
  const nextUrl = address(reloaded.stdout);
  assert.deepEqual(await getFiles(nextUrl), ['second.md'], 'reload applies edited YAML and uses original working directory');
  for (let attempt = 0; attempt < 50 && !followed.includes(second); attempt++) await sleep(100);
  assert.ok(followed.includes(second), 'logs -f shows new output on reload');
  follower.kill('SIGINT');
  await followClosed;
  assert.deepEqual(await getFiles(nextUrl), ['second.md'], 'exiting log follow leaves the service running');

  await command(['stop']);
  await command(['stop']);
  await assert.rejects(command(['status']), { code: 1 });
  await assert.rejects(fetch(nextUrl, { signal: AbortSignal.timeout(2000) }));
  console.log('Linux background start, status, safe YAML reload, watcher, live preview, live logs, and stop passed.');
} finally {
  if (follower && follower.exitCode === null && follower.signalCode === null) follower.kill('SIGTERM');
  if (followClosed) await followClosed.catch(() => {});
  await command(['stop']).catch(() => {});
  await rm(temp, { recursive: true, force: true });
}
