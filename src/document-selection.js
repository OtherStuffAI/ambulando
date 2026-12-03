import { getE1KeyStore } from './e1/gate.js';

const DOCUMENT_CONTENT_FIELDS = [
  'content',
  'content_format',
  'content_blocks',
  'editor_state',
  'editor_state_format',
  'editor_state_version',
  'content_storage_object_id',
  'content_storage_format',
  'content_storage_content_type',
  'content_size_bytes',
  'content_sha256_hex',
  'content_storage_status',
  'content_storage_error',
  'pg_canonical_version_id',
  'pg_canonical_storage_object_id',
  'pg_canonical_body_sha256_hex',
  'pg_canonical_size_bytes',
];

// Fields a verified decrypt sets on an encrypted document row (src/e1/materialize.js applyE1Payload).
const E1_DECRYPTED_DOCUMENT_FIELDS = [
  'title',
  'content',
  'content_format',
  'content_blocks',
  'editor_state',
  'editor_state_format',
  'editor_state_version',
  'content_storage_status',
  'content_storage_error',
  'pg_metadata',
  'pg_created_by_actor_npub',
  'e1_state',
  'e1_revision',
  'e1_reader',
  'e1_author_npub',
];

function e1RevisionId(document = {}) {
  return String(document?.pg_e1?.m_event?.id || '').trim();
}

// The identity whose unlocked custody may keep a decrypted copy in this context (worker or page).
function unlockedE1Reader() {
  const keys = getE1KeyStore();
  return keys.isUnlocked?.() ? String(keys.currentIdentity?.() || '') : '';
}

function isE1Document(document = {}) {
  return Boolean(document?.pg_e1 || document?.e1_state);
}

function hasCompleteDocumentContent(document = {}) {
  if (document.content_storage_status === 'loaded') return true;
  if (document.content_storage_object_id && ['remote', 'error', 'loading'].includes(document.content_storage_status)
    && !document.content_sha256_hex) return false;
  if (Array.isArray(document.content_blocks) && document.content_blocks.length > 0) return true;
  return document.editor_state?.type === 'doc';
}

function documentVersion(document = {}) {
  const version = Number(document?.version ?? document?.row_version ?? 0);
  return Number.isFinite(version) ? version : 0;
}

export function preferNewerDocumentRow(current = null, incoming = null) {
  if (!current || !incoming) return incoming;
  if (String(current.record_id || '') !== String(incoming.record_id || '')) return incoming;
  if (documentVersion(current) > documentVersion(incoming)) return current;
  return incoming;
}

export function documentLinkViewState(commentId = null) {
  const selectedCommentId = String(commentId || '').trim() || null;
  return {
    commentId: selectedCommentId,
    showComments: Boolean(selectedCommentId),
  };
}

export function preserveHydratedDocumentContent(current = null, incoming = null) {
  const newest = preferNewerDocumentRow(current, incoming);
  if (newest !== incoming) return newest;
  if (!current || !incoming) return incoming;
  if (String(current.record_id || '') !== String(incoming.record_id || '')) return incoming;
  // Encrypted documents: decrypted content belongs to one signed revision. It is kept only for a
  // pending re-delivery of that exact revision, with its verified fields. An explicit outcome (locked,
  // failed, unsupported, or a lock/sign-out/identity purge) wins, and storage/content merges never apply.
  if (isE1Document(current) || isE1Document(incoming)) {
    const revision = e1RevisionId(incoming);
    const sameRevision = Boolean(revision) && revision === e1RevisionId(current);
    // A purge stays in force for its revision until a new verified decrypt, so a re-delivery that
    // races the purge cannot bring the cleared copy back.
    if (sameRevision && current.e1_purged === true && current.e1_state !== 'decrypted' && incoming.e1_state === 'pending') {
      return incoming.e1_purged === true ? incoming : { ...incoming, e1_purged: true };
    }
    if (!sameRevision || current.e1_state !== 'decrypted' || incoming.e1_state !== 'pending' || incoming.e1_purged === true) return incoming;
    // Only unlocked custody of the same reader that decrypted it may keep the copy.
    const reader = unlockedE1Reader();
    if (!reader || current.e1_reader !== reader) return incoming;
    return E1_DECRYPTED_DOCUMENT_FIELDS.reduce((merged, field) => {
      merged[field] = current[field];
      return merged;
    }, { ...incoming });
  }
  const sameStorage = current.content_storage_object_id
    && current.content_storage_object_id === incoming.content_storage_object_id
    && (!incoming.content_sha256_hex || !current.content_sha256_hex || current.content_sha256_hex === incoming.content_sha256_hex);
  if (documentVersion(current) !== documentVersion(incoming) && !sameStorage) return incoming;
  if (!hasCompleteDocumentContent(current)) return incoming;
  if (hasCompleteDocumentContent(incoming) && incoming.content_storage_status !== 'error') return incoming;
  if (
    current.content_storage_object_id
    && incoming.content_storage_object_id
    && current.content_storage_object_id !== incoming.content_storage_object_id
  ) return incoming;

  return DOCUMENT_CONTENT_FIELDS.reduce((merged, field) => {
    merged[field] = field === 'pg_canonical_version_id' ? (incoming[field] || `${incoming.record_id}:${documentVersion(incoming)}`) : current[field];
    return merged;
  }, { ...incoming });
}

export function applySelectedDocumentUpdate(store, document = null) {
  const recordId = String(store.selectedDocId || '').trim();
  if (!recordId) return;
  const nextDocuments = store.documents.filter((item) => item?.record_id !== recordId);
  if (document && document.record_state !== 'deleted') {
    nextDocuments.push(document);
  }
  store.applyDocuments(nextDocuments);
  if (!store.selectedDocument) {
    store.loadDocEditorFromSelection();
  }
}
