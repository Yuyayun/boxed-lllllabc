import test from 'node:test';
import assert from 'node:assert/strict';
import { createPendingObserver, confirmedJournalRecords } from '../src/backup/pending-journal.js';
import { protectPendingRecord } from '../src/backup/pending-protection.js';
import { nativeChatHash } from '../src/backup/native-content.js';
import { comparePendingWithBackend } from '../src/verifier/compare.js';

const key = 'synthetic-prefix', integrity = 'synthetic-file';
function fixture() {
  const current = { ok: true, chat: Array.from({ length: 411 }, (_, id) => ({ mes: 'floor ' + id })), identity: { chatKey: key, meta: { chatIntegrity: integrity } } };
  const observer = createPendingObserver({ readCurrent: () => current });
  observer.reset();
  const records = [];
  const capture = eventName => records.push(...observer.capture({ eventName, args: [] }).records.map(row =>
    protectPendingRecord(row, { historicalBackupEnabled: true, recentBackupEnabled: true }, current.chat.length)));
  return { chat: current.chat, records, capture };
}
function generate({ chat, capture }) {
  chat.push({ mes: 'beginning A' }); capture('message_received');
  chat.push({ mes: 'beginning B' }); capture('message_received');
  chat[411].mes = 'end A'; chat[412].mes = 'end B'; capture('message_updated');
  for (let i = 0; i < 38; i++) chat.push({ mes: 'later ' + i });
}

test('同一文件的完整短段核对覆盖生成中间状态，历史副本按当前整份文件定位', () => {
  const f = fixture(); generate(f);
  assert.equal(confirmedJournalRecords(f.records, key, f.chat).ids.length, 0, '恢复仍沿用严格入口');
  const result = comparePendingWithBackend(f.records, f.chat, { verifiedIntegrity: integrity });
  assert.equal(f.records.length, 7);
  assert.equal(result.confirmedIds.length, 7);
  const lastRoot = f.records.filter(row => row.pendingType === 'operation').at(-1);
  const proof = result.proofs.get(lastRoot.id);
  assert.equal(proof.verifiedNativeHash, nativeChatHash(f.chat));
  assert.equal(proof.verifiedLength, f.chat.length);
  assert.deepEqual(proof.verifiedHistoricalCopies.map(row => row.messageIndex), [411, 412]);
  const overwritten = f.records.find(row => row.pendingType === 'message_part');
  assert.deepEqual(result.proofs.get(overwritten.id).verifiedPartPositions, [null]);
});

test('原长度之后的副本不得仅凭楼号、相同正文或缺少身份自动清理', () => {
  for (const change of [
    f => { f.chat[100].mes = 'different earlier floor'; },
    f => { f.chat[411].extra = { plugin_state: 'changed' }; },
    f => { f.chat[410] = structuredClone(f.chat[100]); f.chat.splice(100, 1); f.chat.splice(400, 0, structuredClone(f.chat[400])); },
    f => { [f.chat[411], f.chat[412]] = [f.chat[412], f.chat[411]]; },
    f => { f.records.splice(-1, 1); },
  ]) {
    const f = fixture(); generate(f); change(f);
    assert.equal(comparePendingWithBackend(f.records, f.chat, { verifiedIntegrity: integrity }).confirmedIds.length, 0);
  }
  const f = fixture(); generate(f);
  assert.equal(comparePendingWithBackend(f.records, f.chat, { verifiedIntegrity: 'different-file' }).confirmedIds.length, 0);
});

test('完整短段不会核销未保存的删尾或观察缺口', () => {
  const f = fixture();
  const disk = structuredClone(f.chat);
  f.chat.pop(); f.capture('message_deleted');
  assert.equal(comparePendingWithBackend(f.records, disk, { verifiedIntegrity: integrity }).confirmedIds.length, 0);
  const current = { ok: true, identity: { chatKey: key }, chat: disk };
  const observer = createPendingObserver({ readCurrent: () => current });
  const gap = observer.capture({ eventName: 'message_edited', args: [1] }).records;
  assert.equal(comparePendingWithBackend(gap, disk).confirmedIds.length, 1);
  assert.equal(comparePendingWithBackend(gap, [...disk, { mes: 'more' }], { verifiedIntegrity: integrity }).confirmedIds.length, 0);
});
