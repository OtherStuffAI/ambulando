import { createWorkspaceDb } from '../db.js';
import { E1_ROW_STATES } from './errors.js';
import { getE1KeyStore } from './gate.js';
import { sessionIdentityHex } from './workspace-mode.js';
import { e1NoticeFields } from './row-fields.js';
import { sealLegacyE1DocumentDrafts } from './document-drafts.js';
import { purgeLegacyE1TaskDrafts } from './task-drafts.js';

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
  // `e1_purged` marks the purge as an explicit outcome: local merges never restore this revision's
  // decrypted copy over it (src/document-selection.js). The next verified decrypt clears it.
  doc: {
    content_blocks: [], content_format: null, editor_state: null, editor_state_format: null, editor_state_version: null,
    content_storage_status: null, content_storage_error: null, pg_metadata: {}, e1_purged: true,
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
    e1_author_npub: null,
    e1_instruction: null,
    e1_instruction_lookup: null,
  };
}

const E1_KIND_BY_RECORD_TYPE = Object.freeze({ message: 'message', task: 'task', doc: 'doc' });

function purgedInMemoryRow(row) {
  const kind = E1_KIND_BY_RECORD_TYPE[row?.pg_record_type];
  if (!kind || !row.pg_e1 || row.e1_state !== E1_ROW_STATES.DECRYPTED) return row;
  return { ...row, ...pendingE1Patch(kind) };
}

/** A result value (a row, a list of rows, or an object holding them) with decrypted E1 rows purged. */
export function purgeE1PlaintextValue(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 3) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((entry) => {
      const purged = purgeE1PlaintextValue(entry, depth + 1);
      if (purged !== entry) changed = true;
      return purged;
    });
    return changed ? next : value;
  }
  if (value.record_id) return purgedInMemoryRow(value);
  let changed = false;
  const next = { ...value };
  for (const [key, entry] of Object.entries(value)) {
    const purged = purgeE1PlaintextValue(entry, depth + 1);
    if (purged !== entry) { next[key] = purged; changed = true; }
  }
  return changed ? next : value;
}

function purgeRowList(list) {
  let changed = 0;
  const next = list.map((row) => {
    const purged = purgedInMemoryRow(row);
    if (purged !== row) changed += 1;
    return purged;
  });
  return { next, changed };
}

/**
 * Lock also clears decrypted rows held in memory by an app store, so it does not depend on
 * which section's live queries are running (Settings, where Lock lives, has none for records).
 * Only writable data properties are touched: arrays of rows, single rows and id -> rows maps.
 */
export function purgeE1PlaintextInMemory(target) {
  let purged = 0;
  if (!target || typeof target !== 'object') return purged;
  for (const key of Object.keys(target)) {
    const descriptor = Object.getOwnPropertyDescriptor(target, key);
    if (!descriptor || !('value' in descriptor) || !descriptor.writable) continue;
    const value = descriptor.value;
    if (Array.isArray(value)) {
      const { next, changed } = purgeRowList(value);
      if (changed) { target[key] = next; purged += changed; }
    } else if (value && typeof value === 'object' && value.record_id) {
      const next = purgedInMemoryRow(value);
      if (next !== value) { target[key] = next; purged += 1; }
    } else if (value && typeof value === 'object' && Object.values(value).some(Array.isArray)) {
      let changedAny = 0;
      const nextMap = {};
      for (const [entryKey, entry] of Object.entries(value)) {
        if (!Array.isArray(entry)) { nextMap[entryKey] = entry; continue; }
        const { next, changed } = purgeRowList(entry);
        nextMap[entryKey] = next;
        changedAny += changed;
      }
      if (changedAny) { target[key] = nextMap; purged += changedAny; }
    }
  }
  return purged;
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
export async function lockE1Custody({ keyring, db, reportDrafts = null, expectedWorkspaceId = '' }) {
  // Plaintext encrypted-document drafts from earlier builds are sealed while custody is still unlocked.
  const drafts = await sealLegacyE1DocumentDrafts({ db, keyring }).catch(() => ({ sealed: 0, unmigrated: 0, failed: true }));
  reportDrafts?.(drafts);
  // Plaintext encrypted-task drafts from earlier builds have no provable owner: they are removed, never sealed.
  await purgeLegacyE1TaskDrafts({ db, expectedWorkspaceId }).catch(() => null);
  await keyring.lock();
  return purgeE1Plaintext(db);
}

/**
 * Sign-out: forgets in-memory key material for this context without persisting
 * a lock (the next sign-in is a fresh custody decision) and purges decrypted
 * rows from every known workspace this identity expects to be encrypted.
 */
async function purgeE1PlaintextForSignOut({ keyring, identityHex, workspaces = [], openDb }) {
  let purged = 0;
  try {
    const expected = new Set(await keyring.listExpectedWorkspaces(identityHex));
    for (const workspace of workspaces) {
      if (!expected.has(workspace?.workspaceId) || !workspace?.workspaceKey) continue;
      const db = openDb(workspace.workspaceKey);
      try {
        // Seal earlier builds' plaintext encrypted-document drafts before custody is forgotten.
        await sealLegacyE1DocumentDrafts({ db, keyring }).catch(() => null);
        // Plaintext encrypted-task drafts from earlier builds are removed, never sealed.
        await purgeLegacyE1TaskDrafts({ db, expectedWorkspaceId: workspace.workspaceId }).catch(() => null);
        purged += await purgeE1Plaintext(db);
      } finally {
        db.close?.();
      }
    }
  } finally {
    keyring.forget();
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
