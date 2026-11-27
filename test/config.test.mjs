import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { loadConfig, resolveSettings, writeConfig } from '../src/config.mjs';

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
