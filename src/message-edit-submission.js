// Message edit submission: durable, partition-fenced and reconciled by read.
//
// A message edit PATCH carries no client request id, so a lost response cannot
// be retried blindly: the retry would reuse a stale row_version and report the
// user's own accepted write as a conflict. Each submission is therefore
// persisted in its captured workspace partition before signing, settled only by
// its own immutable token, and an uncertain outcome is resolved by reading the
// message and comparing every edited field (body and mentions).
import {
  deleteSyncState,
  getMessageById,
  getSyncState,
  listSyncStateByPrefix,
  setSyncState,
  updateExistingMessageSyncStatus,
  upsertMessage,
  withWorkspaceMessageTransaction,
} from './db.js';
import { getTowerPgMessage } from './api.js';
import { mapPgMessageToLocal } from './pg-read-hydrator.js';

const MESSAGE_EDIT_STATE_PREFIX = 'message-edit:';
const text = (value) => String(value ?? '').trim();
const SETTLED_STATUSES = new Set(['failed', 'conflict', 'uncertain']);

export function messageEditStateKey(recordId) {
  return `${MESSAGE_EDIT_STATE_PREFIX}${String(recordId || '').trim()}`;
}

function mentionIdentity(mentions) {
  return (Array.isArray(mentions) ? mentions : [])
    .filter((mention) => mention?.type && mention?.npub)
    .map((mention) => `${mention.type}:${mention.npub}`)
    .sort();
}

function mentionsOf(row) {
  return row?.pg_metadata?.mentions || row?.metadata?.mentions || [];
}

