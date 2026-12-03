import { nip19 } from 'nostr-tools';
import { decodeDocumentContent } from '../docs/stored-content.js';
import { resolveStoredDocumentContent, taskMetadataFields } from '../pg-read-hydrator.js';
import { explicitMentionRecipients, instructionStateFromRowEcho, openE1Record } from './content.js';
import { E1_ROW_STATES } from './errors.js';
import { e1NoticeFields, quarantineUnsignedE1Row } from './row-fields.js';

// Verify/decrypt pass over materialised encrypted rows. Rows arrive from the
// mappers as `pending` (see row-fields.js); this pass binds each to its route
// context, verifies M and the container digest, decrypts with a held epoch key
// and writes plaintext into the local Dexie row so normal views and local
// search work. Rows that cannot be opened keep empty text plus a state.

const TABLES = Object.freeze([
  { table: 'chat_messages', family: 'message', kind: 'message' },
  { table: 'tasks', family: 'task', kind: 'task' },
  { table: 'documents', family: 'document', kind: 'doc' },
]);

const RETRYABLE_STATES = new Set([E1_ROW_STATES.PENDING, E1_ROW_STATES.MISSING_KEY, E1_ROW_STATES.LOCKED]);

function text(value) {
  return String(value ?? '').trim();
}

function npubToHex(npub) {
  try {
    const decoded = nip19.decode(text(npub));
    return decoded.type === 'npub' ? decoded.data : '';
  } catch {
    return '';
  }
}

export function routeForRow(kind, row) {
  if (kind === 'message') {
    const threadId = text(row.pg_thread_id);
    return {
      workspaceId: text(row.pg_workspace_id),
      recordId: text(row.record_id),
      channelId: text(row.channel_id),
      scopeId: text(row.pg_scope_id),
      threadId,
      threadMode: threadId ? (row.parent_message_id ? 'reply' : 'root') : 'none',
    };
  }
  return {
    workspaceId: text(row.pg_workspace_id),
    recordId: text(row.record_id),
    channelId: text(row.pg_channel_id),
    scopeId: text(row.scope_id),
    threadId: '',
    threadMode: 'none',
  };
}

/**
 * Server actor claims are compared with the signed M author whenever the server
 * states one; a claim that does not decode is a mismatch, never "no claim".
 * Messages are create-only in the pilot, so their sender must match every
 * revision; task/doc creators only bind create revisions (later revisions may be
 * written by other members). Display always uses the verified M author.
 */
function authorClaims(kind, row) {
  const claimed = text(row.pg_e1_claimed_author_npub);
  const hex = claimed ? (npubToHex(claimed) || 'invalid') : '';
  return kind === 'message' ? { expectedAuthorPubkey: hex } : { expectedCreatorPubkey: hex };
}

// Encode is as strict as decode: only canonical lowercase 64-hex pubkeys become npubs.
function npubFromHex(hex) {
  return /^[0-9a-f]{64}$/.test(hex || '') ? nip19.npubEncode(hex) : '';
}

function ownInstructionState(row, opened, readerHex) {
  if (!readerHex || readerHex !== opened.revision.author_pubkey) return { e1_instruction: null, e1_instruction_lookup: null };
  const echoed = instructionStateFromRowEcho(row.pg_e1);
  if (echoed) return { e1_instruction: echoed, e1_instruction_lookup: null };
  const addressedAgent = explicitMentionRecipients(opened.payload.body).length > 0;
  return { e1_instruction: null, e1_instruction_lookup: addressedAgent ? 'pending' : null };
}

/** Applies a verified payload to the local row shape the existing UI renders. */
export function applyE1Payload(kind, row, opened, { readerHex = '' } = {}) {
  const base = { e1_state: opened.state, e1_revision: opened.revision };
  if (opened.state !== E1_ROW_STATES.DECRYPTED) return { ...row, ...e1NoticeFields(kind, opened.state), ...base };
  const { payload } = opened;
  const authorNpub = npubFromHex(opened.revision.author_pubkey);
  base.e1_reader = readerHex || null;
  base.e1_author_npub = authorNpub;
  if (kind !== 'message' && opened.revision.operation === 'create') base.pg_created_by_actor_npub = authorNpub;
  if (kind === 'message') {
    const isThreadSource = Boolean(row.pg_thread_id) && !row.parent_message_id;
    return {
      ...row,
      ...base,
      sender_npub: authorNpub,
      // The author sees the server-recorded outcome of their own agent instruction:
      // from the row echo when present, otherwise from an author receipt lookup
      // (src/e1/instruction-receipts.js) for revisions that addressed an agent.
      ...ownInstructionState(row, opened, readerHex),
      body: payload.body.trim(),
      title: isThreadSource ? (payload.thread_title.trim() || payload.body.trim() || 'Untitled thread') : '',
      pg_metadata: { ...payload.metadata, mentions: payload.mentions },
    };
  }
  if (kind === 'task') {
    return {
      ...row,
      ...base,
      title: payload.title.trim() || 'Untitled task',
      description: payload.description.trim(),
      priority: payload.priority || 'sand',
      ...taskMetadataFields(payload.metadata),
      pg_metadata: { ...payload.metadata, mentions: payload.mentions },
    };
  }
  // Encrypted bodies must use the existing document_content_v1 format; no raw-text fallback.
  if (!decodeDocumentContent(payload.body)) {
    return { ...row, ...e1NoticeFields(kind, E1_ROW_STATES.UNSUPPORTED), e1_state: E1_ROW_STATES.UNSUPPORTED, e1_revision: null };
  }
  const resolved = resolveStoredDocumentContent(payload.body, row);
  return {
    ...row,
    ...base,
    ...resolved,
    title: payload.title.trim() || 'Untitled document',
    content_storage_status: 'loaded',
    content_storage_error: null,
    e1_purged: false,
    pg_metadata: { ...payload.metadata, mentions: payload.mentions },
  };
}

