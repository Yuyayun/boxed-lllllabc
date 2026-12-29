import { createBackupCoordinator } from '../../src/controllers/backup-coordinator.js';
import { createBackendVerifier } from '../../src/controllers/backend-verifier.js';
import { createPendingRestorePlan } from '../../src/backup/restore.js';
import { measureBackupValue } from '../../src/storage/backup-batches.js';
import { registerBackupEvents } from '../../src/events.js';

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export async function runPendingRepairContract(adapter, { legacyServerOnly = false } = {}) {
  const eventTypes = { MESSAGE_SENT: 'message_sent', MESSAGE_RECEIVED: 'message_received',
    MESSAGE_EDITED: 'message_edited', GENERATION_ENDED: 'generation_ended' };
  const results = [];
  function fixture() {
    const chatKey = 'character:repair.png:' + crypto.randomUUID(), integrity = crypto.randomUUID();
    const current = { ok: true,
      identity: { chatKey, meta: { chatKey, chatIntegrity: integrity, chatType: 'character', characterAvatar: 'repair.png', chatId: chatKey } },
      chat: Array.from({ length: 411 }, (_, index) => ({ mes: 'synthetic ' + index, is_user: Boolean(index % 2), extra: { reasoning: '' } })),
    };
    let disk = structuredClone(current.chat), diskIntegrity = integrity, verifier, coordinator, events, latest;
    let failWrites = 0, failures = 0, batches = [], interrupt = false, oldServer = false;
    const settings = { enabled: true, recentBackupEnabled: true, historicalBackupEnabled: true, fullBackupEnabled: false, recentLimit: 20 };
    const callbacks = new Map(), timers = new Map();
    let timerId = 0;
    const storage = { getMode: () => adapter.mode, open: async () => {
      const session = await adapter.open();
      return {
        ...session, capabilities: { ...session.capabilities, ...(oldServer ? { pendingChainCleanup: 0 } : {}) },
        async applyBackupPatch(options) {
          if (options.store === 'historical_changes' && failWrites > 0) {
            failWrites--; failures++;
            throw Object.assign(new Error('Synthetic write interruption'), { backupTransactionOutcome: 'aborted' });
          }
          return session.applyBackupPatch(options);
        },
        async deletePendingChangesIfUnchanged(rows, options) {
          const deleted = await session.deletePendingChangesIfUnchanged(rows, options);
          batches.push({ rows: rows.length, deleted: deleted.length });
          if (deleted.length && interrupt) {
            interrupt = false;
            verifier.clearScheduledVerification();
          }
          return deleted;
        },
      };
    } };
    const shared = { storage, getContextReader: () => ({ readCurrentChat: () => current }),
      getSettings: () => settings, getLatestStatus: () => latest, setStatus: status => { latest = status; },
      refreshVisiblePanel: async () => {},
    };
    async function open() {
      events?.unregister();
      verifier?.clearScheduledVerification();
      coordinator = createBackupCoordinator({ ...shared, eventTypes, verificationRetryLimit: 1,
        prepareBackup: async () => { verifier.clearScheduledVerification(); await verifier.whenIdle(); },
        clearScheduledVerification: () => verifier.clearScheduledVerification(),
        scheduleBackendVerification: (...args) => verifier.scheduleBackendVerification(...args),
        scheduleBackendSnapshotVerification: (...args) => verifier.scheduleBackendSnapshotVerification(...args),
        readChatCatalog: async () => ({ ok: true, entries: [] }),
      });
      verifier = createBackendVerifier({ ...shared, ...coordinator, confirmFullBackup: coordinator.confirmFullBackupAfterBackendVerification,
        readBackend: async () => ({ ok: true, chat: [{ chat_metadata: { integrity: diskIntegrity } }, ...structuredClone(disk)] }),
        setTimer: callback => { timers.set(++timerId, callback); return timerId; }, clearTimer: id => timers.delete(id), retryDelays: [1],
      });
      events = registerBackupEvents({ eventSource: { on: (key, fn) => callbacks.set(key, fn), off: key => callbacks.delete(key) }, eventTypes,
        captureTrigger: coordinator.captureTrigger, onObserved: () => { coordinator.noteSourceChange(); verifier.clearScheduledVerification(); },
        onBackupNeeded: coordinator.runBackupNow,
      });
      coordinator.resetObservation();
      await coordinator.runBackupNow({ eventName: 'extension-loaded', args: [] });
    }
    function save() { disk = structuredClone(current.chat); }
    async function turn() {
      const first = current.chat.length;
      current.chat.push({ mes: 'user ' + first, is_user: true, extra: {} });
      callbacks.get('message_sent')(first);
      current.chat[first].extra.reasoning = '';
      current.chat.push({ mes: 'answer ' + first, is_user: false, extra: { reasoning: '' } });
      callbacks.get('message_received')(first + 1);
      Object.assign(current.chat.at(-1), { swipes: [current.chat.at(-1).mes], swipe_id: 0, swipe_info: [{ extra: { reasoning: '' } }] });
      callbacks.get('generation_ended')(current.chat.length);
      save(); await events.flush();
    }
    async function pending() { return coordinator.readCurrentPending(chatKey); }
    async function verify() { return verifier.verifyBackendNow({ chatKey, retryIndex: 1 }); }
    return {
      current, chatKey, open, turn, pending, verify, save,
      edit(index, value) { current.chat[index].mes = value; callbacks.get('message_edited')(index); },
      async finish() {
        for (let tries = 0; timers.size; tries++) {
          check(tries < 6, '重试没有在上限停止');
          const [id, callback] = timers.entries().next().value; timers.delete(id); await callback();
        }
      },
      fail(count) { failWrites = count; },
      get failures() { return failures; }, get batches() { return batches; }, get latest() { return latest; },
      olderServer(value) { oldServer = value; },
      differentDiskIdentity() { diskIntegrity = 'other-synthetic-file'; },
      async toggleRecent(value) {
        settings.recentBackupEnabled = value;
        await coordinator.runBackupNow({ eventName: 'settings-recent-enabled-changed', args: [] });
      },
      advanceOutsidePage(count) {
        for (let i = 0; i < count; i++) current.chat.push({ mes: 'outside page ' + i });
        save(); coordinator.resetObservation();
      },
      resetObservation() { coordinator.resetObservation(); },
      interruptNextBatch() { interrupt = true; batches = []; },
      async history() {
        const session = await adapter.open();
        try { return await session.getHistoricalChanges(chatKey); } finally { session.close(); }
      },
      close() { verifier.clearScheduledVerification(); events.unregister(); },
    };
  }

  if (legacyServerOnly) {
    const f = fixture(); await f.open();
    try {
      await f.turn(); await f.finish();
      check((await f.pending()).length === 7, '旧版服务器清理了需要保护的记录');
      check(f.latest.shortText.includes('插件需要更新') && f.latest.code !== 'checking', '旧版服务器未得到兼容提示');
      return [{ remaining: 7, status: f.latest.shortText }];
    } finally { f.close(); }
  }

  for (const writeFailures of [0, 1, 99]) {
    const f = fixture(); await f.open();
    try {
      f.fail(writeFailures); f.edit(10, 'edited body'); await f.turn(); await f.finish();
      if (writeFailures === 1) check(f.failures === 1, '一次失败用例没有进入写入错误');
      if (writeFailures > 1) {
        check(f.failures >= 2 && (await f.pending()).length === 9, '连续写入错误破坏了后续核对所需的记录');
        const plan = createPendingRestorePlan({ chat: f.current.chat, chatKey: f.chatKey, pending: await f.pending() });
        check(!plan.blockedReason && plan.canResave, '旧记录无法恢复');
      }
      f.fail(0); await f.open(); await f.finish();
      check((await f.pending()).length === 0 && f.latest.code === 'saved', '补写恢复后仍有保护记录或没有回绿');
      check((await f.history()).some(row => row.messageIndex === 10 && row.message.raw.mes === 'edited body'), '历史副本实际缺失');
      results.push({ writeFailures: f.failures });
    } finally { f.close(); }
  }

  const long = fixture(); await long.open();
  try {
    await long.turn(); await long.toggleRecent(false);
    for (let i = 0; i < 9; i++) await long.turn();
    await long.finish();
    const accumulated = await long.pending();
    const peak = accumulated.length;
    const encodedBytes = measureBackupValue(accumulated).bytes;
    check(peak === 70 && long.current.chat.length === 431, '测试未到达预期长度和记录数');
    check(long.latest.shortText.includes('备份待补全') && long.latest.code !== 'checking', '备份关闭却卡在核对中');
    await long.toggleRecent(true); long.interruptNextBatch(); await long.verify();
    const remaining = await long.pending();
    check(remaining.length > 0 && remaining.length < peak, '首批中断未保留后续记录');
    const recoveryStart = performance.now();
    const plan = createPendingRestorePlan({ chat: long.current.chat, chatKey: long.chatKey, pending: remaining });
    const previewMs = Math.round(performance.now() - recoveryStart);
    check(!plan.blockedReason && plan.canResave, '分批中断后恢复不可用');
    await long.open(); await long.finish();
    check((await long.pending()).length === 0 && long.latest.code === 'saved', '跨批重启后未清完');
    results.push({ peak, encodedBytes, remainingAfterInterruption: remaining.length, previewMs });
  } finally { long.close(); }

  for (const variant of ['exact', 'earlier-edit', 'different-file', 'old-server']) {
    const f = fixture(); await f.open();
    try {
      await f.turn(); await f.toggleRecent(false);
      check((await f.pending()).length === 7, '测试未保留生成过程的 7 条记录');
      f.advanceOutsidePage(40); // The old range is now also outside recent backups.
      if (variant === 'earlier-edit') { f.current.chat[100].mes = 'other saved edit'; f.save(); f.resetObservation(); }
      if (variant === 'different-file') f.differentDiskIdentity();
      if (variant === 'old-server') f.olderServer(true);
      await f.toggleRecent(true); await f.finish();
      const remaining = (await f.pending()).length;
      if (variant === 'exact') {
        check(remaining === 0 && f.latest.code === 'saved', '原样短段无法补全并清理');
        const copies = await f.history();
        check(copies.some(row => row.messageIndex === 411) && copies.some(row => row.messageIndex === 412), '楼层移出最近范围后缺少历史副本');
      } else {
        check(remaining === 7, '缺少安全条件时清理了旧记录');
        if (variant === 'earlier-edit') check(f.latest.shortText.includes('当前聊天已保存') && f.latest.shortText.includes('旧改动待确认'), '旧改动待确认未与当前保存分开显示');
        if (variant === 'different-file') check(f.latest.code === 'verify-unavailable', '文件身份冲突未正确结束核对');
        if (variant === 'old-server') check(f.latest.shortText.includes('插件需要更新'), '缺少版本提醒');
      }
      results.push({ variant, remaining, status: f.latest.shortText });
    } finally { f.close(); }
  }
  return results;
}
