import { chatLogRef, VERIFICATION_LOG_STAGES } from './runtime-log-labels.js';

// Keep a small diagnostic queue and remember only the last outcome per chat.
export function createVerificationLogRecorder({ send, getStorageMode, now = Date.now, local = event => console.info('[boxed-lllllabc] 保存核对', event) }) {
  const outcomes = new Map();
  let queue = Promise.resolve(), pending = 0, localWindow = -Infinity, localCount = 0;
  function record({ chatKey, stage, count }) {
    const chatRef = chatLogRef(chatKey);
    if (!chatRef || !Object.hasOwn(VERIFICATION_LOG_STAGES, stage) || pending >= 8) return;
    const previous = outcomes.get(chatRef);
    if (previous === stage || stage === 'verify-recovered' && !previous) return;
    if (outcomes.size >= 64 && !outcomes.has(chatRef)) outcomes.delete(outcomes.keys().next().value);
    if (stage === 'verify-recovered') outcomes.delete(chatRef);
    else outcomes.set(chatRef, stage);
    const event = { kind: 'verification', stage, chatRef, storageMode: getStorageMode(),
      ...(Number.isSafeInteger(count) && count >= 0 ? { count } : {}) };
    pending++;
    queue = queue.then(async () => {
      try {
        if (event.storageMode === 'sqlite' && await send(event)) return;
      } catch { /* Verification is independent of log transport. */ }
      if (now() - localWindow >= 10000) {
        localWindow = now();
        localCount = 0;
      }
      if (localCount < 8) {
        localCount++;
        local(event);
      }
    }).catch(() => {}).finally(() => { pending--; });
  }
  return { record, idle: () => queue };
}