export async function decryptE1Row(kind, row, { keyring, downloadStorageObject, readerHex = '' }) {
  const family = TABLES.find((entry) => entry.kind === kind).family;
  let containerBytes = null;
  if (kind === 'doc') {
    // Without a body transport (materialisation worker) documents decrypt on open.
    if (typeof downloadStorageObject !== 'function') return row;
    const objectId = text(row.pg_e1?.storage_object_id);
    if (!objectId) return applyE1Payload(kind, row, { state: E1_ROW_STATES.VERIFY_FAILED, payload: null, revision: null });
    try {
      containerBytes = await downloadStorageObject(objectId);
    } catch {
      // Transport failure: stay pending so the next pass retries.
      return row;
    }
  }
  const opened = await openE1Record({
    family,
    metadataE1: row.pg_e1,
    route: routeForRow(kind, row),
    keyring,
    containerBytes,
    ...authorClaims(kind, row),
  });
  return applyE1Payload(kind, row, opened, { readerHex });
}

/**
 * Expected-encrypted workspace sweep (H3): rows of qualified families that
 * arrived before the expectation existed and carry no E1 metadata are
 * quarantined as verify_failed, removing their content from views and search.
 */
export async function quarantineUnsignedE1Rows({ db, workspaceId }) {
  let quarantined = 0;
  for (const { table, kind } of TABLES) {
    const rows = await db[table]
      .filter((row) => row?.pg_workspace_id === workspaceId && !row.pg_e1 && row.e1_state !== E1_ROW_STATES.VERIFY_FAILED)
      .toArray();
    for (const row of rows) {
      const next = quarantineUnsignedE1Row(kind, row);
      const patch = Object.fromEntries(Object.keys(next).filter((key) => next[key] !== row[key]).map((key) => [key, next[key]]));
      await db.transaction('rw', db[table], async () => {
        const current = await db[table].get(row.record_id);
        // A row that gained E1 metadata meanwhile is handled by the decrypt pass instead.
        if (!current || current.pg_e1) return;
        await db[table].update(row.record_id, patch);
      });
      quarantined += 1;
    }
  }
  return quarantined;
}

/**
 * Decrypts every retryable encrypted row in the open workspace DB. Safe to run
 * repeatedly (after sync bundles, unlock or grant install).
 */
export async function runE1DecryptPass({ db, keyring, downloadStorageObject = null, workspaceId = '', readerHex = '' }) {
  const counts = { decrypted: 0, unavailable: 0 };
  for (const { table, kind } of TABLES) {
    const rows = await db[table]
      .filter((row) => Boolean(row?.pg_e1) && RETRYABLE_STATES.has(row.e1_state)
        && (!workspaceId || row.pg_workspace_id === workspaceId))
      .toArray();
    // Encrypted rows from the server: never allow later plaintext writes here.
    for (const workspace of new Set(rows.map((row) => row.pg_workspace_id).filter(Boolean))) {
      if (!(await keyring.hasWorkspace(workspace))) await keyring.markEncryptedObserved(workspace);
    }
    for (const row of rows) {
      const next = await decryptE1Row(kind, row, { keyring, downloadStorageObject, readerHex });
      if (next === row) continue;
      const patch = Object.fromEntries(Object.keys(next).filter((key) => next[key] !== row[key]).map((key) => [key, next[key]]));
      // Only patch the exact revision we decrypted; a newer sync wins.
      await db.transaction('rw', db[table], async () => {
        const current = await db[table].get(row.record_id);
        if (!current || current.pg_e1?.m_event?.id !== row.pg_e1?.m_event?.id) return;
        await db[table].update(row.record_id, patch);
      });
      if (next.e1_state === E1_ROW_STATES.DECRYPTED) counts.decrypted += 1;
      else counts.unavailable += 1;
    }
  }
  return counts;
}

/**
 * Document open path: the body route already returns the stored container, so
 * decrypt it directly; otherwise fetch the encrypted object by id.
 */
export async function decryptE1DocumentForHydration(row, bodyResult, deps = {}) {
  const { getE1KeyStore, isE1PilotEnabled } = await import('./gate.js');
  if (!isE1PilotEnabled(deps.env)) return applyE1Payload('doc', row, { state: E1_ROW_STATES.UNSUPPORTED, payload: null, revision: null });
  const keyring = deps.e1Keyring || getE1KeyStore();
  const { sessionIdentityHex } = await import('./workspace-mode.js');
  if (deps.sessionNpub) await keyring.ensureIdentity(sessionIdentityHex(deps.sessionNpub));
  const encoded = text(bodyResult?.body?.base64_data);
  const download = encoded
    ? async () => Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))
    : (deps.downloadStorageObject || (await import('../api.js')).downloadStorageObject);
  return decryptE1Row('doc', row, { keyring, downloadStorageObject: download, readerHex: keyring.currentIdentity?.() || '' });
}
