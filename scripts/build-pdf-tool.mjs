import { spawnSync } from 'node:child_process';
import { chmod, copyFile, cp, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const source = fileURLToPath(new URL('../pdf-tool/', import.meta.url));
const runtime = fileURLToPath(new URL('../runtime/pdf-tool/', import.meta.url));
const platforms = ['windows-x64', 'linux-x64', 'linux-arm64', 'macos-x64', 'macos-arm64'];
const hostOS = { win32: 'windows', linux: 'linux', darwin: 'macos' };

export async function buildPdfTools(output = runtime, all = false) {
  const host = `${hostOS[process.platform]}-${process.arch}`;
  if (!all && !platforms.includes(host)) throw new Error(`不支持在此平台构建 PDF 编辑工具：${process.platform}-${process.arch}`);
  for (const platform of all ? platforms : [host]) {
    const [os, arch] = platform.split('-');
    const directory = path.resolve(output, platform);
    const filename = path.join(directory, os === 'windows' ? 'crossnote-pdf.exe' : 'crossnote-pdf');
    await mkdir(directory, { recursive: true });
    const result = spawnSync('go', ['build', '-mod=readonly', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', filename, '.'], {
      cwd: source, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, CGO_ENABLED: '0', GOOS: os === 'macos' ? 'darwin' : os, GOARCH: arch === 'x64' ? 'amd64' : arch },
    });
    if (result.error?.code === 'ENOENT') throw new Error('请安装 Go 并检查 pdf-tool 源码目录，再构建 PDF 编辑工具。');
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('无法构建 PDF 编辑工具 ' + platform);
    if (os !== 'windows') await chmod(filename, 0o755);
  }
  await copyFile(path.join(source, 'NOTICE.txt'), path.join(output, 'NOTICE.txt'));
  await cp(path.join(source, 'licenses'), path.join(output, 'licenses'), { recursive: true });
  await cp(path.join(source, 'fonts'), path.join(output, 'fonts'), { recursive: true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: {
      all: { type: 'boolean' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
      console.log('用法：node scripts/build-pdf-tool.mjs [--all] [--out 目录]');
    } else {
      const output = path.resolve(values.out ?? runtime);
      await buildPdfTools(output, values.all);
      console.log(output);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
