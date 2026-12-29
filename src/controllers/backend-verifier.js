import { defaultBackupStorage } from "../storage/service.js";
import { hashCanonicalChat, stripChatHeader } from "../backup/canonicalize.js";
import { readBackendChat } from "../verifier/backend-reader.js";
import { BACKUP_BUDGET, measureBackupValue } from '../storage/backup-batches.js';
import { comparePendingWithBackend } from "../verifier/compare.js";
import { nativeChatHash,warmNativeChat } from '../backup/native-content.js';
import { pendingPredecessors, warmPendingRecords } from '../backup/pending-journal.js';
import { confirmSnapshotPending } from "../snapshots/confirmation.js";
import {recordRecoverySafely} from '../storage/recovery-log.js';

export function createBackendVerifier({
  storage = defaultBackupStorage,
  getContextReader,
  getSettings,
  getLatestStatus,
  setStatus,
  refreshVisiblePanel,
  prioritizeFullBackupStatus,
  readCurrentPending,
  updateBackendMeta,
  createDisplayStatus,
  confirmFullBackup = async () => null,
  ensurePendingBackups = async () => null,
  onPendingBackupsConfirmed = async () => {},
  hasBackupProblem = () => false,
  needsFullBackupConfirmation = async () => false,
  readBackend = readBackendChat,
  deleteConfirmedPending = (records, shouldDelete, signal, stillSameChat) => deleteConfirmedPendingRecords(storage, records, shouldDelete, signal, stillSameChat),
  retryDelays = [2000, 5000, 10000],
  AbortControllerImpl = globalThis.AbortController,
  setTimer = globalThis.setTimeout,
  clearTimer = globalThis.clearTimeout,
  recordRecovery=()=>{},
  recordVerification=()=>{},
  preparePendingVerification=async()=>{},
  isGenerating=()=>false,
}) {
  let verifyTimer = null;
  let verifyRunId = 0;
  let activeRequest = null;
  let operationController = null;
  let effectQueue = Promise.resolve();

  function scheduleBackendVerification(chatKey, delayMs, retryIndex) {
    const runId = beginVerificationRun();
    scheduleVerificationForRun({ type: "pending", chatKey, delayMs, retryIndex, runId });
  }

  function scheduleBackendSnapshotVerification(chatKey, expectedChatHash, delayMs, retryIndex) {
    const runId = beginVerificationRun();
    scheduleVerificationForRun({
      type: "snapshot",
      chatKey,
      expectedChatHash,
      delayMs,
      retryIndex,
      runId,
    });
  }

  function scheduleVerificationForRun({
    type,
    chatKey,
    expectedChatHash,
    delayMs,
    retryIndex,
    runId,
  }) {
    if (!isCurrentRun(runId)) return;
    clearVerificationTimer();
    const timer = setTimer(async () => {
      if (verifyTimer !== timer) return;
      verifyTimer = null;
      if (!isCurrentRun(runId)) {
        return;
      }
      await runVerification(type, { chatKey, expectedChatHash, retryIndex, runId });
    }, delayMs);
    verifyTimer = timer;
  }

  function clearScheduledVerification() {
    clearVerificationTimer();
    verifyRunId += 1;
    abortActiveRequest();
    operationController?.abort?.();
    operationController = null;
  }

  function beginVerificationRun() {
    clearScheduledVerification();
    operationController = typeof AbortControllerImpl === "function" ? new AbortControllerImpl() : null;
    return verifyRunId;
  }

  function clearVerificationTimer() {
    if (verifyTimer !== null) {
      clearTimer(verifyTimer);
      verifyTimer = null;
    }
  }

  function abortActiveRequest() {
    activeRequest?.controller?.abort?.();
    activeRequest = null;
  }

  function isCurrentRun(runId) {
    return runId === verifyRunId;
  }

  function latestStatus() {
    return getLatestStatus();
  }

  function verifyBackendNow({ chatKey, retryIndex = 0 }) {
    return runVerification("pending", { chatKey, retryIndex, runId: beginVerificationRun() });
  }

  function verifyBackendSnapshotNow({ chatKey, expectedChatHash, retryIndex = 0 }) {
    return runVerification("snapshot", {
      chatKey,
      expectedChatHash,
      retryIndex,
      runId: beginVerificationRun(),
    });
  }

  async function runVerification(type, task) {
    try {
      return type === "snapshot" ? await runSnapshotVerification(task) : await runPendingVerification(task);
    } catch {
      if (!isCurrentRun(task.runId)) return latestStatus();
      const detail = '本次核对未完成，保护记录继续保留。';
      if (type === 'pending') recordRecoverySafely(recordVerification, { chatKey: task.chatKey, stage: 'verify-prepare-failed' });
      return type === "snapshot"
        ? handleSnapshotVerificationPending({ ...task, outcome: "unavailable", detail })
        : handleVerificationPending({ ...task, outcome: "unavailable", detail });
    }
  }

  async function runPendingVerification({ chatKey, retryIndex, runId }) {
    const settings = getSettings();
    if (!settings.enabled) {
      const status = createDisplayStatus("disabled", "备份未启用");
      return publishStatus(runId, { status, refresh: true });
    }

    let current = getContextReader().readCurrentChat();
    if (!current.ok || current.identity.chatKey !== chatKey || !isCurrentRun(runId)) {
      return latestStatus();
    }

    const integrity=current.identity.meta?.chatIntegrity;
    await enqueueEffect(runId,()=>preparePendingVerification({chatKey,shouldContinue:()=>isCurrentRun(runId)}));
    if(!isCurrentRun(runId))return latestStatus();
    current=getContextReader().readCurrentChat();
    if(!current.ok||current.identity.chatKey!==chatKey||current.identity.meta?.chatIntegrity!==integrity)return latestStatus();
    const pending = await readCurrentPending(chatKey);
    await warmPendingRecords(pending);
    await warmNativeChat(pending.map(row=>row.raw??row.message?.raw).filter(Boolean));
    if (!isCurrentRun(runId)) {
      return latestStatus();
    }
    if (!pending.length) {
      if (hasBackupProblem(chatKey)) {
        const repair = await enqueueEffect(runId, () => ensurePendingBackups({ current, records: [], shouldContinue: () => isCurrentRun(runId) }));
        if (!repair.applied || !isCurrentRun(runId)) return latestStatus();
        if (repair.value?.code) return publishBackupFailure(runId, chatKey, retryIndex, repair.value);
        return runSnapshotVerification({ chatKey, expectedChatHash: hashCanonicalChat(current.chat), retryIndex, runId });
      }
      const needsConfirmation = await needsFullBackupConfirmation(chatKey);
      if (!isCurrentRun(runId)) {
        return latestStatus();
      }
      if (!needsConfirmation) {
        const requestedStatus = createDisplayStatus("saved", "酒馆聊天已保存");
        const status = await prioritizeFullBackupStatus(chatKey, requestedStatus);
        return publishStatus(runId, {
          status,
          meta: { chatKey, outcome: "saved", pending: [] },
          refresh: true,
        });
      }
      return runSnapshotVerification({
        chatKey,
        expectedChatHash: hashCanonicalChat(current.chat),
        retryIndex,
        runId,
      });
    }

    const hasJournal=pending.some(row=>row.pendingFormat);
    if(hasJournal&&isGenerating())return handleVerificationPending({chatKey,pending,retryIndex,runId,
      detail:'生成尚未结束，操作记录继续保留，结束后再核对保存。'});
    const finalHash=hasJournal?nativeChatHash(current.chat):null;
    const targetUnchanged=()=>{
      if(!isCurrentRun(runId))return false;
      if(!finalHash)return true;
      if(isGenerating())return false;
      const live=getContextReader().readCurrentChat();
      return live.ok&&live.identity.chatKey===chatKey&&live.identity.meta?.chatIntegrity===integrity&&nativeChatHash(live.chat)===finalHash;
    };

    const checking = await prioritizeFullBackupStatus(
      chatKey,
      createDisplayStatus("checking", "正在检查保存状态", "", pending),
    );
    await publishStatus(runId, { status: checking });
    if (!isCurrentRun(runId)) {
      return latestStatus();
    }

    try {
      const backend = await readBackendForRun({ current, runId });
      if (!isCurrentRun(runId) || backend?.code === "superseded") {
        return latestStatus();
      }
      if (!backend.ok) {
        return handleVerificationPending({
          chatKey,
          pending,
          retryIndex,
          detail: backend.reason,
          outcome: "unavailable",
          runId,
        });
      }

      await warmNativeChat(stripChatHeader(backend.chat));
      if(!isCurrentRun(runId))return latestStatus();
      if(finalHash&&(!targetUnchanged()||nativeChatHash(stripChatHeader(backend.chat))!==finalHash))return handleVerificationPending({chatKey,pending,retryIndex,runId,
        detail:'酒馆文件尚未与本轮最终聊天一致，保护记录继续保留。'});
      const needsFullConfirmation = await needsFullBackupConfirmation(chatKey);
      if (!isCurrentRun(runId)) {
        return latestStatus();
      }
      const needsStructuralProof = pending.some(record => !Number.isInteger(record.messageIndex) && record.backupTargets?.includes('full_messages'));
      const fullComparison = needsFullConfirmation || needsStructuralProof;
      const latestCurrent = fullComparison ? getContextReader().readCurrentChat() : current;
      if (fullComparison && (!latestCurrent.ok || latestCurrent.identity.chatKey !== chatKey)) {
        return latestStatus();
      }
      const backendMatchesCurrent = fullComparison
        && nativeChatHash(stripChatHeader(backend.chat)) === nativeChatHash(latestCurrent.chat);
      const snapshotConfirmed = await confirmSnapshotPending(pending, backend.chat, getContextReader().readCurrentChat());
      if (!isCurrentRun(runId)) return latestStatus();
      const fileIntegrity = backend.chat?.[0]?.chat_metadata?.integrity;
      const knownIdentities = new Set([integrity, fileIntegrity, ...pending.map(row => row.chatIntegrity)].filter(Boolean));
      if (knownIdentities.size > 1) return handleVerificationPending({
        chatKey, pending, retryIndex, runId, outcome: "unavailable", logStage: 'verify-identity-conflict', detail: '酒馆文件与保护记录的聊天标识不同，保护记录继续保留。',
      });
      const verifiedIntegrity = finalHash && typeof integrity === 'string' && integrity && integrity === fileIntegrity ? integrity : null;
      const comparison = comparePendingWithBackend(pending, backend.chat,{recentLimit:settings.recentLimit,snapshotIds:snapshotConfirmed,verifiedIntegrity});
      const confirmedIds = new Set(comparison.confirmedIds);
      const roots = pending.filter(row => row.pendingType === "operation");
      const ranks=deletionRanks(roots);
      for (const id of snapshotConfirmed) confirmedIds.add(id);
      const confirmedRecords = pending.filter((record) => confirmedIds.has(record?.id) && (!record.snapshotSaveProof || snapshotConfirmed.has(record.id)))
        .map(record => ({...record,...comparison.proofs?.get(record.id),
          ...(record.pendingType === "operation" ? { verifiedPredecessors: pendingPredecessors(record, roots).map(row => row.id) } : {}),
          ...(!record.pendingFormat&&!Number.isInteger(record.messageIndex)&&confirmedIds.has(record.id)?{verifiedFullChatHash:hashCanonicalChat(stripChatHeader(backend.chat))}:{})}))
        .sort((a,b)=>(ranks.get(a.id)??0)-(ranks.get(b.id)??0));
      let fullConfirmed = false;
      if (fullComparison && backendMatchesCurrent) {
        const confirmation = await enqueueEffect(runId, () => confirmFullBackup({ current: latestCurrent }));
        if (!confirmation.applied || !isCurrentRun(runId)) return latestStatus();
        if (confirmation.value?.code) return publishBackupFailure(runId, chatKey, retryIndex, confirmation.value);
        fullConfirmed = true;
      }
      const removedIds=new Set();
      if (confirmedRecords.length) {
        const deletion = await enqueueEffect(
          runId,
          () => targetUnchanged()?deleteConfirmedPending(confirmedRecords, () => isCurrentRun(runId), operationController?.signal, targetUnchanged):[],
        );
        if (!deletion.applied || !isCurrentRun(runId)) {
          return latestStatus();
        }
        if (deletion.value?.upgradeRequired) {
          return publishBackupFailure(runId, chatKey, retryIndex, {
            ...createDisplayStatus('unconfirmed', '酒馆文件已核对，服务器备份插件需要更新', '保护记录继续保留。', pending),
            verificationStage: 'verify-upgrade-required',
          });
        }
        if(Array.isArray(deletion.value))for(const id of deletion.value)removedIds.add(id);
        if (Array.isArray(deletion.value) && deletion.value.length < confirmedRecords.length) {
          const deletedIds = new Set(deletion.value);
          const retained = confirmedRecords.filter(record => !deletedIds.has(record.id));
          const repair = await enqueueEffect(runId, () => ensurePendingBackups({ current: latestCurrent, records: retained, shouldContinue: () => isCurrentRun(runId) }));
          if (!repair.applied || !isCurrentRun(runId)) return latestStatus();
          if (repair.value?.code) return publishBackupFailure(runId, chatKey, retryIndex, repair.value);
          // Re-read after the write. A concurrent tab can replace records while
          // backups are being repaired. The transaction checks them again.
          const fresh = new Set((await readCurrentPending(chatKey)).map(row => row.id));
          const retryDeletion=await enqueueEffect(runId, () => targetUnchanged()?deleteConfirmedPending(retained.filter(row => fresh.has(row.id)), () => isCurrentRun(runId), operationController?.signal, targetUnchanged):[]);
          if(retryDeletion.applied&&Array.isArray(retryDeletion.value))for(const id of retryDeletion.value)removedIds.add(id);
          if (!isCurrentRun(runId)) return latestStatus();
        }
      }

      const latestPending = await readCurrentPending(chatKey);
      if (!isCurrentRun(runId)) {
        return latestStatus();
      }
      const retainedIds=new Set(latestPending.map(row=>row.id));
      for(const root of confirmedRecords)if(root.pendingType==='operation'&&root.kind==='restore'&&removedIds.has(root.id)&&!retainedIds.has(root.id)){
        recordRecoverySafely(recordRecovery,{chatKey,recoveryId:root.operationId,stage:'restore-confirmed',targetCount:root.afterLength,...(root.snapshotSaveProof?{recoverySource:'snapshot'}:{})});
      }
      if (!latestPending.length && (!needsFullConfirmation || backendMatchesCurrent) && targetUnchanged()) {
        await enqueueEffect(runId, () => onPendingBackupsConfirmed(confirmedRecords));
        if (!isCurrentRun(runId)) return latestStatus();
        if (needsFullConfirmation && !fullConfirmed) {
          const confirmation = await enqueueEffect(
            runId,
            () => confirmFullBackup({ current: latestCurrent }),
          );
          if (!confirmation.applied || !isCurrentRun(runId)) {
            return latestStatus();
          }
          if (confirmation.value?.code) {
            return publishStatus(runId, { status: confirmation.value, refresh: true });
          }
        }
        const requestedStatus = createDisplayStatus("saved", "酒馆聊天已保存");
        const status = await prioritizeFullBackupStatus(chatKey, requestedStatus);
        return publishStatus(runId, {
          status,
          meta: { chatKey, outcome: "saved", pending: [] },
          refresh: true,
        });
      }

      const currentSaved = targetUnchanged()
        && nativeChatHash(stripChatHeader(backend.chat)) === nativeChatHash(getContextReader().readCurrentChat()?.chat ?? []);
      const cleanupPending=currentSaved&&latestPending.length&&latestPending.every(record=>confirmedIds.has(record.id));
      return handleVerificationPending({
        chatKey,
        pending: latestPending,
        retryIndex,
        detail: cleanupPending ? '本轮清理条件仍未满足，保护记录继续保留。' : currentSaved ? '当前聊天与酒馆文件一致。仍有旧改动缺少可核对的记录。' : "酒馆聊天文件内容尚未与当前聊天完全一致。",
        outcome: cleanupPending ? 'cleanup-pending' : currentSaved ? 'old-pending' : "unconfirmed",
        runId,
      });
    } catch {
      if (!isCurrentRun(runId)) {
        return latestStatus();
      }
      return handleVerificationPending({
        chatKey,
        pending,
        retryIndex,
        detail: "本次核对未完成，保护记录继续保留。",
        outcome: "unavailable",
        runId,
      });
    }
  }

  async function runSnapshotVerification({ chatKey, expectedChatHash, retryIndex, runId }) {
    const settings = getSettings();
    if (!settings.enabled) {
      const status = createDisplayStatus("disabled", "备份未启用");
      return publishStatus(runId, { status, refresh: true });
    }

    const current = getContextReader().readCurrentChat();
    if (!current.ok || current.identity.chatKey !== chatKey || !isCurrentRun(runId)) {
      return latestStatus();
    }

    if (hashCanonicalChat(current.chat) !== expectedChatHash) {
      const status = createDisplayStatus(
        "unconfirmed",
        "酒馆保存待确认",
        "请求酒馆保存后当前聊天又发生了变化，请重新请求酒馆保存。",
      );
      return publishStatus(runId, {
        status,
        meta: { chatKey, outcome: "unconfirmed", pending: [] },
        refresh: true,
      });
    }

    await publishStatus(runId, {
      status: createDisplayStatus("checking", "正在检查保存状态"),
    });
    if (!isCurrentRun(runId)) {
      return latestStatus();
    }

    try {
      const backend = await readBackendForRun({ current, runId });
      if (!isCurrentRun(runId) || backend?.code === "superseded") {
        return latestStatus();
      }
      const expectedIntegrity = current.identity.meta?.chatIntegrity;
      const fileIntegrity = backend.chat?.[0]?.chat_metadata?.integrity;
      if (backend.ok && expectedIntegrity && fileIntegrity && expectedIntegrity !== fileIntegrity) {
        return handleSnapshotVerificationPending({ chatKey, expectedChatHash, retryIndex, runId, outcome: 'unavailable',
          logStage: 'verify-identity-conflict', detail: '酒馆文件的聊天标识不同，已保留保护记录。' });
      }
      if (backend.ok && hashCanonicalChat(stripChatHeader(backend.chat)) === expectedChatHash) {
        const latestCurrent = getContextReader().readCurrentChat();
        if (!latestCurrent.ok
          || latestCurrent.identity.chatKey !== chatKey
          || latestCurrent.identity.meta?.chatIntegrity !== expectedIntegrity
          || hashCanonicalChat(latestCurrent.chat) !== expectedChatHash) {
          const status = createDisplayStatus(
            "unconfirmed",
            "酒馆保存待确认",
            "核对期间当前聊天又发生了变化，请等待下一次核对。",
          );
          return publishStatus(runId, {
            status,
            meta: { chatKey, outcome: "unconfirmed", pending: [] },
            refresh: true,
          });
        }
        const confirmation = await enqueueEffect(
          runId,
          () => confirmFullBackup({ current: latestCurrent }),
        );
        if (!confirmation.applied || !isCurrentRun(runId)) {
          return latestStatus();
        }
        if (confirmation.value?.code) {
          return publishStatus(runId, { status: confirmation.value, refresh: true });
        }
        const requestedStatus = createDisplayStatus("saved", "酒馆聊天已保存");
        const status = await prioritizeFullBackupStatus(chatKey, requestedStatus);
        return publishStatus(runId, {
          status,
          meta: { chatKey, outcome: "saved", pending: [] },
          refresh: true,
        });
      }

      const detail = backend.ok ? "酒馆聊天文件内容尚未与当前聊天一致。" : backend.reason;
      return handleSnapshotVerificationPending({
        chatKey,
        expectedChatHash,
        retryIndex,
        detail,
        outcome: backend.ok ? "unconfirmed" : "unavailable",
        runId,
      });
    } catch {
      if (!isCurrentRun(runId)) {
        return latestStatus();
      }
      return handleSnapshotVerificationPending({
        chatKey,
        expectedChatHash,
        retryIndex,
        detail: "本次核对未完成，保护记录继续保留。",
        outcome: "unavailable",
        runId,
      });
    }
  }

  async function handleSnapshotVerificationPending({
    chatKey,
    expectedChatHash,
    retryIndex,
    detail,
    outcome,
    logStage = outcome === 'unavailable' ? 'verify-file-unavailable' : 'verify-file-mismatch',
    runId,
  }) {
    if (!isCurrentRun(runId)) {
      return latestStatus();
    }
    recordRecoverySafely(recordVerification, { chatKey, stage: logStage });
    if (retryIndex < retryDelays.length) {
      const status = createDisplayStatus("checking", "正在检查保存状态", detail);
      await publishStatus(runId, {
        status,
        meta: { chatKey, outcome: "checking", pending: [] },
        refresh: true,
      });
      scheduleVerificationForRun({
        type: "snapshot",
        chatKey,
        expectedChatHash,
        delayMs: retryDelays[retryIndex],
        retryIndex: retryIndex + 1,
        runId,
      });
      return isCurrentRun(runId) ? status : latestStatus();
    }

    const status = outcome === "unavailable"
      ? createDisplayStatus("verify-unavailable", "无法确认保存状态", detail)
      : createDisplayStatus("unconfirmed", "酒馆保存待确认", detail);
    return publishStatus(runId, {
      status,
      meta: { chatKey, outcome, pending: [] },
      refresh: true,
    });
  }

  async function handleVerificationPending({
    chatKey,
    pending,
    retryIndex,
    detail,
    outcome = "unconfirmed",
    logStage,
    runId,
  }) {
    if (!isCurrentRun(runId)) {
      return latestStatus();
    }
    const stage = logStage ?? (outcome === 'unavailable' ? 'verify-file-unavailable'
      : outcome === 'old-pending' ? 'verify-old-pending'
      : outcome === 'cleanup-pending' ? 'verify-cleanup-blocked' : 'verify-file-mismatch');
    if (pending) recordRecoverySafely(recordVerification, { chatKey, stage, count: pending.length });
    const waitingText = outcome === 'cleanup-pending' ? '当前聊天已保存，保护记录待处理'
      : outcome === 'old-pending' ? '当前聊天已保存，旧改动待确认' : null;
    if (retryIndex < retryDelays.length) {
      const requestedStatus = createDisplayStatus("checking", waitingText ?? "正在检查保存状态", detail, pending);
      const status = await prioritizeFullBackupStatus(chatKey, requestedStatus);
      if (!isCurrentRun(runId)) return latestStatus();
      await publishStatus(runId, {
        status,
        meta: pending ? { chatKey, outcome: waitingText ? outcome : "checking", pending } : null,
        refresh: true,
      });
      scheduleVerificationForRun({
        type: "pending",
        chatKey,
        delayMs: retryDelays[retryIndex],
        retryIndex: retryIndex + 1,
        runId,
      });
      return isCurrentRun(runId) ? status : latestStatus();
    }

    const requestedStatus = outcome === "unavailable"
      ? createDisplayStatus("verify-unavailable", "无法确认保存状态", detail, pending)
      : createDisplayStatus("unconfirmed", waitingText ?? "酒馆保存待确认", detail, pending);
    const status = await prioritizeFullBackupStatus(chatKey, requestedStatus);
    return publishStatus(runId, {
      status,
      meta: pending ? { chatKey, outcome, pending } : null,
      refresh: true,
    });
  }

  async function publishBackupFailure(runId, chatKey, retryIndex, status) {
    if (!isCurrentRun(runId)) return latestStatus();
    const stage = status.verificationStage ?? 'verify-repair-blocked';
    recordRecoverySafely(recordVerification, { chatKey, stage });
    if (stage !== 'verify-upgrade-required' && retryIndex < retryDelays.length && isCurrentRun(runId)) scheduleVerificationForRun({ type: 'pending', chatKey, delayMs: retryDelays[retryIndex], retryIndex: retryIndex + 1, runId });
    if (status.code === 'checking' && retryIndex >= retryDelays.length) {
      status = createDisplayStatus('unconfirmed', status.shortText || '备份待补全', status.detail);
    }
    return publishStatus(runId, { status, refresh: true });
  }

  async function readBackendForRun({ current, runId }) {
    if (!isCurrentRun(runId)) {
      return { ok: false, code: "superseded" };
    }
    const controller = typeof AbortControllerImpl === "function"
      ? new AbortControllerImpl()
      : null;
    activeRequest = { runId, controller };
    try {
      return await readBackend({ current, signal: controller?.signal });
    } finally {
      if (activeRequest?.runId === runId && activeRequest.controller === controller) {
        activeRequest = null;
      }
    }
  }

  function enqueueEffect(runId, effect) {
    const operation = effectQueue.catch(() => undefined).then(async () => {
      if (!isCurrentRun(runId)) {
        return { applied: false, value: undefined };
      }
      const value = await effect();
      return { applied: true, value };
    });
    effectQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async function publishStatus(runId, { status, meta = null, refresh = false }) {
    const published = await enqueueEffect(runId, async () => {
      if (meta?.outcome === 'saved' && status.code === 'saved') {
        recordRecoverySafely(recordVerification, { chatKey: meta.chatKey, stage: 'verify-recovered' });
      }
      const latest = latestStatus();
      if (['db-error', 'full-frozen'].includes(latest?.code) && ['checking', 'unconfirmed', 'verify-unavailable'].includes(status.code)) {
        status = latest;
      }
      setStatus(status);
      if (meta) {
        await updateBackendMeta(meta.chatKey, meta.outcome, meta.pending);
      }
      if (refresh && isCurrentRun(runId)) {
        try { await refreshVisiblePanel(); }
        catch { /* A panel read failure cannot change the verified save outcome. */ }
      }
      return status;
    });
    return published.applied && isCurrentRun(runId) ? status : latestStatus();
  }

  return {
    whenIdle: () => effectQueue,
    clearScheduledVerification,
    retryLimit: retryDelays.length,
    scheduleBackendSnapshotVerification,
    scheduleBackendVerification,
    verifyBackendSnapshotNow,
    verifyBackendNow,
  };
}

function deletionRanks(roots) {
  const operations=new Map(roots.map(row=>[row.id,row]));
  const ranks=new Map(),remaining=new Map(),parents=new Map(),queue=[];
  for(const [id,row] of operations) {
    const children=new Set([...pendingPredecessors(row, roots).map(root => root.id), ...(row.supersedes??[]).map(ref=>ref.id)].filter(key=>operations.has(key)));
    remaining.set(id,children.size);ranks.set(id,1);
    if(!children.size)queue.push(id);
    for(const child of children){if(!parents.has(child))parents.set(child,[]);parents.get(child).push(id);}
  }
  for(let i=0;i<queue.length;i++)for(const parent of parents.get(queue[i])??[]) {
    ranks.set(parent,Math.max(ranks.get(parent),ranks.get(queue[i])+1));
    remaining.set(parent,remaining.get(parent)-1);if(!remaining.get(parent))queue.push(parent);
  }
  for(const [id,count] of remaining)if(count)ranks.set(id,roots.length+1);
  return ranks;
}

async function deleteConfirmedPendingRecords(storage, records, shouldDelete, signal, stillSameChat) {
  const session = await storage.open();
  try {
    const deleted = [];
    const supportsCleanup = session.capabilities?.pendingChainCleanup === 1;
    if (!supportsCleanup && records.some(row => row.pendingFormat || row.verifiedSupersededBy)) return { upgradeRequired: true };
    const byId = new Map(records.map(row => [row.id, row]));
    let batch = [], bytes = 1024, nodes = 100;
    async function flush() {
      if (batch.length && !signal?.aborted && shouldDelete() && stillSameChat()) {
        deleted.push(...await session.deletePendingChangesIfUnchanged(batch, { shouldDelete, signal }));
      }
      batch = []; bytes = 1024; nodes = 100;
    }
    for (const row of records) {
      if (signal?.aborted || !shouldDelete()) break;
      if (row.pendingType === 'message_part') continue;
      const group = [row, ...(row.pendingType === 'operation' ? row.insertIds.map(id => byId.get(id)).filter(Boolean) : [])];
      const size = measureBackupValue(group);
      // Never send only part of an operation, even when it exceeds the budget.
      if (size.bytes > 8 * 1024 * 1024 - 4096 || size.nodes > 198000) continue;
      if (batch.length + group.length > BACKUP_BUDGET.rows
        || bytes + size.bytes > BACKUP_BUDGET.bytes || nodes + size.nodes > BACKUP_BUDGET.nodes) await flush();
      batch.push(...group); bytes += size.bytes; nodes += size.nodes;
      if (group.length > BACKUP_BUDGET.rows || size.bytes > BACKUP_BUDGET.bytes || size.nodes > BACKUP_BUDGET.nodes) await flush();
    }
    await flush();
    return deleted;
  } finally {
    session.close();
  }
}
