import { getE1KeyStore } from './gate.js';
import { isE1WorkspaceExpectedSync } from './workspace-mode.js';

// Local document drafts of encrypted (E1) documents hold decrypted server content: the
// draft body is the server body plus the user's edits, and the base, review, preserved
// and recovery copies are server rows. Their full row is sealed with the existing
// custody protector (`saveSealed`, kind `doc_draft`, AAD bound to identity, workspace
// and document); Dexie keeps only a content-free stub. Protection is the custody
// level: the device key is non-extractable but stays on the device, so this removes
// plaintext at rest and binds the draft to the identity behind the app lock. It is not
// protection against same-origin code holding the browser profile.

export const DOC_DRAFT_SEALED_KIND = 'doc_draft';

// Content-free fields kept in Dexie: indexes, draft lifecycle and fences.
const STUB_FIELDS = ['draft_key', 'workspace_id', 'document_id', 'recovery_id', 'dirty_at', 'updated_at', 'draft_status', 'draft_revision'];

// Every seal is a new sealed record, `<document>:<sealed_ref>` (inside the existing kind and AAD,
// which bind identity, workspace and this id), so a seal never overwrites another revision. The
// stub names the exact record and revision; a superseded record is deleted only after its
// replacement stub is published.
function sealedId(documentId, sealedRef) {
  return `${text(documentId)}:${text(sealedRef)}`;
}

function text(value) {
  return String(value ?? '').trim();
}

function hasE1Base(row) {
  return Boolean(row?.base_document?.pg_e1 || row?.base_document?.e1_state)
    || (Array.isArray(row?.preserved_copies) && row.preserved_copies.some((copy) => copy?.base_document?.pg_e1));
}

/** Whether a draft row belongs to an encrypted document and must never be stored as plaintext. */
export function isE1DocumentDraft(row) {
  return row?.e1_sealed === true || row?.e1_document === true || hasE1Base(row) || isE1WorkspaceExpectedSync(text(row?.workspace_id));
}

export function sealedDraftStub(row, { preservedCount = 0, sealedRef = '' } = {}) {
  const stub = { e1_sealed: true, preserved_count: preservedCount, sealed_ref: sealedRef };
  for (const field of STUB_FIELDS) if (row?.[field] !== undefined) stub[field] = row[field];
  return stub;
}

/**
 * Seals the full row as a new record for the unlocked identity and returns its stub (not yet
 * published). Throws while custody is locked instead of writing plaintext.
 */
export async function sealDocumentDraft(row, { keyring = getE1KeyStore() } = {}) {
  const sealedRef = globalThis.crypto.randomUUID();
  const value = { ...row, e1_sealed: undefined, preserved_count: undefined, sealed_ref: sealedRef };
  await keyring.saveSealed(DOC_DRAFT_SEALED_KIND, text(row.workspace_id), sealedId(row.document_id, sealedRef), value);
  return sealedDraftStub(row, { preservedCount: Array.isArray(row.preserved_copies) ? row.preserved_copies.length : 0, sealedRef });
}

/**
 * Opens exactly the record the stub names. `state` is `opened`, `locked`, `missing` (another
 * identity, or no record) or `mismatch` (the record is not this stub's revision, document or
 * workspace). Only `opened` returns the draft; nothing is deleted on any other state.
 */
export async function inspectDocumentDraft(stub, { keyring = getE1KeyStore() } = {}) {
  if (!keyring.isUnlocked?.()) return { state: 'locked', draft: null };
  const ref = text(stub?.sealed_ref);
  if (!ref) return { state: 'missing', draft: null };
  const sealed = await keyring.listSealed(DOC_DRAFT_SEALED_KIND, text(stub?.workspace_id)).catch(() => []);
  const entry = sealed.find((item) => item.id === sealedId(stub?.document_id, ref));
  if (!entry) return { state: 'missing', draft: null };
  const value = entry.value || {};
  if (text(value.sealed_ref) !== ref || text(value.draft_revision) !== text(stub?.draft_revision)
    || text(value.document_id) !== text(stub?.document_id) || text(value.workspace_id) !== text(stub?.workspace_id)) {
    console.warn('[e1] sealed document draft does not match its stub; it is kept unopened', { document_id: stub?.document_id });
    return { state: 'mismatch', draft: null };
  }
  return { state: 'opened', draft: { ...value, ...sealedDraftStub(stub, { preservedCount: stub?.preserved_count || 0, sealedRef: ref }), e1_sealed: true } };
}

