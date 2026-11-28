import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';

const prefix = 'dpapi:v1:';
const maxPasswordBytes = 16_384;

function passwordError(protect) {
  return Object.assign(new Error(protect
    ? 'Windows 无法加密保存 SSH 密码，请检查当前账户的用户配置。'
    : '当前 Windows 账户无法解密此节点的 SSH 密码，请重新输入后连接。'), {
    code: protect ? 'REMOTE_PASSWORD_ENCRYPT' : 'REMOTE_PASSWORD_DECRYPT',
  });
}

function transform(input, profile, protect) {
  const { id, host, port, username, fingerprint } = profile;
  if (process.platform !== 'win32' || ![id, host, username, fingerprint].every(Boolean) || !Number.isInteger(port)) {
    throw passwordError(protect);
  }
  const entropy = createHash('sha256').update(JSON.stringify([prefix, id, host, port, username, fingerprint])).digest('base64');
  const executable = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Only the operation and a fixed-size hash enter the command. Use binary pipes for both payloads.
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Security
    $stream = [IO.MemoryStream]::new()
    try {
      [Console]::OpenStandardInput().CopyTo($stream)
      $bytes = $stream.ToArray()
      $result = [Security.Cryptography.ProtectedData]::${protect ? 'Protect' : 'Unprotect'}(
        $bytes, [Convert]::FromBase64String('${entropy}'), [Security.Cryptography.DataProtectionScope]::CurrentUser)
      [Console]::OpenStandardOutput().Write($result, 0, $result.Length)
    } catch {
      exit 1
    } finally {
      if ($bytes) { [Array]::Clear($bytes, 0, $bytes.Length) }
      if ($result) { [Array]::Clear($result, 0, $result.Length) }
      [Array]::Clear($stream.GetBuffer(), 0, [int]$stream.Length)
      $stream.Dispose()
    }`;
  return new Promise((resolve, reject) => {
    const child = execFile(executable, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, encoding: 'buffer', timeout: 15_000, maxBuffer: 64 * 1024 }, (error, output) => {
        if (error || !output.length) reject(passwordError(protect));
        else resolve(output);
      });
    child.stdin.on('error', () => reject(passwordError(protect)));
    child.stdin.end(input);
  });
}

export async function protectPassword(password, profile) {
  if (!Buffer.isBuffer(password) || !password.length || password.length > maxPasswordBytes) throw passwordError(true);
  const encrypted = await transform(password, profile, true);
  return prefix + encrypted.toString('base64');
}

export async function unprotectPassword(value, profile) {
  if (typeof value !== 'string' || !value.startsWith(prefix) || value.length > 64 * 1024) throw passwordError(false);
  const encoded = value.slice(prefix.length);
  const blob = Buffer.from(encoded, 'base64');
  if (!blob.length || blob.toString('base64') !== encoded) throw passwordError(false);
  const password = await transform(blob, profile, false);
  if (password.length > maxPasswordBytes) {
    password.fill(0);
    throw passwordError(false);
  }
  return password;
}
