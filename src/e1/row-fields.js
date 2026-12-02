import { E1_ROW_STATES, e1RowStateNotice } from './errors.js';
import { isE1WorkspaceExpectedSync, noteE1RowObserved } from './workspace-mode.js';

// Fail-closed marking for encrypted rows. Every Tower mapper passes its output
// through `markE1Row`, so no call site can surface the server placeholder or
// ciphertext as text: encrypted fields hold a neutral state notice with
// `e1_state: 'pending'` until the decrypt pass verifies and decrypts them.
// Rows without a verified `e1_revision` cannot be edited, so a notice is never
// re-encrypted as content.

function e1MetadataOf(raw) {
  const metadata = raw?.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const e1 = metadata.e1;
  return e1 && typeof e1 === 'object' && !Array.isArray(e1) ? e1 : null;
}

function withoutE1(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return {};
  const { e1: _e1, ...rest } = metadata;
  return rest;
}

/** Display-only placeholder fields for an encrypted row in a non-decrypted state. */
export function e1NoticeFields(kind, state) {
  const notice = e1RowStateNotice(state);
  if (kind === 'message') return { body: notice, title: '' };
  if (kind === 'task') return { title: notice, description: '' };
  return { title: notice, content: '' };
}

// The encrypted container is fetched by the decrypt pass, never decoded as text.
const CLEARED_DOC_FIELDS = {
  content_blocks: [],
  editor_state: null,
  content_storage_object_id: null,
  content_storage_status: null,
};

// Content-bearing local fields per qualified family. A quarantined row keeps
// only structural identity/routing so nothing unsigned reaches views, local
// search or agent context.
const CONTENT_FIELDS = Object.freeze({
  message: { attachments: [], pg_metadata: {} },
  task: {
    pg_metadata: {}, tags: '', source_links: [], references: [], deliverable_links: [], scheduled_for: null,
    predecessor_task_ids: null, flow_id: null, flow_run_id: null, flow_step: null, parent_task_id: null, board_order: null,
  },
  doc: { ...CLEARED_DOC_FIELDS, pg_metadata: {}, content_sha256_hex: null, content_size_bytes: null },
});

/**
 * Expected-E1 workspace, qualified family, no `metadata.e1`: unsigned or
 * plaintext content from the host. It is shown as verify_failed, never as
 * authentic content (the pilot is greenfield; there is no historical exception).
 */
export function quarantineUnsignedE1Row(kind, row) {
  return {
    ...row,
    ...CONTENT_FIELDS[kind],
    ...e1NoticeFields(kind, E1_ROW_STATES.VERIFY_FAILED),
    pg_e1: null,
    e1_state: E1_ROW_STATES.VERIFY_FAILED,
    e1_unsigned: true,
    e1_revision: null,
  };
}

function text(value) {
  return String(value ?? '').trim();
}

/**
 * The server's own actor claim for an E1 row, from explicit server fields only.
 * Local fallbacks (for example the signed-in account used when a response omits
 * the sender) are never treated as a claim.
 */
function claimedAuthorNpub(kind, row, raw) {
  const explicit = text(raw?.sender_npub || raw?.created_by_actor_npub || raw?.created_by_npub || raw?.creator_npub || raw?.actor_npub);
  if (explicit) return explicit;
  if (kind === 'message' && text(raw?.created_by_actor_id || raw?.actor_id)) return text(row.sender_npub);
  if (kind === 'task') return text(row.pg_created_by_actor_npub);
  return '';
}

export function markE1Row(kind, row, raw) {
  if (!row) return row;
  const e1 = e1MetadataOf(raw);
  if (!e1) return isE1WorkspaceExpectedSync(row.pg_workspace_id) ? quarantineUnsignedE1Row(kind, row) : row;
  noteE1RowObserved(row.pg_workspace_id);
  return {
    ...row,
    ...(kind === 'doc' ? CLEARED_DOC_FIELDS : {}),
    ...e1NoticeFields(kind, E1_ROW_STATES.PENDING),
    pg_metadata: withoutE1(row.pg_metadata),
    pg_e1: e1,
    pg_e1_claimed_author_npub: claimedAuthorNpub(kind, row, raw),
    e1_state: E1_ROW_STATES.PENDING,
    e1_revision: null,
  };
}

// Families the pilot does not encrypt (comments, files, audio notes, reactions)
// cannot be authentic content in an encrypted workspace: NStack refuses those
// writes there. A row of such a family is hidden and its text cleared before
// Dexie. Thread rows stay as structure only (their titles are not trusted).
const UNQUALIFIED_TEXT_FIELDS = ['body', 'title', 'content', 'description', 'summary', 'transcript', 'emoji', 'emoji_shortcode', 'display_name'];

export function hideUnqualifiedE1Row(kind, row) {
  if (!row || !isE1WorkspaceExpectedSync(row.pg_workspace_id)) return row;
  if (kind === 'thread') {
    return { ...row, title: 'Thread', body: 'Thread', pg_metadata: {}, pg_thread_has_explicit_title: false, e1_unqualified: true };
  }
  const cleared = Object.fromEntries(UNQUALIFIED_TEXT_FIELDS.filter((key) => key in row).map((key) => [key, '']));
  return {
    ...row,
    ...cleared,
    ...('pg_metadata' in row ? { pg_metadata: {} } : {}),
    ...('metadata' in row ? { metadata: {} } : {}),
    ...('attachments' in row ? { attachments: [] } : {}),
    ...('storage_object_id' in row ? { storage_object_id: null } : {}),
    record_state: 'deleted',
    e1_state: E1_ROW_STATES.UNSUPPORTED,
    e1_unqualified: true,
  };
}
