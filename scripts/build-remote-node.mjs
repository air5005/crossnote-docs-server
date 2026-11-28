import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const source = fileURLToPath(new URL('../remote-node/', import.meta.url));
const targets = [
  ['linux-x64', 'linux', 'amd64'],
  ['linux-arm64', 'linux', 'arm64'],
  ['macos-x64', 'darwin', 'amd64'],
  ['macos-arm64', 'darwin', 'arm64'],
];

export async function buildRemoteNodes(output) {
  for (const [target, GOOS, GOARCH] of targets) {
    const directory = path.resolve(output, target);
    await mkdir(directory, { recursive: true });
    const result = spawnSync('go', [
      'build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w',
      '-o', path.join(directory, 'crossnote-node'), '.',
    ], {
      cwd: source,
      env: { ...process.env, CGO_ENABLED: '0', GOOS, GOARCH },
      stdio: 'inherit',
      windowsHide: true,
    });
    if (result.error?.code === 'ENOENT') throw new Error('构建远程节点需要安装 Go 1.25 或更高版本。');
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('无法构建远程节点 ' + target);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const output = fileURLToPath(new URL('../dist/remote-node/', import.meta.url));
    await buildRemoteNodes(output);
    console.log(output);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