// Acceptance requires every edited field to match, not the body alone.
export function sameMessageEditFields(row, submission) {
  if (String(row?.body || '').trim() !== String(submission?.body || '').trim()) return false;
  const left = mentionIdentity(mentionsOf(row));
  const right = mentionIdentity(submission?.mentions);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

// accepted: this exact submission is the next revision.
// unchanged: the server still holds the base revision; the identical payload may be retried.
// conflict: anything else, including deletion or another writer's revision.
export function classifyMessageEditRead(row, submission) {
  const version = Number(row?.version);
  const base = Number(submission?.baseRowVersion);
  if (!row || row.record_state === 'deleted' || row.deleted_at) return 'conflict';
  if (version === base + 1 && sameMessageEditFields(row, submission)) return 'accepted';
  if (version === base) return 'unchanged';
  return 'conflict';
}

// A response may have been lost after the server committed the write.
export function isUncertainMessageEditFailure(error) {
  const status = Number(error?.status);
  if (!Number.isFinite(status) || status <= 0) return true;
  return status >= 500;
}

function isConflictFailure(error) {
  return Number(error?.status) === 409 || error?.code === 'stale_row_version';
}

export function createMessageEditSubmission({
  context, workspaceDbKey, message, body, mentions, edit = {}, token = crypto.randomUUID(), now = new Date().toISOString(),
}) {
  return Object.freeze({
    token,
    workspaceDbKey,
    workspaceId: context.workspaceId,
    baseUrl: context.baseUrl,
    appNpub: context.appNpub,
    sessionNpub: context.sessionNpub,
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    generation: context.generation,
    recordId: message.record_id,
    channelId: message.channel_id,
    threadRootId: edit.threadRootId || message.parent_message_id || message.record_id,
    context: edit.context || 'thread',
    baseRowVersion: Number(message.version),
    body,
    mentions: Object.freeze((mentions || []).map((mention) => Object.freeze({ ...mention }))),
    createdAt: now,
  });
}

// The context captured at submit, rebuilt from the durable record on resume.
export function submissionRequestContext(submission) {
  return {
    workspaceId: submission.workspaceId,
    baseUrl: submission.baseUrl,
    appNpub: submission.appNpub,
    sessionNpub: submission.sessionNpub,
    workspaceOwnerNpub: submission.workspaceOwnerNpub,
    generation: submission.generation,
  };
}

function storedSubmission(submission, revision, status, error = '') {
  const { workspaceDbKey, ...stored } = submission;
  return {
    ...stored,
    mentions: submission.mentions.map((mention) => ({ ...mention })),
    revision,
    status,
    error,
    updatedAt: new Date().toISOString(),
  };
}

// Persist before signing. The per-message revision is monotonic: a newer
// submission or recovery for the same message always supersedes older ones.
export async function persistPendingMessageEdit(submission) {
  return withWorkspaceMessageTransaction(submission.workspaceDbKey, async () => {
    const key = messageEditStateKey(submission.recordId);
    const prior = await getSyncState(key);
    const revision = Number(prior?.revision || 0) + 1;
    const value = storedSubmission(submission, revision, 'pending');
    await setSyncState(key, value);
    await updateExistingMessageSyncStatus(submission.recordId, 'pending');
    return value;
  });
}

// A settled row is stored only when it is a strictly newer revision than the
// local row, whatever the record type: a late completion never regresses it.
function isNewerMessageRevision(row, prior) {
  const next = Number(row?.version);
  if (!Number.isFinite(next)) return false;
  const previous = Number(prior?.version);
  return !prior || !Number.isFinite(previous) || next > previous;
}

// Settlement of the durable record and the row's sync status applies only to
// the submission that owns the durable record; a newer submission or a
// discarded/recreated recovery is never overwritten. Returns the row actually
// stored (null when the local row is already as new) for visible patching.
export async function settlePendingMessageEdit(submission, { outcome, row = null, error = '' }) {
  return withWorkspaceMessageTransaction(submission.workspaceDbKey, async () => {
    const key = messageEditStateKey(submission.recordId);
    const current = await getSyncState(key);
    const owned = current?.token === submission.token;
    const prior = row ? await getMessageById(submission.recordId) : null;
    let stored = null;
    if (row && isNewerMessageRevision(row, prior)) {
      const syncStatus = owned ? 'synced' : (prior?.sync_status || 'synced');
      await upsertMessage({ ...row, sync_status: 'synced' });
      if (syncStatus !== 'synced') await updateExistingMessageSyncStatus(submission.recordId, syncStatus);
      stored = { ...row, sync_status: syncStatus };
    }
    if (!owned) return { owned: false, row: stored };
    if (outcome === 'accepted') {
      await deleteSyncState(key);
    } else {
      await setSyncState(key, { ...current, status: outcome, error: String(error || ''), updatedAt: new Date().toISOString() });
    }
    if (!stored) await updateExistingMessageSyncStatus(submission.recordId, 'synced');
    return { owned: true, row: stored };
  });
}

export async function listPendingMessageEdits(workspaceDbKey) {
  if (!workspaceDbKey) return [];
  const rows = await withWorkspaceMessageTransaction(workspaceDbKey, () => listSyncStateByPrefix(MESSAGE_EDIT_STATE_PREFIX));
  return rows.map((row) => row?.value).filter((value) => value?.token && value?.recordId);
}

export async function discardPendingMessageEdit(workspaceDbKey, recordId, token) {
  return withWorkspaceMessageTransaction(workspaceDbKey, async () => {
    const key = messageEditStateKey(recordId);
    const current = await getSyncState(key);
    if (!current || (token && current.token !== token)) return false;
    await deleteSyncState(key);
    return true;
  });
}

// Runs one submission. `write` performs the signed PATCH from the base
// revision; `read` fetches the current message. Neither touches UI state.
// `reconcileFirst` resolves an earlier uncertain attempt before any write;
// `retryUnchanged` permits one identical retry when the base is still current.
export async function runMessageEditSubmission(submission, { write, read, reconcileFirst = false, retryUnchanged = true }) {
  let retried = !retryUnchanged;
  const reconcile = async (cause) => {
    let row;
    try {
      row = await read();
    } catch (readError) {
      if ([403, 404].includes(Number(readError?.status))) return { outcome: 'conflict', row: null, error: readError };
      return { outcome: 'uncertain', row: null, error: cause || readError };
    }
    const classification = classifyMessageEditRead(row, submission);
    if (classification === 'accepted') return { outcome: 'accepted', row, error: null };
    if (classification === 'unchanged' && !retried && !isConflictFailure(cause)) {
      retried = true;
      return attempt();
    }
    if (classification === 'unchanged') return { outcome: 'failed', row, error: cause };
    return { outcome: 'conflict', row, error: cause };
  };
  const attempt = async () => {
    try {
      return { outcome: 'accepted', row: await write(), error: null };
    } catch (error) {
      if (isConflictFailure(error) || isUncertainMessageEditFailure(error)) return reconcile(error);
      return { outcome: 'failed', row: null, error };
    }
  };
  return reconcileFirst ? reconcile(null) : attempt();
}

// Reads one message for edit reconciliation in the captured workspace.
export async function readTowerPgMessageForLocal(context, message) {
  const messageId = text(message?.record_id);
  if (!context?.workspaceId || !messageId) throw new Error('Tower PG message is not ready');
  const result = await getTowerPgMessage(context.workspaceId, messageId, { baseUrl: context.baseUrl, appNpub: context.appNpub });
  const remote = result?.message;
  if (!remote || remote.id !== messageId || (remote.workspace_id && remote.workspace_id !== context.workspaceId)) {
    throw Object.assign(new Error('Tower PG message read did not match the edited message'), { code: 'message_mismatch' });
  }
  const threadId = text(remote.thread_id || message?.pg_thread_id || message?.thread_id);
  const threadById = new Map();
  if (threadId) {
    threadById.set(threadId, result?.thread?.id === threadId ? result.thread : {
      id: threadId,
      source_message_id: text(message?.parent_message_id) || messageId,
    });
  }
  return mapPgMessageToLocal(remote, {
    workspaceOwnerNpub: context.workspaceOwnerNpub,
    senderNpub: context.sessionNpub,
    threadById,
  });
}

export function isRecoverableMessageEdit(value) {
  return Boolean(value?.token && SETTLED_STATUSES.has(value.status));
}
