import { nip19 } from 'nostr-tools';
import { getE1KeyStore } from './gate.js';

// Workspace encryption state for (signed-in identity, workspace), resolved before
// any write and independent of the pilot build flag:
//
//   encrypted  sticky local expectation (creator pin, invite anchor, observed E1
//              row, server-advertised encrypted mode). Never reverts on server
//              omission, replay, rollback or flag changes.
//   standard   explicit positive resolution only: an E1-capable server states
//              `e1.mode = "standard"`, or the workspace capability list is present
//              and does not include the E1 capability (a server that cannot host
//              E1 workspaces: legacy-standard compatibility).
//   unknown    anything else (no identity, no capability list, E1 capability
//              without a mode, malformed state). Unknown refuses every write.
//
// Server statements are advisory. "Encrypted" is acted on immediately and made
// sticky; "standard" is accepted only for a workspace with no local E1 state.
// First-contact limit: a malicious host can still describe an encrypted
// workspace as standard to a device that holds no E1 state for it at all. Only
// a trusted bootstrap (creator pin, invite anchor) or device-link/recovery closes
// that gap; this module never infers trust from silence, errors or timeouts.

const E1_WORKSPACE_CAPABILITY = 'workspace_e1_v1';
export const E1_WORKSPACE_STATES = Object.freeze({ ENCRYPTED: 'encrypted', STANDARD: 'standard', UNKNOWN: 'unknown' });

// Capability present on every Tower PG workspace summary/descriptor. Its presence
// makes the list a positive server statement rather than an empty default.
const PG_WORKSPACE_CAPABILITY = 'pg_workspace_sync';
const ENCRYPTED_MODES = new Set(['encrypted_active', 'encrypted_paused', 'converting']);
const HEX64 = /^[0-9a-f]{64}$/;

function text(value) {
  return String(value ?? '').trim();
}

