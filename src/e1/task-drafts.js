import { getE1KeyStore } from './gate.js';
import { isE1WorkspaceExpectedSync } from './workspace-mode.js';

// Task detail drafts of encrypted (E1) tasks hold decrypted text: the user's edit of the title,
// description and other private fields. Like encrypted document drafts (document-drafts.js) the
// payload is sealed with the existing custody protector (`saveSealed`, kind `task_draft`, AAD bound
// to identity, workspace and this id); sync_state keeps only a content-free stub. Sealing needs
// unlocked custody: while locked nothing is persisted, so an open edit then lives in memory only.

export const TASK_DRAFT_SEALED_KIND = 'task_draft';
export const TASK_DETAIL_DRAFT_PREFIX = 'pg_task_detail_draft:v1:';

function text(value) {
  return String(value ?? '').trim();
}

function sealedId(recordId, sealedRef) {
  return `${text(recordId)}:${text(sealedRef)}`;
}

export function taskDetailDraftKey(recordId) {
  const clean = text(recordId);
  return clean ? `${TASK_DETAIL_DRAFT_PREFIX}${clean}` : '';
}

/** Whether a task's detail draft holds E1 text and must never be stored as plaintext. */
export function isE1TaskDraftTarget(task) {
  return Boolean(task?.pg_e1) || isE1WorkspaceExpectedSync(text(task?.pg_workspace_id));
}

/** Seals the draft entry as a new record and returns its content-free stub (not yet published). Throws while locked. */
export async function sealTaskDraft(entry, { keyring = getE1KeyStore() } = {}) {
  const sealedRef = globalThis.crypto.randomUUID();
  const workspaceId = text(entry?.workspace_id);
  const recordId = text(entry?.record_id);
  if (!workspaceId || !recordId) throw new Error('An encrypted task draft needs its workspace and task');
  await keyring.saveSealed(TASK_DRAFT_SEALED_KIND, workspaceId, sealedId(recordId, sealedRef), { ...entry, sealed_ref: sealedRef });
  return {
    e1_sealed: true,
    record_id: recordId,
    workspace_id: workspaceId,
    sealed_ref: sealedRef,
    base_revision_uuid: text(entry.base_revision_uuid),
    saved_at: entry.saved_at || '',
  };
}

/**
 * Opens exactly the record the stub names, for the unlocked identity. Returns the sealed entry, or null when
 * locked, missing (another identity, or no record) or mismatched (another task, workspace or revision).
 */
export async function openTaskDraft(stub, { keyring = getE1KeyStore() } = {}) {
  if (stub?.e1_sealed !== true || !keyring.isUnlocked?.()) return null;
  const ref = text(stub.sealed_ref);
  if (!ref) return null;
  const sealed = await keyring.listSealed(TASK_DRAFT_SEALED_KIND, text(stub.workspace_id)).catch(() => []);
  const value = sealed.find((item) => item.id === sealedId(stub.record_id, ref))?.value;
  if (!value || text(value.sealed_ref) !== ref || text(value.record_id) !== text(stub.record_id)
    || text(value.workspace_id) !== text(stub.workspace_id) || text(value.base_revision_uuid) !== text(stub.base_revision_uuid)) return null;
  return value;
}

/** Removes the sealed record a stub names (only while unlocked; a locked record stays sealed). */
export async function deleteSealedTaskDraft(stub, { keyring = getE1KeyStore() } = {}) {
  if (stub?.e1_sealed !== true || !keyring.isUnlocked?.() || !text(stub.sealed_ref)) return false;
  await keyring.deleteSealed(TASK_DRAFT_SEALED_KIND, text(stub.workspace_id), sealedId(stub.record_id, stub.sealed_ref));
  return true;
}

/**
 * Removes plaintext task drafts of encrypted tasks left by earlier builds. Such a draft carries no authenticated record
 * of whose text it is (the task's current reader proves nothing about who typed an old draft), so it is never sealed,
 * adopted or restored: it is deleted. `expectedWorkspaceId` marks every draft in this workspace database as E1. Only the
 * exact plaintext row read is deleted; standard-workspace drafts are left alone.
 */
export async function purgeLegacyE1TaskDrafts({ db, expectedWorkspaceId = '' } = {}) {
  let purged = 0;
  if (!db?.sync_state || !db?.tasks) return purged;
  const rows = await db.sync_state.filter((row) => String(row?.key || '').startsWith(TASK_DETAIL_DRAFT_PREFIX)
    && row.value && row.value.e1_sealed !== true).toArray();
  for (const row of rows) {
    const recordId = text(row.value.record_id) || row.key.slice(TASK_DETAIL_DRAFT_PREFIX.length);
    const task = await db.tasks.get(recordId);
    const expected = text(expectedWorkspaceId) && (!task || text(task.pg_workspace_id) === text(expectedWorkspaceId));
    if (!isE1TaskDraftTarget(task) && !expected) continue;
    const deleted = await db.transaction('rw', db.sync_state, async () => {
      const current = await db.sync_state.get(row.key);
      if (!current || current.value?.e1_sealed === true || JSON.stringify(current.value) !== JSON.stringify(row.value)) return false;
      await db.sync_state.delete(row.key);
      return true;
    });
    if (deleted) purged += 1;
  }
  return purged;
}
