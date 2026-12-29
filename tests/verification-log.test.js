import test from 'node:test';
import assert from 'node:assert/strict';
import { createVerificationLogRecorder } from '../src/storage/verification-log.js';

test('本地保存核对日志记录恢复、合并重复，且不传入聊天标识原文或正文', async () => {
  const rows = [];
  const log = createVerificationLogRecorder({ getStorageMode: () => 'indexeddb',
    send: async () => { throw new Error('本地模式不应访问服务器'); }, local: row => rows.push(row), now: () => 1000 });
  const chatKey = 'SYNTHETIC_PRIVATE_NAME';
  for (let i = 0; i < 40; i++) log.record({ chatKey, stage: 'verify-file-unavailable', count: i, detail: 'SYNTHETIC_PRIVATE_CONTENT' });
  log.record({ chatKey, stage: 'verify-recovered' });
  await log.idle();
  assert.deepEqual(rows.map(row => row.stage), ['verify-file-unavailable', 'verify-recovered']);
  assert.match(rows[0].chatRef, /^[a-f0-9]{16}$/);
  assert.doesNotMatch(JSON.stringify(rows), /SYNTHETIC_PRIVATE/);
  for (let i = 0; i < 24; i++) {
    log.record({ chatKey: 'other-' + i, stage: 'verify-old-pending', count: 1 });
    await log.idle();
  }
  assert.equal(rows.length, 8);
});
