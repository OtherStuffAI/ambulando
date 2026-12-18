/**
 * Workspace sync encryption v1: runtime state, key cache, request guard and payload opener.
 *
 * Behavioural rules (contract workspace-sync-encryption-v1):
 * - A workspace is encrypted only when its state route says `enabled`. Absent/404 means legacy
 *   plaintext and nothing changes. There is no conversion path.
 * - Fail closed: in an encrypted workspace a write that is not a known sealed or structural route
 *   is refused before any network I/O; plaintext content fields are refused; a missing key makes
 *   reads and writes WAIT (throw SyncKeyUnavailableError) and never falls back to plaintext.
 * - Incoming ciphertext is opened before it can reach the normal local database.
 *
 * This module has no dependency on api.js. api.js injects the transport via configureSyncEncryption().
 */

import { nip19 } from 'nostr-tools';
import {
  SYNC_ENC_PLACEHOLDER, SYNC_ENC_STORAGE_CONTENT_TYPE, SYNC_ENC_STORAGE_FILE_NAME,
  SyncEncError, b64urlDecode, buildInviteProofEvent, bytesToHex, commentPlaintext, deriveInviteKeys, filemetaPlaintext,
  folderPlaintext, hasSyncBlobMagic, importWorkspaceKey, isLowerUuid, messagePlaintext, openBlob, openEnvelopeJson,
  openInviteWrap, parseSyncEnvelope, profilePlaintext, randomInviteSecret, randomUuid, randomWorkspaceKeyBytes,
  reactionPlaintext, sealBlob, sealEnvelopeJson, syncRecordContext, syncSignedBody, taskPlaintext, threadPlaintext,
  unwrapWorkspaceKey, wrapKeyForInvite, wrapWorkspaceKey,
} from './crypto/sync-encryption.js';
import { createIndexedDbKeyStore, syncKeyCacheId } from './sync-encryption-keystore.js';

export class SyncKeyUnavailableError extends Error {
  constructor(workspaceId, epoch) {
    super(`Workspace key for epoch ${epoch} is not available yet. Waiting for a key holder to share it.`);
    this.name = 'SyncKeyUnavailableError';
    this.code = 'sync_key_unavailable';
    this.workspaceId = workspaceId;
    this.epoch = epoch;
  }
}

export class SyncEncryptionUnsupportedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SyncEncryptionUnsupportedError';
    this.code = 'unsupported_crypto_capability';
    this.status = 409;
  }
}

export class SyncPlaintextRejectedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SyncPlaintextRejectedError';
    this.code = 'plaintext_write_rejected';
    this.status = 422;
  }
}

const deps = {
  fetchState: null, // (workspaceId) => Promise<state | null>  (null = route absent => legacy)
  viewerNpub: () => '',
  nip44Encrypt: null, // (recipientNpub, plaintext) => Promise<payload>
  nip44Decrypt: null, // (wrapperNpub, payload) => Promise<plaintext>
  store: null,
  now: () => Date.now(),
};

const statusByWorkspace = new Map(); // workspaceId -> { enabled, epoch, rotation_required, members_missing_key, my_keys }
const statusInflight = new Map();
const workspaceTransport = new Map(); // workspaceId -> { baseUrl, appNpub } last used to reach it
const keyCache = new Map(); // cacheId -> CryptoKey
const refreshAt = new Map(); // workspaceId -> ms of last forced refresh (cooldown for missing keys)
const MISSING_KEY_REFRESH_COOLDOWN_MS = 3000;

const explicitlyConfigured = new Set();

export function configureSyncEncryption(overrides = {}) {
  for (const key of Object.keys(overrides)) explicitlyConfigured.add(key);
  Object.assign(deps, overrides);
}

/** Production wiring (api.js). Never replaces something a host or test configured explicitly. */
export function provideSyncEncryptionDefaults(defaults = {}) {
  for (const [key, value] of Object.entries(defaults)) if (!explicitlyConfigured.has(key)) deps[key] = value;
}

function keyStore() {
  deps.store ||= createIndexedDbKeyStore();
  return deps.store;
}

export function resetSyncEncryptionForTests() {
  statusByWorkspace.clear(); statusInflight.clear(); keyCache.clear(); refreshAt.clear(); workspaceTransport.clear();
  deps.store = null;
}

/** Drop in-memory and persisted keys for the active viewer (sign-out / account switch). */
export async function clearSyncEncryptionKeys(viewerNpub = deps.viewerNpub()) {
  for (const id of [...keyCache.keys()]) if (id.startsWith(`${viewerNpub}|`)) keyCache.delete(id);
  statusByWorkspace.clear();
  try { await keyStore().clearViewer(viewerNpub); } catch { /* best effort */ }
}

// ---------------------------------------------------------------------------
// Workspace status
// ---------------------------------------------------------------------------

