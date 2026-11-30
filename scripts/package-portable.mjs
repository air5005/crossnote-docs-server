import { spawnSync } from 'node:child_process';
import { cp, copyFile, chmod, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildRemoteNodes } from './build-remote-node.mjs';
import { buildPdfTools } from './build-pdf-tool.mjs';

const project = await realpath(fileURLToPath(new URL('..', import.meta.url)));
const usage = '用法：node scripts/package-portable.mjs [--out 目录] [--node-license 文件]';
const { values } = parseArgs({
  options: {
    out: { type: 'string' },
    'node-license': { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

function within(directory, target) {
  const relative = path.relative(directory, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

async function nodeLicense(executable) {
  const bin = path.dirname(executable);
  const candidates = values['node-license']
    ? [path.resolve(values['node-license'])]
    : [path.join(bin, 'LICENSE'), path.join(bin, '..', 'LICENSE')];
  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('找不到随 Node.js 分发的 LICENSE 文件，请用 --node-license 指定。');
}

async function checkDependencyLinks(directory, dependencies) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const source = path.join(directory, entry.name);
    if (!packageDependency(source, dependencies)) continue;
    if (entry.isSymbolicLink()) {
      const target = await readlink(source);
      if (path.isAbsolute(target) || !within(dependencies, path.resolve(directory, target)) ||
          !within(dependencies, await realpath(source))) {
        throw new Error(`依赖中的链接无法随便携包分发：${source}`);
      }
    } else if (entry.isDirectory()) {
      await checkDependencyLinks(source, dependencies);
    } else if (!entry.isFile()) {
      throw new Error(`便携包不支持的依赖文件类型：${source}`);
    }
  }
}

function packageDependency(source, dependencies) {
  // The offline OCR uses int8 language data and the two self-contained LSTM
  // engines. Other model/engine builds in these packages duplicate tens of MB.
  const name = path.relative(dependencies, source).split(path.sep).join('/');
  if (/^@tesseract\.js-data\/(?:chi_sim|eng)\/4\.0\.0(?:\/|$)/.test(name)) return false;
  if (/^tesseract\.js-core\/tesseract-core[.-]/.test(name)
      && !/^tesseract\.js-core\/tesseract-core-(?:simd-)?lstm\.wasm\.js$/.test(name)) return false;
  return source !== path.join(dependencies, '.package-lock.json') &&
    source !== path.join(dependencies, '.bin') && path.basename(source) !== '.git';
}

function buildWindowsLauncher(staging) {
  const windowsDirectory = process.env.WINDIR || process.env.SystemRoot;
  if (!windowsDirectory) throw new Error('找不到 Windows 系统目录，无法编译启动程序。');
  const compiler = path.join(windowsDirectory, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const result = spawnSync(compiler, [
    '/nologo', '/utf8output', '/codepage:65001', '/target:winexe', '/platform:x64', '/optimize+',
    '/reference:System.Windows.Forms.dll',
    `/win32icon:${path.join(staging, 'windows', 'CrossnoteDocs.ico')}`,
    `/out:${path.join(staging, 'CrossnoteDocs.exe')}`,
    path.join(staging, 'windows', 'Launcher.cs'),
  ], { encoding: 'utf8', shell: false, windowsHide: true });
  if (result.error) throw new Error(`无法启动 .NET Framework C# 编译器 ${compiler}：${result.error.message}`);
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr].map((output) => output?.trim()).filter(Boolean).join('\n');
    throw new Error(`无法编译 CrossnoteDocs.exe（${result.status ?? result.signal}）${details ? `：\n${details}` : '。'}`);
  }
}

async function build() {
  if (values.help) {
    console.log(usage);
    return;
  }
  const { platform, arch } = process;
  const platformNames = { win32: 'windows', linux: 'linux', darwin: 'macos' };
  if (!Object.hasOwn(platformNames, platform) || (arch !== 'x64' && !(platform === 'darwin' && arch === 'arm64'))) {
    throw new Error('请在 Windows x64、Linux x64 或 macOS（x64、arm64）上分别打包对应的便携版。');
  }
  if (Number(process.versions.node.split('.')[0]) < 22) throw new Error('需要 Node.js 22 或更高版本。');

  const windows = platform === 'win32';
  const linux = platform === 'linux';
  const manifestFile = path.join(project, 'package.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  const dependencies = path.join(project, 'node_modules');
  const requireFromProject = createRequire(manifestFile);
  for (const specifier of ['crossnote/cli', 'docx-preview', 'exceljs/dist/exceljs.min.js', 'jszip/dist/jszip.min.js', 'markdown-it', 'pdfjs-dist/build/pdf.min.mjs', 'pdfjs-dist/build/pdf.worker.min.mjs', '@embedpdf/pdfium/pdfium.wasm', '@xterm/xterm', '@xterm/addon-fit', 'ws', 'ssh2', 'yaml']) {
    let resolved;
    try {
      resolved = await realpath(requireFromProject.resolve(specifier));
    } catch {
      throw new Error(`未安装生产依赖 ${specifier}，请在打包机运行 npm install --omit=dev。`);
    }
    if (!within(dependencies, resolved)) throw new Error(`请在项目内安装生产依赖：${specifier}`);
  }
  await checkDependencyLinks(dependencies, dependencies);

  const executable = await realpath(process.execPath);
  const license = await nodeLicense(executable);
  const name = `${manifest.name}-${manifest.version}-${platformNames[platform]}-${arch}`;
  const requested = path.resolve(values.out ?? path.join(project, 'dist', name));
  const appFiles = ['src', 'public', 'examples', 'package.json', 'README.md', 'config.example.yaml'];
  appFiles.push(path.join('scripts', 'patch-crossnote.mjs'));
  if (windows) appFiles.push('windows');
  if (linux) appFiles.push('crossnote.sh', path.join('scripts', 'linux-service.mjs'));
  const sourceDirectories = [dependencies, ...appFiles.map((entry) => path.join(project, entry))];
  function checkOutput(candidate) {
    if (within(candidate, project) || sourceDirectories.some((source) => within(source, candidate))) {
      throw new Error('输出目录必须与项目源码、依赖目录分开。');
    }
  }
  checkOutput(requested);
  await mkdir(path.dirname(requested), { recursive: true });
  const parent = await realpath(path.dirname(requested));
  const output = path.join(parent, path.basename(requested));
  checkOutput(output);
  await mkdir(output);

  let staging;
  try {
    staging = await mkdtemp(path.join(parent, '.crossnote-portable-'));
    const runtime = path.join(staging, 'runtime');
    await mkdir(runtime);
    const bundledNode = path.join(runtime, windows ? 'node.exe' : 'node');
    await copyFile(executable, bundledNode);
    await copyFile(license, path.join(runtime, 'LICENSE'));
    if (!windows) await chmod(bundledNode, 0o755);
    for (const entry of appFiles) {
      await cp(path.join(project, entry), path.join(staging, entry), {
        recursive: true,
        filter: (source) => path.basename(source) !== '.git',
      });
    }
    await buildPdfTools(path.join(runtime, 'pdf-tool'));
    if (windows) {
      buildWindowsLauncher(staging);
      await buildRemoteNodes(path.join(runtime, 'remote-node'));
    } else {
      const launcher = path.join(staging, 'start.sh');
      await copyFile(path.join(project, 'scripts', 'start-portable.sh'), launcher);
      await chmod(launcher, 0o755);
      if (linux) await chmod(path.join(staging, 'crossnote.sh'), 0o755);
    }
    await cp(dependencies, path.join(staging, 'node_modules'), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (source) => packageDependency(source, dependencies),
    });

    for (const name of await readdir(staging)) {
      const source = path.join(staging, name);
      const destination = path.join(output, name);
      try {
        await rename(source, destination);
      } catch (error) {
        // Windows can temporarily deny a directory rename while its freshly
        // copied files are open for scanning. The reserved destination is empty.
        if (!windows || !['EPERM', 'EBUSY'].includes(error.code)) throw error;
        await cp(source, destination, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
      }
    }
  } catch (error) {
    // mkdir above reserves a new directory. Never remove an existing output.
    await rm(output, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    throw error;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }

  console.log(output);
}

try {
  await build();
} catch (error) {
  console.error(error.code === 'EEXIST' ? `输出目录已存在，请选择另一个目录：${error.path}` : error.message);
  process.exitCode = 1;
}