/** The sealed row for this identity and exact revision, or null. */
export async function openDocumentDraft(stub, options = {}) {
  return (await inspectDocumentDraft(stub, options)).draft;
}

export async function deleteSealedDocumentDraft(workspaceId, documentId, sealedRef, { keyring = getE1KeyStore() } = {}) {
  if (!keyring.isUnlocked?.() || !text(sealedRef)) return false;
  await keyring.deleteSealed(DOC_DRAFT_SEALED_KIND, text(workspaceId), sealedId(documentId, sealedRef));
  return true;
}

/** Removes the record a replaced stub named, after the replacement is published. */
export async function deleteSupersededSealedDraft(replaced, published, options = {}) {
  const ref = text(replaced?.e1_sealed === true ? replaced.sealed_ref : '');
  if (!ref || ref === text(published?.sealed_ref)) return false;
  return deleteSealedDocumentDraft(replaced.workspace_id, replaced.document_id, ref, options).catch(() => false);
}

function draftReader(row) {
  const readers = [row?.base_document?.e1_reader, ...(row?.preserved_copies || []).map((copy) => copy?.base_document?.e1_reader)]
    .map(text).filter(Boolean);
  return new Set(readers);
}

/**
 * Seals plaintext E1 drafts left by earlier builds while custody is still unlocked
 * (before lock, forget or sign-out). A draft is sealed only for the identity that
 * decrypted its base. A draft with no recorded reader, or another reader, cannot be
 * attributed and is left as it is (never deleted) and reported as unmigrated.
 */
export async function sealLegacyE1DocumentDrafts({ db, keyring = getE1KeyStore() } = {}) {
  const result = { sealed: 0, unmigrated: 0 };
  if (!db?.document_drafts) return result;
  const identity = keyring.isUnlocked?.() ? text(keyring.currentIdentity?.()) : '';
  const rows = await db.document_drafts.filter((row) => row?.e1_sealed !== true && isE1DocumentDraft(row)).toArray();
  for (const row of rows) {
    const readers = draftReader(row);
    if (!identity || readers.size !== 1 || !readers.has(identity)) {
      result.unmigrated += 1;
      continue;
    }
    try {
      // A new record: this seal can never overwrite a newer draft written meanwhile.
      const stub = await sealDocumentDraft(row, { keyring });
      // Publish only over the exact legacy row that was sealed.
      const outcome = await db.transaction('rw', db.document_drafts, async () => {
        const current = await db.document_drafts.get(row.draft_key);
        if (current && current.e1_sealed !== true && current.draft_revision === row.draft_revision && current.updated_at === row.updated_at) {
          await db.document_drafts.put(stub);
          return 'published';
        }
        return current && current.e1_sealed !== true ? 'changed' : 'superseded';
      });
      if (outcome === 'published') result.sealed += 1;
      else {
        // The row changed meanwhile; only this migration's own unpublished record is removed.
        await deleteSealedDocumentDraft(row.workspace_id, row.document_id, stub.sealed_ref, { keyring }).catch(() => false);
        if (outcome === 'changed') result.unmigrated += 1;
        else result.superseded = (result.superseded || 0) + 1;
      }
    } catch {
      // Fail closed: the plaintext row stays (not claimed purged) until a later unlocked pass seals it.
      result.unmigrated += 1;
    }
  }
  return result;
}