const WORKSPACE_PATH_RE = /^(.*?)\/(?:api\/v4\/flightdeck-pg|api\/v5)\/workspaces\/([0-9A-Za-z-]+)(\/[^?#]*)?/;

export function parseWorkspaceRequestPath(pathOrUrl) {
  const match = WORKSPACE_PATH_RE.exec(String(pathOrUrl || ''));
  if (!match) return null;
  return { baseUrl: match[1] || '', workspaceId: decodeURIComponent(match[2]).toLowerCase(), rest: match[3] || '' };
}

function normalizeState(raw) {
  if (raw?.enabled !== true) return { enabled: false, epoch: null, rotation_required: false, my_keys: [], members_missing_key: [] };
  const epoch = Number(raw.epoch);
  if (!Number.isInteger(epoch) || epoch < 1) throw new SyncEncError('invalid_sync_state', 'encryption state has no valid epoch');
  return {
    enabled: true,
    protocol: raw.protocol || 'nstack-sync-v1',
    epoch,
    rotation_required: raw.rotation_required === true,
    members_missing_key: Array.isArray(raw.members_missing_key) ? raw.members_missing_key : [],
    my_keys: Array.isArray(raw.my_keys) ? raw.my_keys : [],
  };
}

/** Synchronous peek. undefined = not yet determined. */
export function peekSyncEncryption(workspaceId) {
  return statusByWorkspace.get(String(workspaceId || '').toLowerCase());
}

// A workspace observed as encrypted is pinned per viewer. The server can never lower that knowledge
// (a lying or replaying server answering "disabled", 404, or an older epoch is refused, and the
// pinned state keeps the request guard on), so a downgrade cannot trick this client into plaintext.
function pinId(workspaceId) { return `${deps.viewerNpub()}|${workspaceId}`; }
async function readPin(workspaceId) {
  try { return (await keyStore().getPin?.(pinId(workspaceId))) || null; } catch { return null; }
}
async function writePin(workspaceId, epoch) {
  try { await keyStore().putPin?.(pinId(workspaceId), { enabled: true, epoch }); } catch { /* best effort */ }
}
function pinnedState(pin) {
  return { enabled: true, protocol: 'nstack-sync-v1', epoch: Number(pin.epoch) || 1, rotation_required: false, members_missing_key: [], my_keys: [], pinned: true };
}

export function noteSyncEncryptionDescriptor(workspaceId, { enabled, epoch } = {}) {
  // A descriptor/create response can only ever raise knowledge to "encrypted"; never lowers it.
  const id = String(workspaceId || '').toLowerCase();
  if (enabled === true && !statusByWorkspace.get(id)?.enabled) {
    statusByWorkspace.set(id, normalizeState({ enabled: true, epoch: Number(epoch) || 1, my_keys: [] }));
    void writePin(id, Number(epoch) || 1);
  }
}

function downgradeRefused(workspaceId) {
  const error = new SyncEncError('sync_downgrade_refused',
    'The server reported this workspace as not encrypted, but it was encrypted before. Refusing to continue in plaintext.');
  error.workspaceId = workspaceId;
  return error;
}

/**
 * Resolve whether a workspace is encrypted. Legacy results are cached for the session (conversion is
 * impossible, so "not encrypted" is permanent). Transport errors propagate (fail closed): the caller
 * must not proceed as plaintext when status is unknown. Once encrypted, never downgraded.
 */
export async function getSyncEncryptionStatus(workspaceId, { refresh = false, baseUrl, appNpub } = {}) {
  const id = String(workspaceId || '').toLowerCase();
  // Probe through the same backend the caller is using; remember it for later refreshes.
  if (baseUrl || appNpub) workspaceTransport.set(id, { baseUrl: baseUrl || workspaceTransport.get(id)?.baseUrl, appNpub: appNpub || workspaceTransport.get(id)?.appNpub });
  const cached = statusByWorkspace.get(id);
  if (cached && (!refresh || !cached.enabled)) return cached;
  // Encrypted workspaces are created with a client-allocated UUID (contract 4.1); an id of any other
  // shape can never be one, so it is plaintext legacy without a probe.
  if (!isLowerUuid(id)) {
    const legacy = normalizeState(null);
    statusByWorkspace.set(id, legacy);
    return legacy;
  }
  if (!deps.fetchState) throw new SyncEncError('sync_state_unavailable', 'sync encryption transport is not configured');
  if (statusInflight.has(id)) return statusInflight.get(id);
  const run = (async () => {
    const pin = cached?.enabled ? { epoch: cached.epoch } : await readPin(id);
    let state;
    try {
      state = normalizeState(await deps.fetchState(id, workspaceTransport.get(id) || {}));
    } catch (error) {
      if (pin && !cached?.enabled) statusByWorkspace.set(id, pinnedState(pin));
      throw error;
    }
    if (pin && (!state.enabled || state.epoch < pin.epoch)) {
      if (!cached?.enabled) statusByWorkspace.set(id, pinnedState(pin));
      throw downgradeRefused(id);
    }
    statusByWorkspace.set(id, state);
    if (state.enabled) {
      if (!pin || state.epoch > pin.epoch) await writePin(id, state.epoch);
      await absorbWrappedKeys(id, state);
    }
    return state;
  })().finally(() => statusInflight.delete(id));
  statusInflight.set(id, run);
  return run;
}

export async function isSyncEncryptedWorkspace(workspaceId, transport = {}) {
  return (await getSyncEncryptionStatus(workspaceId, transport)).enabled;
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

function cacheId(workspaceId, epoch) {
  return syncKeyCacheId(deps.viewerNpub(), workspaceId, epoch);
}

async function nip44Decrypt(wrapperPubkeyHex, payload) {
  if (!deps.nip44Decrypt) throw new SyncEncError('sync_state_unavailable', 'no NIP-44 signer available');
  return deps.nip44Decrypt(nip19.npubEncode(wrapperPubkeyHex), payload);
}
async function nip44Encrypt(recipientPubkeyHex, plaintext) {
  if (!deps.nip44Encrypt) throw new SyncEncError('sync_state_unavailable', 'no NIP-44 signer available');
  return deps.nip44Encrypt(nip19.npubEncode(recipientPubkeyHex), plaintext);
}

async function unwrapEntry(workspaceId, entry) {
  return unwrapWorkspaceKey({
    decrypt: nip44Decrypt, wrapperNpub: entry.wrapper_npub, workspaceId, epoch: Number(entry.epoch), wrappedKey: entry.wrapped_key,
  });
}

/** Unwrap every wrapped key the server returned that is not cached yet, as non-extractable CryptoKeys. */
async function absorbWrappedKeys(workspaceId, state) {
  for (const entry of state.my_keys || []) {
    const epoch = Number(entry?.epoch);
    if (!Number.isInteger(epoch) || keyCache.has(cacheId(workspaceId, epoch))) continue;
    const persisted = await keyStore().get(cacheId(workspaceId, epoch)).catch(() => null);
    if (persisted) { keyCache.set(cacheId(workspaceId, epoch), persisted); continue; }
    let raw;
    try {
      raw = await unwrapEntry(workspaceId, entry);
      const key = await importWorkspaceKey(raw);
      keyCache.set(cacheId(workspaceId, epoch), key);
      await keyStore().put(cacheId(workspaceId, epoch), key).catch(() => {});
    } catch (error) {
      // A wrap that does not authenticate, is bound elsewhere, or cannot be opened right now (for
      // example a worker with no signer) is never trusted; the epoch stays unavailable, readers
      // wait and a later refresh retries. Key material and payloads are never surfaced.
      void error;
    } finally {
      raw?.fill(0);
    }
  }
}

/** Resolve K(epoch) as a non-extractable CryptoKey, or throw SyncKeyUnavailableError (callers wait). */
export async function getWorkspaceKey(workspaceId, epoch, { allowRefresh = true } = {}) {
  const id = String(workspaceId || '').toLowerCase();
  const cached = keyCache.get(cacheId(id, epoch));
  if (cached) return cached;
  const persisted = await keyStore().get(cacheId(id, epoch)).catch(() => null);
  if (persisted) { keyCache.set(cacheId(id, epoch), persisted); return persisted; }
  const last = refreshAt.get(id) || 0;
  if (allowRefresh && deps.now() - last >= MISSING_KEY_REFRESH_COOLDOWN_MS) {
    refreshAt.set(id, deps.now());
    await getSyncEncryptionStatus(id, { refresh: true });
    const after = keyCache.get(cacheId(id, epoch));
    if (after) return after;
  }
  throw new SyncKeyUnavailableError(id, epoch);
}

/** Current-epoch key for sealing. Refuses to seal while a rotation is required. */
async function currentSealingKey(workspaceId) {
  let state = await getSyncEncryptionStatus(workspaceId);
  if (state.rotation_required) state = await getSyncEncryptionStatus(workspaceId, { refresh: true });
  if (!state.enabled) throw new SyncEncError('sync_not_enabled', 'workspace is not sync encrypted');
  if (state.rotation_required) {
    const error = new SyncEncError('encryption_rotation_required', 'A member was removed; waiting for a key holder to rotate the workspace key.');
    error.status = 409;
    throw error;
  }
  return { epoch: state.epoch, key: await getWorkspaceKey(workspaceId, state.epoch) };
}

/** Raw key bytes are needed only to wrap for another member. Re-unwrap own wrap; caller zeroes the bytes. */
async function rawKeyForWrapping(workspaceId, epoch) {
  const state = await getSyncEncryptionStatus(workspaceId, { refresh: true });
  const entry = (state.my_keys || []).find((item) => Number(item.epoch) === epoch);
  if (!entry) throw new SyncKeyUnavailableError(workspaceId, epoch);
  return unwrapEntry(workspaceId, entry);
}

/** Build wraps of K(epoch) for `npubs` using this member's own wrap. */
export async function buildKeyWraps(workspaceId, epoch, npubs) {
  const raw = await rawKeyForWrapping(workspaceId, epoch);
  try {
    const keys = [];
    for (const npub of [...new Set(npubs)]) {
      keys.push({ npub, wrapped_key: await wrapWorkspaceKey({ encrypt: nip44Encrypt, recipientNpub: npub, workspaceId, epoch, keyBytes: raw }) });
    }
    return keys;
  } finally { raw.fill(0); }
}

/** Fresh K(1) for a new encrypted workspace, wrapped to the creator. Cached so the creator can write at once. */
export async function prepareNewWorkspaceKey(workspaceId, creatorNpub) {
  const raw = randomWorkspaceKeyBytes();
  try {
    const key = await importWorkspaceKey(raw);
    const wrapped = await wrapWorkspaceKey({ encrypt: nip44Encrypt, recipientNpub: creatorNpub, workspaceId, epoch: 1, keyBytes: raw });
    keyCache.set(cacheId(workspaceId, 1), key);
    await keyStore().put(cacheId(workspaceId, 1), key).catch(() => {});
    return { keys: [{ npub: creatorNpub, wrapped_key: wrapped }] };
  } finally { raw.fill(0); }
}

/** Fresh K(epoch+1) wrapped to exactly `memberNpubs` (every current member and agent). */
export async function prepareRotation(workspaceId, memberNpubs) {
  const state = await getSyncEncryptionStatus(workspaceId, { refresh: true });
  const epoch = state.epoch + 1;
  const raw = randomWorkspaceKeyBytes();
  try {
    const keys = [];
    for (const npub of [...new Set(memberNpubs)]) {
      keys.push({ npub, wrapped_key: await wrapWorkspaceKey({ encrypt: nip44Encrypt, recipientNpub: npub, workspaceId, epoch, keyBytes: raw }) });
    }
    const key = await importWorkspaceKey(raw);
    return { expected_epoch: state.epoch, epoch, keys, commit: async () => { keyCache.set(cacheId(workspaceId, epoch), key); await keyStore().put(cacheId(workspaceId, epoch), key).catch(() => {}); } };
  } finally { raw.fill(0); }
}

// ---------------------------------------------------------------------------
// Sealing
// ---------------------------------------------------------------------------

const RECORD_TYPES = ['message', 'doc', 'task', 'comment', 'thread', 'filemeta', 'folder', 'reaction', 'profile'];

async function sealContext(type, workspaceId, context, recordId, plaintext) {
  if (!isLowerUuid(recordId)) throw new SyncEncError('invalid_sync_context', 'encrypted records need a client-allocated lowercase UUID id');
  const { epoch, key } = await currentSealingKey(workspaceId);
  return sealEnvelopeJson(key, epoch, plaintext, { workspaceId, type, context });
}
const sealRecord = (type, workspaceId, channelId, recordId, plaintext) =>
  sealContext(type, workspaceId, syncRecordContext(channelId, recordId), recordId, plaintext);

export const newSyncRecordId = randomUuid;

/** Message create/edit seal. Returns the envelope plus the string the instruction signature must sign. */
export async function sealMessage({ workspaceId, channelId, messageId, body, metadata }) {
  const enc = await sealRecord('message', workspaceId, channelId, messageId, messagePlaintext({ body, metadata }));
  return { enc, signedBody: await syncSignedBody(enc) };
}
/** Doc envelope carries the title only; the body is a separate sealed blob (contract 4.7.1). */
export async function sealDoc({ workspaceId, channelId, docId, title }) {
  return sealRecord('doc', workspaceId, channelId, docId, { title: String(title ?? '') });
}
export async function sealTask({ workspaceId, channelId, taskId, title, description, metadata }) {
  return sealRecord('task', workspaceId, channelId, taskId, taskPlaintext({ title, description, metadata }));
}
/** `parentId` is the task, doc or file the comment belongs to. */
export async function sealComment({ workspaceId, parentId, commentId, body, metadata }) {
  if (!isLowerUuid(parentId)) throw new SyncEncError('invalid_sync_context', 'comment parent id must be a lowercase UUID');
  return sealContext('comment', workspaceId, `${parentId}:${commentId}`, commentId, commentPlaintext({ body, metadata }));
}
export async function sealThread({ workspaceId, channelId, threadId, title }) {
  return sealRecord('thread', workspaceId, channelId, threadId, threadPlaintext({ title }));
}
export async function sealFileMeta({ workspaceId, channelId, fileId, ...fields }) {
  return sealRecord('filemeta', workspaceId, channelId, fileId, filemetaPlaintext(fields));
}
export async function sealFolder({ workspaceId, channelId, folderId, title }) {
  return sealRecord('folder', workspaceId, channelId, folderId, folderPlaintext({ title }));
}
export async function sealReaction({ workspaceId, targetId, reactionId, emoji }) {
  if (!isLowerUuid(targetId)) throw new SyncEncError('invalid_sync_context', 'reaction target id must be a lowercase UUID');
  return sealContext('reaction', workspaceId, `${targetId}:${reactionId}`, reactionId, reactionPlaintext({ emoji }));
}
export async function sealProfile({ workspaceId, actorId, displayName }) {
  if (!isLowerUuid(actorId)) throw new SyncEncError('invalid_sync_context', 'actor id must be a lowercase UUID');
  return sealContext('profile', workspaceId, `${workspaceId}:${actorId}`, actorId, profilePlaintext({ displayName }));
}
/** Open a profile envelope returned by GET .../sync-encryption/profiles. */
export async function openProfile(workspaceId, actorId, enc) {
  const key = await getWorkspaceKey(workspaceId, parseSyncEnvelope(enc).epoch);
  return openEnvelopeJson(key, enc, { workspaceId, type: 'profile', context: `${workspaceId}:${actorId}` });
}

// ---------------------------------------------------------------------------
// Blobs
// ---------------------------------------------------------------------------

const syncPreparedObjects = new Map(); // objectId -> workspaceId

export function syncStoragePrepareBody(sizeBytes) {
  return { file_name: SYNC_ENC_STORAGE_FILE_NAME, content_type: SYNC_ENC_STORAGE_CONTENT_TYPE, size_bytes: sizeBytes };
}
export function registerSyncPreparedObject(objectId, workspaceId) {
  syncPreparedObjects.set(String(objectId), String(workspaceId).toLowerCase());
}
export function syncPreparedObjectWorkspace(objectId) {
  return syncPreparedObjects.get(String(objectId)) || null;
}

/** Encrypt file bytes bound to a prepared storage object id. */
export async function sealFileBytes(workspaceId, objectId, bytes) {
  const { epoch, key } = await currentSealingKey(workspaceId);
  return sealBlob(key, epoch, bytes, { workspaceId, objectId });
}

/** Decrypt a downloaded blob with the key for the epoch recorded in its header. */
export async function openFileBytes(workspaceId, objectId, blob) {
  if (!hasSyncBlobMagic(blob)) throw new SyncEncError('invalid_sync_blob', 'encrypted workspace file is not an NSSYNC1 container');
  const epoch = new DataView(blob.buffer, blob.byteOffset + 8, 4).getUint32(0, false);
  const key = await getWorkspaceKey(workspaceId, epoch);
  return (await openBlob(key, blob, { workspaceId, objectId })).bytes;
}

/**
 * Open a downloaded sealed container. The AAD binds workspace and object id, so the workspace is tried from the
 * caller's hint, the prepare registry, then every workspace known to be encrypted; only a matching one authenticates.
 */
export async function openSealedObjectBytes(objectId, blob, { workspaceId } = {}) {
  if (!hasSyncBlobMagic(blob)) throw new SyncEncError('invalid_sync_blob', 'encrypted workspace file is not an NSSYNC1 container');
  const candidates = [workspaceId, syncPreparedObjectWorkspace(objectId),
    ...[...statusByWorkspace.entries()].filter(([, state]) => state.enabled).map(([id]) => id)]
    .filter(Boolean).filter((id, index, list) => list.indexOf(id) === index);
  let missingKey = null;
  for (const id of candidates) {
    try {
      return await openFileBytes(id, objectId, blob);
    } catch (error) {
      if (error instanceof SyncKeyUnavailableError) missingKey = error;
      else if (!(error instanceof SyncEncError && error.code === 'sync_decrypt_failed')) throw error;
    }
  }
  if (missingKey) throw missingKey; // wait for the key, never show ciphertext
  throw new SyncEncError('sync_decrypt_failed', 'encrypted file could not be opened with any known workspace key');
}

/** Upload guard: bytes sent to an object prepared for an encrypted workspace must be a sealed container. */
export function assertSyncUploadBytes(objectId, bytes) {
  const workspaceId = syncPreparedObjectWorkspace(objectId);
  if (workspaceId && !hasSyncBlobMagic(bytes)) {
    throw new SyncPlaintextRejectedError('Refusing to upload unencrypted bytes for an encrypted workspace.');
  }
}

// ---------------------------------------------------------------------------
// Request guard
// ---------------------------------------------------------------------------

// Content-bearing fields that must never travel in clear from a sealed or structural write.
const CONTENT_FIELDS = new Set([
  'body', 'metadata', 'title', 'thread_title', 'description', 'summary', 'content', 'text', 'tags', 'name',
  'storage_object_id', 'label', 'labels', 'attachments_meta', 'display_name', 'emoji',
]);
const NEUTRAL_NAME_RE = /^(Workspace|General|general|Channel \d+|[0-9a-f]{8,64})$/;

const ROW_VERSION = ['row_version', 'expected_row_version'];
const MENTION_ASSIGN = ['mentions', 'assigned_to_npub', 'assigned_to_npubs'];
const TASK_STRUCT = ['state', 'priority', 'thread_id', ...MENTION_ASSIGN, 'parent_task_id', 'predecessor_task_ids', 'client_request_id', 'origin_notification_id'];
const MESSAGE_CREATE_KEYS = ['id', 'enc', 'message_signature', 'thread_id', 'create_thread', 'mentions', 'attachments', 'client_request_id', 'origin_notification_id'];
// Messages are the one handler that accepts only `row_version` (not the expected_ alias).
const MESSAGE_PATCH_KEYS = ['enc', 'row_version', 'message_signature', 'mentions', 'attachments', 'origin_notification_id'];

/**
 * Sealed routes: contract section 4.7 field allowlists. `enc`: 'required' | 'optional' | 'forbidden'.
 * `id`: a client-allocated lowercase UUID must be sent. `cas`: PATCH/PUT carrying `enc` must send row_version.
 */
const SEALED_ROUTES = [
  { method: 'POST', re: /^\/channels\/[^/]+\/messages$/, kind: 'message-create', keys: MESSAGE_CREATE_KEYS, enc: 'required', id: true },
  { method: 'PATCH', re: /^\/messages\/[^/]+$/, kind: 'message-patch', keys: MESSAGE_PATCH_KEYS, enc: 'required', cas: true, noAlias: true },
  { method: 'POST', re: /^\/channels\/[^/]+\/tasks$/, keys: ['id', 'enc', ...TASK_STRUCT], enc: 'required', id: true },
  { method: 'PATCH', re: /^\/tasks\/[^/]+$/, keys: ['enc', ...ROW_VERSION, ...TASK_STRUCT.filter((k) => !['state', 'client_request_id'].includes(k))], enc: 'optional', cas: true },
  { method: 'POST', re: /^\/tasks\/[^/]+\/comments$/, keys: ['id', 'enc', 'thread_id', 'mentions', 'origin_notification_id'], enc: 'required', id: true },
  { method: 'POST', re: /^\/(?:docs|files)\/[^/]+\/comments$/, keys: ['id', 'enc', 'parent_comment_id', 'mentions', 'origin_notification_id'], enc: 'required', id: true },
  { method: 'PATCH', re: /^\/(?:docs|files)\/[^/]+\/comments\/[^/]+$/, keys: ['comment_status', ...ROW_VERSION], enc: 'forbidden' },
  { method: 'POST', re: /^\/channels\/[^/]+\/docs$/, keys: ['id', 'enc', 'storage_object_id', 'mentions', 'origin_notification_id'], enc: 'required', id: true },
  { method: 'PATCH', re: /^\/docs\/[^/]+$/, keys: ['enc', 'storage_object_id', ...ROW_VERSION, 'base_version_id', 'base_body_sha256_hex', 'base_available', 'lease_token', 'editor_session_id', 'mentions', 'archived', 'origin_notification_id'], enc: 'optional', cas: true },
  { method: 'POST', re: /^\/channels\/[^/]+\/files$/, keys: ['id', 'enc', 'storage_object_id', 'folder_id', 'origin_notification_id'], enc: 'required', id: true },
  { method: 'PATCH', re: /^\/files\/[^/]+$/, keys: ['enc', ...ROW_VERSION, 'folder_id', 'archived', 'origin_notification_id'], enc: 'optional', cas: true },
  { method: 'POST', re: /^\/files\/[^/]+\/versions$/, keys: ['base_version_id', 'storage_object_id', 'client_mutation_id'], enc: 'forbidden' },
  { method: 'POST', re: /^\/channels\/[^/]+\/file-folders$/, keys: ['id', 'enc', 'parent_folder_id', ...ROW_VERSION], enc: 'required', id: true },
  { method: 'PATCH', re: /^\/file-folders\/[^/]+$/, keys: ['enc', 'parent_folder_id', ...ROW_VERSION], enc: 'optional', cas: true },
  { method: 'POST', re: /^\/channels\/[^/]+\/threads$/, keys: ['id', 'enc', 'source_message_id'], enc: 'required', id: true },
  { method: 'PATCH', re: /^\/threads\/[^/]+$/, keys: ['enc', ...ROW_VERSION], enc: 'required', cas: true },
  { method: 'POST', re: /^\/reactions$/, keys: ['id', 'enc', 'target_type', 'target_id'], enc: 'required', id: true },
  { method: 'PUT', re: /^\/sync-encryption\/profiles\/[^/]+$/, keys: ['enc', 'row_version'], enc: 'required' },
  { method: 'POST', re: /^\/storage\/prepare$/, kind: 'storage-prepare' },
  { method: 'POST', re: /^\/sync-encryption\/(?:keys|rotate)$/, kind: 'sync-keys' },
  { method: 'POST', re: /^\/sync-encryption\/invites$/, kind: 'invite-create' },
  { method: 'POST', re: /^\/sync-encryption\/invites\/[^/]+\/revoke$/, keys: [], enc: 'forbidden' },
  { method: 'POST', re: /^\/sync-encryption\/invites\/[^/]+\/redeem$/, kind: 'invite-redeem' },
];

const REDEEM_PATH_RE = /^\/sync-encryption\/invites\/[^/]+\/redeem$/;
const EXACT_PREPARE_KEYS = ['content_type', 'file_name', 'size_bytes'];

// Structural writes: ids, versions, membership or lease state only. Content fields are still refused.
const STRUCTURAL_ROUTES = [
  { re: /^\/members(?:\/[^/]+\/(?:suspend|restore|remove|removal-preview))?$/, methods: ['POST'] },
  { re: /^\/members\/[^/]+$/, methods: ['DELETE'] },
  { re: /^\/invites(?:\/[^/]+\/(?:revoke|resend))?$/, methods: ['POST'] },
  { re: /^\/edit-leases(?:\/[^/]+)?\/(?:acquire|renew|release)$/, methods: ['POST'] },
  { re: /^\/record-sync(?:\/.*)?$/, methods: ['POST', 'PATCH'] },
  { re: /^\/resource-view-states(?:\/.*)?$/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { re: /^\/notifications\/(?:settings|preferences|subscriptions)(?:\/[^/]+)?$/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  // Moves are refused: the sealed context binds the channel id, so a moved record would stop authenticating.
  { re: /^\/docs\/[^/]+\/recoveries\/[^/]+\/(?:promote|discard)$/, methods: ['POST'] },
  { re: /^\/tasks\/[^/]+\/state$/, methods: ['POST'] },
  { re: /^\/tasks\/[^/]+\/assignments(?:\/[^/]+)?$/, methods: ['POST', 'DELETE'] },
  { re: /^\/(?:messages|docs|tasks|files|file-folders|threads|reactions)\/[^/]+$/, methods: ['DELETE'] },
  { re: /^\/(?:tasks|docs|files)\/[^/]+\/comments\/[^/]+$/, methods: ['DELETE'] },
  { re: /^\/threads\/[^/]+\/archive$/, methods: ['PATCH'] },
];

const NEUTRAL_NAME_ROUTES = [
  { re: /^\/scopes$/, methods: ['POST'] },
  { re: /^\/scopes\/[^/]+$/, methods: ['PATCH'] },
  { re: /^\/scopes\/[^/]+\/channels$/, methods: ['POST'] },
  { re: /^\/channels\/[^/]+$/, methods: ['PATCH'] },
];

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function assertKeys(body, allowed, label) {
  const set = allowed instanceof Set ? allowed : new Set(allowed);
  for (const key of Object.keys(body)) {
    if (!set.has(key)) throw new SyncPlaintextRejectedError(`${label}: field "${key}" is not allowed in an encrypted workspace`);
  }
}

function assertNoContentFields(body, label) {
  for (const key of Object.keys(body)) {
    if (CONTENT_FIELDS.has(key)) throw new SyncPlaintextRejectedError(`${label}: plaintext field "${key}" is not allowed in an encrypted workspace`);
  }
}

function assertEnvelope(body, label) {
  try { parseSyncEnvelope(body.enc); } catch { throw new SyncPlaintextRejectedError(`${label}: a sealed "enc" envelope is required`); }
}

function assertMentions(mentions) {
  if (mentions == null) return;
  if (!Array.isArray(mentions) || mentions.some((m) => !plainObject(m) || Object.keys(m).some((k) => k !== 'type' && k !== 'npub'))) {
    throw new SyncPlaintextRejectedError('mentions may carry only type and npub in an encrypted workspace');
  }
}

function assertCas(payload, label, noAlias) {
  const { row_version: a, expected_row_version: b } = payload;
  if (a === undefined && b === undefined) throw new SyncPlaintextRejectedError(`${label}: an encrypted edit must send row_version`);
  if (noAlias && b !== undefined) throw new SyncPlaintextRejectedError(`${label}: use row_version, not expected_row_version`);
  if (a !== undefined && b !== undefined && a !== b) throw new SyncPlaintextRejectedError(`${label}: row_version and expected_row_version differ`);
  const value = a ?? b;
  if (!Number.isInteger(value) || value < 1) throw new SyncPlaintextRejectedError(`${label}: row_version must be a positive integer`);
}

function assertSealedRoute(route, payload) {
  const label = route.kind || route.re.source;
  if (route.kind === 'message-create') {
    assertKeys(payload, route.keys, 'message');
    if (payload.attachments != null && (!Array.isArray(payload.attachments)
      || payload.attachments.some((a) => !plainObject(a) || Object.keys(a).join() !== 'storage_object_id'))) {
      throw new SyncPlaintextRejectedError('attachments may carry storage_object_id only');
    }
  } else if (route.kind === 'storage-prepare') {
    if (Object.keys(payload).sort().join() !== EXACT_PREPARE_KEYS.join()
      || payload.file_name !== SYNC_ENC_STORAGE_FILE_NAME || payload.content_type !== SYNC_ENC_STORAGE_CONTENT_TYPE
      || !Number.isInteger(payload.size_bytes) || payload.size_bytes < 1) {
      throw new SyncPlaintextRejectedError('Storage in an encrypted workspace must be prepared with neutral metadata only.');
    }
    return;
  } else if (route.kind === 'sync-keys') {
    assertKeys(payload, ['epoch', 'expected_epoch', 'keys'], 'key publication');
    if (!Array.isArray(payload.keys) || payload.keys.some((k) => !plainObject(k) || Object.keys(k).sort().join() !== 'npub,wrapped_key')) {
      throw new SyncPlaintextRejectedError('key publication carries npub and wrapped_key only');
    }
    return;
  } else if (route.kind === 'invite-create') {
    // Public keys and wraps only. The secret and both derived secret keys must never be sent.
    assertKeys(payload, ['invite_id', 'wrap_pubkey', 'proof_pubkey', 'wraps', 'expires_at'], 'invite');
    if (!isLowerUuid(payload.invite_id) || !/^[0-9a-f]{64}$/.test(String(payload.wrap_pubkey))
      || !/^[0-9a-f]{64}$/.test(String(payload.proof_pubkey))
      || !Array.isArray(payload.wraps) || payload.wraps.some((w) => !plainObject(w) || Object.keys(w).sort().join() !== 'epoch,wrapped_key')) {
      throw new SyncPlaintextRejectedError('invite carries invite_id, wrap_pubkey, proof_pubkey and wraps only');
    }
    return;
  } else if (route.kind === 'invite-redeem') {
    assertKeys(payload, ['proof'], 'invite redemption');
    if (!plainObject(payload.proof) || payload.proof.content !== '') throw new SyncPlaintextRejectedError('invite redemption carries a signed proof event only');
    return;
  } else {
    assertKeys(payload, route.keys, label);
  }
  if (route.enc === 'required') assertEnvelope(payload, label);
  else if (route.enc === 'optional' && payload.enc !== undefined) assertEnvelope(payload, label);
  else if (route.enc === 'forbidden' && 'enc' in payload) throw new SyncPlaintextRejectedError(`${label}: "enc" is not accepted here`);
  if (route.id && !isLowerUuid(payload.id)) throw new SyncPlaintextRejectedError(`${label}: a client-allocated lowercase UUID id is required`);
  if (route.cas && (payload.enc !== undefined || route.enc === 'required')) assertCas(payload, label, route.noAlias);
  assertMentions(payload.mentions);
}

/**
 * Synchronous fail-closed check run for every non-GET request against a workspace known to be encrypted.
 * Throws before any network I/O.
 */
export function assertSyncEncryptedRequest(method, rest, body, { rawBody = false } = {}) {
  const verb = String(method || 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') {
    if (/^\/search(?:\/|$)/.test(rest)) throw new SyncEncryptionUnsupportedError('Server-side search is not available in an encrypted workspace.');
    return;
  }
  if (rawBody) throw new SyncEncryptionUnsupportedError('This write path cannot be encrypted and is not available in an encrypted workspace.');
  const payload = plainObject(body) ? body : (body == null ? {} : null);
  if (payload === null) throw new SyncPlaintextRejectedError('Request body must be a JSON object.');
  const sealed = SEALED_ROUTES.find((route) => route.method === verb && route.re.test(rest));
  if (sealed) { assertSealedRoute(sealed, payload); return; }
  const neutral = NEUTRAL_NAME_ROUTES.find((route) => route.methods.includes(verb) && route.re.test(rest));
  if (neutral) {
    for (const [key, value] of Object.entries(payload)) {
      if (/(^|_)name$/.test(key) && value != null && !NEUTRAL_NAME_RE.test(String(value))) {
        throw new SyncPlaintextRejectedError('Scope and channel names must be neutral (for example "General" or "Channel 2") in an encrypted workspace.');
      }
      if (['description', 'summary', 'topic', 'metadata', 'title'].includes(key) && value) {
        throw new SyncPlaintextRejectedError(`field "${key}" is not allowed in an encrypted workspace`);
      }
    }
    return;
  }
  const structural = STRUCTURAL_ROUTES.find((route) => route.methods.includes(verb) && route.re.test(rest));
  if (structural) {
    assertNoContentFields(payload, 'request');
    return;
  }
  throw new SyncEncryptionUnsupportedError('This action is not available in an encrypted workspace yet.');
}

/**
 * Transport hook. Returns the workspace status when the request targets a workspace, null otherwise.
 * Throws (fail closed) when status is unknown and cannot be determined, or the request is not allowed.
 */
export async function guardSyncEncryptedRequest(pathOrUrl, method, body, options = {}) {
  const parsed = parseWorkspaceRequestPath(pathOrUrl);
  if (!parsed) return null;
  const verb = String(method || 'GET').toUpperCase();
  if (/^\/sync-encryption(?:\/|$)/.test(parsed.rest) && verb === 'GET') return null;
  // An invitee is not a member yet and cannot read the state route. The redeem body is validated
  // strictly and carries only a signed proof, never a secret.
  if (verb === 'POST' && REDEEM_PATH_RE.test(parsed.rest)) {
    if (options.rawBody) throw new SyncEncryptionUnsupportedError('Invite redemption must be a JSON proof.');
    assertSealedRoute(SEALED_ROUTES.find((route) => route.kind === 'invite-redeem'), plainObject(body) ? body : {});
    return null;
  }
  const status = await getSyncEncryptionStatus(parsed.workspaceId, { baseUrl: parsed.baseUrl });
  if (!status.enabled) return status;
  assertSyncEncryptedRequest(method, parsed.rest, body, options);
  return status;
}

// ---------------------------------------------------------------------------
// Reading: decrypt before data reaches the normal local database
// ---------------------------------------------------------------------------

export const SYNC_UNREADABLE_BODY = '[unreadable encrypted record]';

function envelopeOf(record) {
  const candidate = record?.metadata?.sync_enc ?? record?.sync_enc ?? record?.enc;
  if (!plainObject(candidate)) return null;
  try { parseSyncEnvelope(candidate); return candidate; } catch { return null; }
}

function stripEnvelope(record) {
  const next = { ...record };
  if (plainObject(next.metadata)) { const { sync_enc: _drop, ...rest } = next.metadata; next.metadata = rest; }
  delete next.sync_enc; delete next.enc;
  return next;
}

function typeHint(rest) {
  if (/\/comments\b/.test(rest)) return 'comment';
  if (/\/reactions\b/.test(rest)) return 'reaction';
  if (/\/file-folders\b/.test(rest)) return 'folder';
  if (/\/files?\b/.test(rest)) return 'filemeta';
  if (/\/threads\b/.test(rest)) return 'thread';
  if (/\/messages?\b/.test(rest)) return 'message';
  if (/\/docs?\b/.test(rest)) return 'doc';
  if (/\/tasks?\b/.test(rest)) return 'task';
  return null;
}

/** Every (type, context) the server record could be bound to. The AAD authenticates which one is real. */
function candidatesFor(record, workspaceId) {
  const id = String(record.id || record.record_id || '').toLowerCase();
  if (!isLowerUuid(id)) return [];
  const channelId = String(record.channel_id || '').toLowerCase();
  const out = [];
  if (isLowerUuid(channelId)) {
    for (const type of ['message', 'doc', 'task', 'thread', 'filemeta', 'folder']) out.push({ type, context: `${channelId}:${id}` });
  }
  for (const parent of [record.task_id, record.doc_id, record.file_id, record.target_id, record.target_record_id]) {
    const parentId = String(parent || '').toLowerCase();
    if (!isLowerUuid(parentId)) continue;
    out.push({ type: 'comment', context: `${parentId}:${id}` }, { type: 'reaction', context: `${parentId}:${id}` });
  }
  void workspaceId;
  return out;
}

const PLACEHOLDER_FIELDS = ['body', 'title', 'description', 'summary', 'display_name', 'emoji'];

function mergeMetadata(base, plain) {
  return { ...(base.metadata || {}), ...(plainObject(plain.metadata) ? plain.metadata : {}) };
}

function applyPlaintext(type, base, plain) {
  switch (type) {
    case 'message':
      return { ...base, body: String(plain.body ?? ''), metadata: mergeMetadata(base, plain) };
    case 'comment': {
      // Resolution is a structural server write; it must win over the status sealed at creation.
      const metadata = mergeMetadata(base, plain);
      if (base.metadata && 'comment_status' in base.metadata) metadata.comment_status = base.metadata.comment_status;
      else if (base.comment_status) metadata.comment_status = base.comment_status;
      return { ...base, body: String(plain.body ?? ''), metadata };
    }
    case 'doc':
      return { ...base, title: String(plain.title ?? ''), ...(plain.body != null ? { summary: String(plain.body) } : {}) };
    case 'task':
      return { ...base, title: String(plain.title ?? ''), description: plain.description ? String(plain.description) : null, metadata: mergeMetadata(base, plain) };
    case 'thread':
    case 'folder':
      return { ...base, title: String(plain.title ?? '') };
    case 'filemeta': {
      const { v: _v, display_name: displayName, description, mime, size, metadata } = plain;
      return {
        ...base, display_name: String(displayName ?? ''), description: description == null ? null : String(description),
        ...(mime ? { content_type: String(mime) } : {}),
        metadata: { ...(base.metadata || {}), ...(plainObject(metadata) ? metadata : {}), ...(Number.isFinite(size) ? { sync_enc_size: size } : {}) },
      };
    }
    case 'reaction':
      return { ...base, emoji: String(plain.emoji ?? '') };
    default:
      return base;
  }
}

async function openOne(workspaceId, record, hint) {
  const envelope = envelopeOf(record);
  const key = await getWorkspaceKey(workspaceId, envelope.epoch); // throws SyncKeyUnavailableError => caller waits
  const candidates = candidatesFor(record, workspaceId);
  candidates.sort((a, b) => (b.type === hint) - (a.type === hint));
  for (const { type, context } of candidates) {
    let plain;
    try {
      plain = await openEnvelopeJson(key, envelope, { workspaceId, type, context });
    } catch (error) {
      if (error instanceof SyncEncError && error.code === 'sync_decrypt_failed') continue;
      throw error;
    }
    return { ...scrubPlaceholders(applyPlaintext(type, stripEnvelope(record), plain)), sync_enc_state: 'open' };
  }
  return unreadable(record);
}

/** A server placeholder in a column the sealed plaintext did not cover must never reach the local database. */
function scrubPlaceholders(record) {
  const out = { ...record };
  for (const field of PLACEHOLDER_FIELDS) {
    if (out[field] === SYNC_ENC_PLACEHOLDER) out[field] = field === 'summary' || field === 'description' ? null : '';
  }
  return out;
}

function unreadable(record) {
  // Authenticated decryption failed with a key present: show a neutral marker, never the ciphertext
  // or the server placeholder.
  const base = stripEnvelope(record);
  for (const field of PLACEHOLDER_FIELDS) {
    if (field in base || field === 'body') base[field] = field === 'description' ? null : SYNC_UNREADABLE_BODY;
  }
  return { ...base, sync_enc_state: 'unreadable' };
}

async function walk(workspaceId, value, hint) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) out.push(await walk(workspaceId, item, hint));
    return out;
  }
  if (!plainObject(value)) return value;
  if (envelopeOf(value)) return openOne(workspaceId, value, hint);
  const out = {};
  for (const [key, child] of Object.entries(value)) out[key] = await walk(workspaceId, child, hint);
  return out;
}

/** Decrypt every sealed record inside a parsed JSON payload for an encrypted workspace. */
export async function openSyncEncryptedPayload(pathOrUrl, payload) {
  const parsed = parseWorkspaceRequestPath(pathOrUrl);
  if (!parsed || payload == null || typeof payload !== 'object') return payload;
  // Profile and invite routes carry envelopes the caller opens explicitly with the actor binding.
  if (/^\/sync-encryption(?:\/|$)/.test(parsed.rest)) return payload;
  const status = await getSyncEncryptionStatus(parsed.workspaceId, { baseUrl: parsed.baseUrl });
  if (!status.enabled) return payload;
  return walk(parsed.workspaceId, payload, typeHint(parsed.rest));
}

/** Throws if a record still carries ciphertext/placeholder that would otherwise reach local storage. */
export function containsUnopenedSyncRecord(value) {
  if (Array.isArray(value)) return value.some(containsUnopenedSyncRecord);
  if (!plainObject(value)) return false;
  if (envelopeOf(value)) return true;
  return Object.values(value).some(containsUnopenedSyncRecord);
}

// ---------------------------------------------------------------------------
// Invitations (contract 4.10): the secret never leaves this client
// ---------------------------------------------------------------------------

/**
 * Inviter side: a fresh secret, the two derived public keys and one wrap per retained epoch (1..current).
 * Returns the request body for the server and the secret to share out of band (fragment or private message).
 */
export async function prepareInvite(workspaceId) {
  const id = String(workspaceId).toLowerCase();
  const state = await getSyncEncryptionStatus(id, { refresh: true });
  if (!state.enabled) throw new SyncEncError('sync_not_enabled', 'workspace is not sync encrypted');
  if (state.rotation_required) {
    const error = new SyncEncError('encryption_rotation_required', 'Rotate the workspace key before inviting.');
    error.status = 409;
    throw error;
  }
  const inviteId = randomUuid();
  const secret = randomInviteSecret();
  const { wrapPubkey, proofPubkey, wrapSecret, proofSecret } = deriveInviteKeys(secret, { workspaceId: id, inviteId });
  try {
    const wraps = [];
    for (let epoch = 1; epoch <= state.epoch; epoch += 1) {
      const entry = (state.my_keys || []).find((item) => Number(item.epoch) === epoch);
      if (!entry) throw new SyncKeyUnavailableError(id, epoch);
      const raw = await unwrapEntry(id, entry);
      try {
        wraps.push({ epoch, wrapped_key: await wrapKeyForInvite({ encrypt: nip44Encrypt, wrapPubkey, workspaceId: id, epoch, keyBytes: raw }) });
      } finally { raw.fill(0); }
    }
    return { inviteId, secret, body: { invite_id: inviteId, wrap_pubkey: wrapPubkey, proof_pubkey: proofPubkey, wraps } };
  } finally { wrapSecret.fill(0); proofSecret.fill(0); }
}

/** Invitee side: the signed proof body for POST .../invites/:id/redeem. */
export function buildInviteRedeemBody({ workspaceId, inviteId, secret, actorNpub }) {
  const { proofSecret, wrapSecret } = deriveInviteKeys(secret, { workspaceId, inviteId });
  try { return { proof: buildInviteProofEvent(proofSecret, { workspaceId, inviteId, actorNpub }) }; }
  finally { proofSecret.fill(0); wrapSecret.fill(0); }
}

/**
 * Invitee side after redeem: open each invite wrap, cache the keys as non-extractable CryptoKeys and return the
 * self-wraps (one per epoch) to publish so the invitee can read from any device and the server can serve them back.
 */
export async function absorbInviteRedemption({ workspaceId, inviteId, secret, response, selfNpub }) {
  const { wrapSecret, proofSecret } = deriveInviteKeys(secret, { workspaceId, inviteId });
  const selfWraps = [];
  try {
    for (const wrap of response?.wraps || []) {
      const epoch = Number(wrap.epoch);
      const raw = openInviteWrap({ wrapSecret, wrapperNpub: response.wrapper_npub, workspaceId, epoch, wrappedKey: wrap.wrapped_key });
      try {
        const key = await importWorkspaceKey(raw);
        keyCache.set(cacheId(workspaceId, epoch), key);
        await keyStore().put(cacheId(workspaceId, epoch), key).catch(() => {});
        selfWraps.push({ epoch, keys: [{ npub: selfNpub, wrapped_key: await wrapWorkspaceKey({ encrypt: nip44Encrypt, recipientNpub: selfNpub, workspaceId, epoch, keyBytes: raw }) }] });
      } finally { raw.fill(0); }
    }
  } finally { wrapSecret.fill(0); proofSecret.fill(0); }
  const top = selfWraps.reduce((max, item) => Math.max(max, item.epoch), 0);
  if (top) noteSyncEncryptionDescriptor(workspaceId, { enabled: true, epoch: top });
  return selfWraps.sort((a, b) => a.epoch - b.epoch);
}

export { SYNC_ENC_PLACEHOLDER, bytesToHex, b64urlDecode };
