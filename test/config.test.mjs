import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig, readRemoteNodes, resolveSettings, updateRemoteNodes, writeConfig } from '../src/config.mjs';

test('loads YAML relative to the config and appends distinct CLI roots', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-config-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const docs = path.join(temp, '文档库');
  const extra = path.join(temp, "Bob's manuals");
  await Promise.all([mkdir(docs), mkdir(extra)]);
  const file = path.join(temp, 'settings.yaml');
  await writeFile(file, '# custom settings\nhost: 0.0.0.0\nport: 8080\ndirectories:\n  - ./文档库\n');

  const config = await loadConfig(file);
  assert.deepEqual(config, { host: '0.0.0.0', port: 8080, directories: [docs] });
  assert.deepEqual(await resolveSettings({ config: file, host: '::1', port: '0' }, [docs, extra]), {
    host: '::1', port: 0, directories: [await realpath(docs), await realpath(extra)],
  });

  await writeConfig(file, { ...config, directories: [extra, docs] });
  assert.match(await readFile(file, 'utf8'), /# custom settings/);
  assert.deepEqual((await loadConfig(file)).directories, [extra, docs]);
  const fresh = path.join(temp, '新配置', 'config.yaml');
  await writeConfig(fresh, { directories: [docs] });
  assert.deepEqual(await loadConfig(fresh), { host: '127.0.0.1', port: 8080, directories: [docs] });

  const invalid = path.join(temp, 'invalid.yaml');
  await writeFile(invalid, 'directories: ./文档库\n');
  await assert.rejects(loadConfig(invalid), /directories/);
  await assert.rejects(resolveSettings({ config: file, port: '65536' }, []), /port/);
  await assert.rejects(resolveSettings({ config: file }, [path.join(temp, 'missing')]), /missing/);
});

test('updates only the chosen YAML section and refuses malformed or non-list remote nodes', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-sections-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'settings.yaml');
  assert.equal(await readRemoteNodes(file), undefined);
  const text = '# custom heading\nport: 8000 # local port\nextra: value # keep me\ndirectories: [.]\n';
  await writeFile(file, text);
  const nodes = [{ id: 'one', passwordEncrypted: 'opaque' }];
  assert.deepEqual(await updateRemoteNodes(file, (current) => current ?? nodes), nodes);
  await writeConfig(file, { port: 8321, directories: [temp] });
  assert.deepEqual(await readRemoteNodes(file), nodes);
  assert.equal((await loadConfig(file)).remoteNodes, undefined);
  const combined = await readFile(file, 'utf8');
  assert.match(combined, /# custom heading/);
  assert.match(combined, /8321 # local port/);
  assert.match(combined, /extra: value # keep me/);
  assert.deepEqual(await updateRemoteNodes(file, () => undefined), nodes);
  assert.equal(await readFile(file, 'utf8'), combined);
  await writeFile(file, 'remoteNodes: # selected nodes\n  - id: one # saved node\n    passwordEncrypted: opaque\n');
  await updateRemoteNodes(file, (current) => [...current, { id: 'two' }]);
  const annotated = await readFile(file, 'utf8');
  assert.match(annotated, /# selected nodes/);
  assert.match(annotated, /# saved node/);
  await updateRemoteNodes(file, (current) => { current.pop(); return current; });
  assert.deepEqual(await readRemoteNodes(file), nodes);
  await updateRemoteNodes(file, () => []);
  assert.deepEqual(await readRemoteNodes(file), []);
  for (const bad of ['remoteNodes: value\n', 'remoteNodes: [ private-fixture-value\n']) {
    await writeFile(file, bad);
    await assert.rejects(updateRemoteNodes(file, () => []), (err) => !err.message.includes('private-fixture-value'));
    assert.equal(await readFile(file, 'utf8'), bad);
  }
});

test('serializes writers from independent processes and recovers after an owner exits', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-config-writers-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'settings.yaml');
  const run = promisify(execFile);
  const program = `
    import { updateRemoteNodes, writeConfig } from ${JSON.stringify(new URL('../src/config.mjs', import.meta.url).href)};
    import { setTimeout } from 'node:timers/promises';
    const [file, id] = process.argv.slice(1);
    if (id === 'local') await writeConfig(file, { port: 9142 });
    else await updateRemoteNodes(file, async (rows) => {
      if (id === 'exit') process.exit(63);
      await setTimeout(75);
      return [...(rows ?? []), { id }];
    });
  `;
  const writer = (id) => run(process.execPath, ['--input-type=module', '-e', program, file, id], { windowsHide: true });
  await assert.rejects(writer('exit'), { code: 63 });
  await Promise.all(['a', 'b', 'c', 'local'].map(writer));
  assert.equal((await loadConfig(file)).port, 9142);
  assert.deepEqual((await readRemoteNodes(file)).map((row) => row.id).sort(), ['a', 'b', 'c']);
});

test('writes through a selected configuration symlink without replacing it', async (t) => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'crossnote-config-link-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const target = path.join(temp, 'existing.yaml');
  const selected = path.join(temp, 'selected.yaml');
  await writeFile(target, 'host: 127.0.0.1\n');
  try {
    await symlink(target, selected, 'file');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('Creating symlinks requires a Windows privilege');
    throw error;
  }
  await updateRemoteNodes(selected, () => [{ id: 'one' }]);
  assert.deepEqual(await readRemoteNodes(target), [{ id: 'one' }]);
  await writeConfig(selected, { port: 9312 });
  assert.equal((await loadConfig(target)).port, 9312);
  assert.equal((await lstat(selected)).isSymbolicLink(), true);
});
