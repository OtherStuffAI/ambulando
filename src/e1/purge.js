import { createWorkspaceDb } from '../db.js';
import { E1_ROW_STATES } from './errors.js';
import { getE1KeyStore } from './gate.js';
import { sessionIdentityHex } from './workspace-mode.js';
import { e1NoticeFields } from './row-fields.js';

// Local plaintext custody (M2). Decrypted E1 text lives in the normal workspace
// Dexie rows so views and local search work. On lock, logout or identity change
// every decrypted row returns to the fail-closed `pending` notice and its
// decrypted fields are cleared; Dexie hooks recompute the search/index fields
// from the cleared row. The app never writes E1 plaintext to the Cache API (the
// service worker caches only the same-origin app shell and build assets).
//
// Hosted-web limit: custody auto-unlocks on sign-in with an origin-wide,
// non-extractable device key, and decrypted rows stay in IndexedDB while the
// same identity remains signed in and unlocked, including across restarts.
// Anyone with that browser profile and the signed-in session can read them.

const E1_LOCAL_TABLES = Object.freeze([
  { table: 'chat_messages', kind: 'message' },
  { table: 'tasks', kind: 'task' },
  { table: 'documents', kind: 'doc' },
]);

const DECRYPTED_FIELD_RESET = Object.freeze({
  message: { title: '', attachments: [], pg_metadata: {} },
  task: {
    priority: 'sand', pg_metadata: {}, tags: '', source_links: [], references: [], deliverable_links: [], scheduled_for: null,
    predecessor_task_ids: null, flow_id: null, flow_run_id: null, flow_step: null, parent_task_id: null, board_order: null,
  },
  doc: {
    content_blocks: [], content_format: null, editor_state: null, editor_state_format: null, editor_state_version: null,
    content_storage_status: null, content_storage_error: null, pg_metadata: {},
  },
});

/** The patch that returns one decrypted row to its pending, content-free state. */
function pendingE1Patch(kind) {
  return {
    ...DECRYPTED_FIELD_RESET[kind],
    ...e1NoticeFields(kind, E1_ROW_STATES.PENDING),
    e1_state: E1_ROW_STATES.PENDING,
    e1_revision: null,
    e1_reader: null,
    e1_instruction: null,
    e1_instruction_lookup: null,
  };
}

/**
 * Clears decrypted plaintext from one workspace DB. `keepReader` keeps rows the
 * given identity decrypted (used after an identity change to purge only the
 * previous reader's rows); omit it to purge everything.
 */
export async function purgeE1Plaintext(db, { keepReader = '' } = {}) {
  let purged = 0;
  for (const { table, kind } of E1_LOCAL_TABLES) {
    if (!db?.[table]) continue;
    const ids = await db[table]
      .filter((row) => Boolean(row?.pg_e1) && row.e1_state === E1_ROW_STATES.DECRYPTED && (!keepReader || row.e1_reader !== keepReader))
      .primaryKeys();
    if (!ids.length) continue;
    const patch = pendingE1Patch(kind);
    await db.transaction('rw', db[table], async () => {
      for (const id of ids) await db[table].update(id, patch);
    });
    purged += ids.length;
  }
  return purged;
}

/**
 * Lock: persists the custody lock (all tabs/workers), zeroes cached keys and
 * purges decrypted rows from the open workspace DB.
 */
export async function lockE1Custody({ keyring, db }) {
  await keyring.lock();
  return purgeE1Plaintext(db);
}

/**
 * Sign-out: forgets in-memory key material for this context without persisting
 * a lock (the next sign-in is a fresh custody decision) and purges decrypted
 * rows from every known workspace this identity expects to be encrypted.
 */
async function purgeE1PlaintextForSignOut({ keyring, identityHex, workspaces = [], openDb }) {
  keyring.forget();
  const expected = new Set(await keyring.listExpectedWorkspaces(identityHex));
  let purged = 0;
  for (const workspace of workspaces) {
    if (!expected.has(workspace?.workspaceId) || !workspace?.workspaceKey) continue;
    const db = openDb(workspace.workspaceKey);
    try {
      purged += await purgeE1Plaintext(db);
    } finally {
      db.close?.();
    }
  }
  return purged;
}

/** Sign-out wiring for an app store (`session`, `currentWorkspace`, `knownWorkspaces`). */
export async function purgeE1PlaintextForStoreSignOut(store, { keyring = getE1KeyStore(), openDb = createWorkspaceDb } = {}) {
  const identityHex = sessionIdentityHex(store?.session?.npub);
  if (!identityHex) {
    keyring.forget();
    return 0;
  }
  const byKey = new Map();
  for (const workspace of [store?.currentWorkspace, ...(store?.knownWorkspaces || [])]) {
    if (workspace?.workspaceKey && !byKey.has(workspace.workspaceKey)) byKey.set(workspace.workspaceKey, workspace);
  }
  return purgeE1PlaintextForSignOut({ keyring, identityHex, workspaces: [...byKey.values()], openDb });
}
