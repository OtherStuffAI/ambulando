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
  SyncEncError, b64urlDecode, bytesToHex, docPlaintext, hasSyncBlobMagic, importWorkspaceKey, isLowerUuid,
  messagePlaintext, openBlob, openEnvelopeJson, parseSyncEnvelope, randomUuid, randomWorkspaceKeyBytes,
  sealBlob, sealEnvelopeJson, syncRecordContext, syncSignedBody, taskPlaintext, unwrapWorkspaceKey,
  wrapWorkspaceKey,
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

export function noteSyncEncryptionDescriptor(workspaceId, { enabled, epoch } = {}) {
  // A descriptor/create response can only ever raise knowledge to "encrypted"; never lowers it.
  const id = String(workspaceId || '').toLowerCase();
  if (enabled === true && !statusByWorkspace.get(id)?.enabled) {
    statusByWorkspace.set(id, normalizeState({ enabled: true, epoch: Number(epoch) || 1, my_keys: [] }));
  }
}

/**
 * Resolve whether a workspace is encrypted. Legacy results are cached for the session (conversion is
 * impossible, so "not encrypted" is permanent). Transport errors propagate (fail closed): the caller
 * must not proceed as plaintext when status is unknown.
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
    const raw = await deps.fetchState(id, workspaceTransport.get(id) || {});
    const state = normalizeState(raw);
    statusByWorkspace.set(id, state);
    if (state.enabled) await absorbWrappedKeys(id, state);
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

const RECORD_TYPES = ['message', 'doc', 'task'];

async function sealRecord(type, workspaceId, channelId, recordId, plaintext) {
  if (!isLowerUuid(recordId)) throw new SyncEncError('invalid_sync_context', 'encrypted records need a client-allocated lowercase UUID id');
  const { epoch, key } = await currentSealingKey(workspaceId);
  const enc = await sealEnvelopeJson(key, epoch, plaintext, { workspaceId, type, context: syncRecordContext(channelId, recordId) });
  return enc;
}

export const newSyncRecordId = randomUuid;

/** Message create/edit seal. Returns the envelope plus the string the instruction signature must sign. */
export async function sealMessage({ workspaceId, channelId, messageId, body, metadata }) {
  const enc = await sealRecord('message', workspaceId, channelId, messageId, messagePlaintext({ body, metadata }));
  return { enc, signedBody: await syncSignedBody(enc) };
}
export async function sealDoc({ workspaceId, channelId, docId, title, body }) {
  return sealRecord('doc', workspaceId, channelId, docId, docPlaintext({ title, body }));
}
export async function sealTask({ workspaceId, channelId, taskId, title, description, metadata }) {
  return sealRecord('task', workspaceId, channelId, taskId, taskPlaintext({ title, description, metadata }));
}

// ---------------------------------------------------------------------------
// Blobs
// ---------------------------------------------------------------------------

const syncPreparedObjects = new Map(); // objectId -> workspaceId
const EXACT_PREPARE_KEYS = ['content_type', 'file_name', 'size_bytes'];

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

const CONTENT_FIELDS = new Set([
  'body', 'metadata', 'title', 'thread_title', 'description', 'summary', 'content', 'text', 'tags', 'name',
  'storage_object_id', 'label', 'labels', 'attachments_meta',
]);
const MESSAGE_CREATE_KEYS = new Set(['id', 'enc', 'message_signature', 'thread_id', 'create_thread', 'mentions', 'attachments', 'client_request_id', 'origin_notification_id']);
const MESSAGE_PATCH_KEYS = new Set(['enc', 'expected_row_version', 'message_signature']);
const NEUTRAL_NAME_RE = /^(Workspace|General|general|Channel \d+|[0-9a-f]{8,64})$/;

const SEALED_ROUTES = [
  { re: /^\/channels\/[^/]+\/messages$/, method: 'POST', kind: 'message-create' },
  { re: /^\/messages\/[^/]+$/, method: 'PATCH', kind: 'message-patch' },
  { re: /^\/channels\/[^/]+\/(?:docs|tasks)$/, method: 'POST', kind: 'record-create' },
  { re: /^\/(?:docs|tasks)\/[^/]+$/, method: 'PATCH', kind: 'record-patch' },
  { re: /^\/storage\/prepare$/, method: 'POST', kind: 'storage-prepare' },
  { re: /^\/sync-encryption\/(?:keys|rotate)$/, method: 'POST', kind: 'sync-keys' },
];