export function sessionIdentityHex(sessionNpub) {
  try {
    const decoded = nip19.decode(text(sessionNpub));
    return decoded.type === 'npub' && HEX64.test(decoded.data) ? decoded.data : '';
  } catch {
    return '';
  }
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function capabilityList(workspace) {
  const lists = [workspace?.capabilities, plainObject(workspace?.pgDescriptor)?.capabilities].filter(Array.isArray);
  if (!lists.length) return null;
  const values = lists.flat();
  if (!values.every((value) => typeof value === 'string')) return null;
  return values;
}

/** The server's advisory E1 statement for a workspace entry (summary or descriptor). */
function serverE1Statement(workspace) {
  const capabilities = capabilityList(workspace);
  if (!capabilities || !capabilities.includes(PG_WORKSPACE_CAPABILITY)) return { kind: 'silent' };
  if (!capabilities.includes(E1_WORKSPACE_CAPABILITY)) return { kind: 'legacy_standard' };
  // Descriptor and summary blocks (`e1`, alias `encryption`): any encrypted statement wins.
  const descriptor = plainObject(workspace?.pgDescriptor);
  const modes = [descriptor?.e1, descriptor?.encryption, workspace?.e1, workspace?.encryption]
    .map((block) => text(plainObject(block)?.mode))
    .filter(Boolean);
  const encrypted = modes.find((mode) => ENCRYPTED_MODES.has(mode));
  if (encrypted) return { kind: 'encrypted', mode: encrypted };
  if (modes.length && modes.every((mode) => mode === 'standard')) return { kind: 'standard' };
  return { kind: 'silent' };
}

// Synchronous expectation cache for mappers (H3): rows of qualified families in
// an expected-encrypted workspace must be quarantined before Dexie. Primed from
// the key store before each sync bundle and updated whenever a resolution or an
// observation makes a workspace expected.
const expected = { identity: '', workspaces: new Set() };
const pendingObservations = new Set();

export function isE1WorkspaceExpectedSync(workspaceId) {
  return Boolean(workspaceId) && expected.workspaces.has(text(workspaceId));
}

/**
 * Synchronous "known encrypted" check (expectation cache or a server-advertised
 * encrypted statement) for hot paths that must not await, such as stream setup.
 */
export function isE1WorkspaceEncryptedSync({ workspaceId, workspace } = {}) {
  return isE1WorkspaceExpectedSync(workspaceId) || serverE1Statement(workspace).kind === 'encrypted';
}

function rememberExpected(identityHex, workspaceId) {
  if (expected.identity !== identityHex) {
    expected.identity = identityHex;
    expected.workspaces = new Set();
  }
  expected.workspaces.add(workspaceId);
}

/** Loads every sticky expectation for the identity into the mapper cache. */
export async function primeE1Expectations(sessionNpub, { store } = {}) {
  const identity = sessionIdentityHex(sessionNpub);
  if (!identity) {
    expected.identity = '';
    expected.workspaces = new Set();
    return [];
  }
  const keys = store || getE1KeyStore();
  const list = await keys.listExpectedWorkspaces(identity).catch(() => []);
  // Expectations learned in memory for the same identity are kept; another identity starts empty.
  const retained = expected.identity === identity ? [...expected.workspaces] : [];
  expected.identity = identity;
  expected.workspaces = new Set([...list, ...retained]);
  return [...expected.workspaces];
}

/**
 * Before mapping a sync bundle: load sticky expectations and apply the current
 * workspace statement, so a server-advertised encrypted workspace quarantines
 * unsigned rows from the very first bundle on a fresh device (not only after a
 * write or an observed E1 row). An encrypted statement is persisted as sticky.
 */
export async function primeE1ExpectationsForStore(store, { store: keys } = {}) {
  const listed = await primeE1Expectations(store?.session?.npub, { store: keys });
  const workspace = store?.currentWorkspace || null;
  const workspaceId = text(workspace?.workspaceId);
  const identity = sessionIdentityHex(store?.session?.npub);
  if (!workspaceId || !identity || serverE1Statement(workspace).kind !== 'encrypted') return listed;
  rememberExpected(identity, workspaceId);
  await (keys || getE1KeyStore()).markEncryptedExpected(identity, workspaceId, 'server_advertised').catch(() => {});
  return [...expected.workspaces];
}

/** Mappers report E1 rows synchronously; the worker pass persists them as sticky. */
export function noteE1RowObserved(workspaceId) {
  const id = text(workspaceId);
  if (!id) return;
  pendingObservations.add(id);
  if (expected.identity) expected.workspaces.add(id);
}

export async function persistE1Observations(identityHex, { store } = {}) {
  if (!HEX64.test(identityHex || '') || !pendingObservations.size) return [];
  const keys = store || getE1KeyStore();
  const observed = [...pendingObservations];
  pendingObservations.clear();
  for (const workspaceId of observed) {
    await keys.markEncryptedExpected(identityHex, workspaceId, 'observed_row');
    rememberExpected(identityHex, workspaceId);
  }
  return observed;
}

/**
 * Resolves the encryption state for a Tower workspace context
 * `{ workspaceId, sessionNpub, workspace }`. Never returns `standard` from
 * silence. A workspace without a Tower PG id cannot host E1 records.
 */
export async function resolveWorkspaceE1State({ workspaceId, sessionNpub, workspace } = {}, { store } = {}) {
  const id = text(workspaceId);
  if (!id) return { state: E1_WORKSPACE_STATES.STANDARD, source: 'no_pg_workspace' };
  const identity = sessionIdentityHex(sessionNpub);
  if (!identity) return { state: E1_WORKSPACE_STATES.UNKNOWN, source: 'no_identity' };
  const keys = store || getE1KeyStore();
  // The mapper cache follows the signed-in identity (account switch without reload).
  if (expected.identity !== identity) await primeE1Expectations(sessionNpub, { store: keys });
  let sticky = false;
  try {
    sticky = await keys.expectsEncryption(identity, id);
  } catch {
    return { state: E1_WORKSPACE_STATES.UNKNOWN, source: 'local_state_unavailable' };
  }
  if (sticky) {
    rememberExpected(identity, id);
    return { state: E1_WORKSPACE_STATES.ENCRYPTED, source: 'local' };
  }
  const statement = serverE1Statement(workspace);
  if (statement.kind === 'encrypted') {
    // Fail closed even if persisting fails: the statement alone already refuses plaintext.
    await keys.markEncryptedExpected(identity, id, 'server_advertised').catch(() => {});
    rememberExpected(identity, id);
    return { state: E1_WORKSPACE_STATES.ENCRYPTED, source: 'server_advertised' };
  }
  if (statement.kind === 'standard') return { state: E1_WORKSPACE_STATES.STANDARD, source: 'server_standard' };
  if (statement.kind === 'legacy_standard') return { state: E1_WORKSPACE_STATES.STANDARD, source: 'server_capabilities_without_e1' };
  return { state: E1_WORKSPACE_STATES.UNKNOWN, source: 'unresolved' };
}

export function resetE1ExpectationCacheForTests() {
  expected.identity = '';
  expected.workspaces = new Set();
  pendingObservations.clear();
}
