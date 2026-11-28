import assert from 'node:assert/strict';
import test from 'node:test';
import { protectPassword, unprotectPassword } from '../src/remote-password.mjs';

test('Windows protects SSH passwords for the selected account and pinned node', { skip: process.platform !== 'win32' }, async () => {
  const profile = { id: 'node-a', host: '127.0.0.1', port: 22, username: 'reader', fingerprint: 'pin-a' };
  const password = Buffer.from(' 测试 $ " \\ & \r\n');
  const encrypted = await protectPassword(password, profile);
  assert.match(encrypted, /^dpapi:v1:[A-Za-z0-9+/]+=*$/);
  assert.ok(!encrypted.includes(password.toString('base64')));
  assert.deepEqual(await unprotectPassword(encrypted, { ...profile, name: 'Renamed', roots: [] }), password);
  await assert.rejects(unprotectPassword(encrypted, { ...profile, username: 'another-reader' }), { code: 'REMOTE_PASSWORD_DECRYPT' });
  await assert.rejects(unprotectPassword(encrypted, { ...profile, fingerprint: 'pin-b' }), { code: 'REMOTE_PASSWORD_DECRYPT' });
});