// Structural writes: carry ids, versions, membership or lease state only. Content fields are still refused.
const STRUCTURAL_ROUTES = [
  { re: /^\/members(?:\/[^/]+(?:\/(?:suspend|restore|remove))?)?$/, methods: ['POST', 'DELETE'] },
  { re: /^\/edit-leases(?:\/[^/]+)?\/(?:acquire|renew|release)$/, methods: ['POST'] },
  { re: /^\/edit-leases\/[^/]+\/(?:renew|release)$/, methods: ['POST'] },
  { re: /^\/record-sync(?:\/.*)?$/, methods: ['POST', 'PATCH'] },
  { re: /^\/resource-view-states(?:\/.*)?$/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { re: /^\/notifications\/(?:settings|preferences|subscriptions)(?:\/[^/]+)?$/, methods: ['POST', 'PUT', 'PATCH', 'DELETE'] },
  { re: /^\/(?:docs|tasks)\/[^/]+\/move$/, methods: ['POST'] },
  { re: /^\/tasks\/[^/]+\/state$/, methods: ['POST'] },
  { re: /^\/tasks\/[^/]+\/assignments(?:\/[^/]+)?$/, methods: ['POST', 'DELETE'] },
  { re: /^\/(?:messages|docs|tasks)\/[^/]+$/, methods: ['DELETE'] },
  { re: /^\/threads\/[^/]+\/(?:archive|unarchive)$/, methods: ['POST'] },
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
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) throw new SyncPlaintextRejectedError(`${label}: field "${key}" is not allowed in an encrypted workspace`);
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
  const sealed = SEALED_ROUTES.find((route) => route.method === verb && route.re.test(rest));
  const payload = plainObject(body) ? body : (body == null ? {} : null);
  if (payload === null) throw new SyncPlaintextRejectedError('Request body must be a JSON object.');
  if (sealed) {
    switch (sealed.kind) {
      case 'message-create':
        assertKeys(payload, MESSAGE_CREATE_KEYS, 'message');
        assertEnvelope(payload, 'message');
        if (!isLowerUuid(payload.id)) throw new SyncPlaintextRejectedError('message: a client-allocated lowercase UUID id is required');
        assertMentions(payload.mentions);
        if (payload.attachments != null && (!Array.isArray(payload.attachments)
          || payload.attachments.some((a) => !plainObject(a) || Object.keys(a).join() !== 'storage_object_id'))) {
          throw new SyncPlaintextRejectedError('attachments may carry storage_object_id only');
        }
        return;
      case 'message-patch':
        assertKeys(payload, MESSAGE_PATCH_KEYS, 'message edit');
        assertEnvelope(payload, 'message edit');
        return;
      case 'record-create':
      case 'record-patch':
        assertNoContentFields(payload, 'record');
        assertEnvelope(payload, 'record');
        if (sealed.kind === 'record-create' && !isLowerUuid(payload.id)) throw new SyncPlaintextRejectedError('record: a client-allocated lowercase UUID id is required');
        assertMentions(payload.mentions);
        return;
      case 'storage-prepare':
        if (Object.keys(payload).sort().join() !== EXACT_PREPARE_KEYS.join()
          || payload.file_name !== SYNC_ENC_STORAGE_FILE_NAME || payload.content_type !== SYNC_ENC_STORAGE_CONTENT_TYPE
          || !Number.isInteger(payload.size_bytes) || payload.size_bytes < 1) {
          throw new SyncPlaintextRejectedError('Storage in an encrypted workspace must be prepared with neutral metadata only.');
        }
        return;
      case 'sync-keys':
        assertKeys(payload, new Set(['epoch', 'expected_epoch', 'keys']), 'key publication');
        if (!Array.isArray(payload.keys) || payload.keys.some((k) => !plainObject(k) || Object.keys(k).sort().join() !== 'npub,wrapped_key')) {
          throw new SyncPlaintextRejectedError('key publication carries npub and wrapped_key only');
        }
        return;
      default:
    }
  }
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
  if (/^\/sync-encryption(?:\/|$)/.test(parsed.rest) && String(method || 'GET').toUpperCase() === 'GET') return null;
  // Creating an encrypted workspace targets an id that does not exist yet.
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
  if (/\/messages?\b|\/threads\b/.test(rest)) return 'message';
  if (/\/docs?\b/.test(rest)) return 'doc';
  if (/\/tasks?\b/.test(rest)) return 'task';
  return null;
}

async function openOne(workspaceId, record, hint) {
  const envelope = envelopeOf(record);
  const recordId = String(record.id || record.record_id || '').toLowerCase();
  const channelId = String(record.channel_id || '').toLowerCase();
  const key = await getWorkspaceKey(workspaceId, envelope.epoch); // throws SyncKeyUnavailableError => caller waits
  const order = hint ? [hint, ...RECORD_TYPES.filter((t) => t !== hint)] : RECORD_TYPES;
  if (!isLowerUuid(recordId) || !isLowerUuid(channelId)) return unreadable(record);
  for (const type of order) {
    let plain;
    try {
      plain = await openEnvelopeJson(key, envelope, { workspaceId, type, context: syncRecordContext(channelId, recordId) });
    } catch (error) {
      if (error instanceof SyncEncError && error.code === 'sync_decrypt_failed') continue;
      throw error;
    }
    const base = stripEnvelope(record);
    if (type === 'message') {
      return { ...base, body: String(plain.body ?? ''), metadata: { ...(base.metadata || {}), ...(plainObject(plain.metadata) ? plain.metadata : {}) }, sync_enc_state: 'open' };
    }
    if (type === 'doc') {
      return { ...base, title: String(plain.title ?? ''), summary: String(plain.body ?? ''), body: undefined, sync_enc_state: 'open' };
    }
    return {
      ...base, title: String(plain.title ?? ''), description: plain.description ? String(plain.description) : null,
      metadata: { ...(base.metadata || {}), ...(plainObject(plain.metadata) ? plain.metadata : {}) }, sync_enc_state: 'open',
    };
  }
  return unreadable(record);
}

function unreadable(record) {
  // Authenticated decryption failed with a key present: show a neutral marker, never the ciphertext.
  const base = stripEnvelope(record);
  return { ...base, body: SYNC_UNREADABLE_BODY, sync_enc_state: 'unreadable' };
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

export { SYNC_ENC_PLACEHOLDER, bytesToHex, b64urlDecode };
