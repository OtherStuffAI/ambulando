/**
 * Workspace sync encryption v1 (`nstack-sync-v1`) primitives.
 *
 * Contract: wm/tower docs/contract/workspace-sync-encryption-v1.md. This module is pure:
 * no network, no storage, no globals beyond WebCrypto. It is safe to import from the main
 * thread and from workers.
 *
 * - AES-256-GCM, random 96-bit nonce per seal (never caller supplied in production code),
 *   128-bit tag appended: ct = ciphertext || tag16.
 * - AAD binds protocol, workspace, epoch, record type and record context.
 * - Workspace keys are imported as NON-extractable CryptoKeys. Raw bytes exist only while a key
 *   is being unwrapped, generated or re-wrapped for another member.
 * - Key wrap is NIP-44 v2 (nostr-tools `nip44.v2` for raw-secret use, the session signer otherwise).
 */

import { finalizeEvent, getPublicKey, nip19, nip44 } from 'nostr-tools';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const SYNC_ENC_PROTOCOL = 'nstack-sync-v1';
export const SYNC_ENC_ALG = 'A256GCM';
export const SYNC_ENC_CAPABILITY = 'workspace_sync_encryption_v1';
export const SYNC_ENC_PLACEHOLDER = '[encrypted]';
export const SYNC_ENC_STORAGE_FILE_NAME = 'nstack-sync.bin';
export const SYNC_ENC_STORAGE_CONTENT_TYPE = 'application/octet-stream';
export const SYNC_ENC_KEY_BYTES = 32;
export const SYNC_ENC_NONCE_BYTES = 12;
export const SYNC_ENC_TAG_BYTES = 16;
export const SYNC_ENC_MAX_RECORD_CT_BYTES = 1024 * 1024;
export const SYNC_ENC_MAX_EPOCH = 2147483647;
export const SYNC_ENC_BLOB_MAGIC = Uint8Array.from([0x4e, 0x53, 0x53, 0x59, 0x4e, 0x43, 0x31, 0x00]); // "NSSYNC1\0"
export const SYNC_ENC_BLOB_HEADER_BYTES = SYNC_ENC_BLOB_MAGIC.length + 4 + SYNC_ENC_NONCE_BYTES;
export const SYNC_ENC_TYPES = Object.freeze([
  'message', 'doc', 'task', 'file', 'comment', 'thread', 'filemeta', 'folder', 'reaction', 'profile',
]);
export const SYNC_ENC_INVITE_PROOF_KIND = 33361;
export const SYNC_ENC_INVITE_PROTOCOL = 'nstack-sync-v1-invite';

export class SyncEncError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'SyncEncError';
    this.code = code;
    Object.assign(this, extra);
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function isLowerUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function randomUuid() {
  return globalThis.crypto.randomUUID().toLowerCase();
}

export function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function hexToBytes(hex) {
  const text = String(hex || '');
  if (text.length % 2 || /[^0-9a-f]/i.test(text)) throw new SyncEncError('invalid_hex', 'invalid hex');
  const out = new Uint8Array(text.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(text.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function b64urlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Canonical unpadded base64url only: rejects padding, the std alphabet and non-zero trailing bits. */
export function b64urlDecode(value, label = 'value') {
  if (typeof value !== 'string' || !value || !B64URL_RE.test(value) || value.length % 4 === 1) {
    throw new SyncEncError('invalid_sync_envelope', `${label} must be canonical unpadded base64url`);
  }
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  if (b64urlEncode(bytes) !== value) {
    throw new SyncEncError('invalid_sync_envelope', `${label} must be canonical unpadded base64url`);
  }
  return bytes;
}

export function concatBytes(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

export async function sha256Hex(text) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', typeof text === 'string' ? encoder.encode(text) : text);
  return bytesToHex(new Uint8Array(digest));
}

// ---------------------------------------------------------------------------
// Envelope structure
// ---------------------------------------------------------------------------

/** Structural validation identical to the server's. Does not (cannot) check authenticity. */
export function parseSyncEnvelope(value, label = 'enc') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyncEncError('invalid_sync_envelope', `${label} must be an object`);
  }
  if (Object.keys(value).sort().join(',') !== 'alg,ct,epoch,nonce,v') {
    throw new SyncEncError('invalid_sync_envelope', `${label} must contain exactly v, alg, epoch, nonce, ct`);
  }
  if (value.v !== 1) throw new SyncEncError('invalid_sync_envelope', `${label}.v must be 1`);
  if (value.alg !== SYNC_ENC_ALG) throw new SyncEncError('invalid_sync_envelope', `${label}.alg must be ${SYNC_ENC_ALG}`);
  const { epoch } = value;
  if (typeof epoch !== 'number' || !Number.isInteger(epoch) || epoch < 1 || epoch > SYNC_ENC_MAX_EPOCH) {
    throw new SyncEncError('invalid_sync_envelope', `${label}.epoch must be a positive integer`);
  }
  if (b64urlDecode(value.nonce, `${label}.nonce`).length !== SYNC_ENC_NONCE_BYTES) {
    throw new SyncEncError('invalid_sync_envelope', `${label}.nonce must be 12 bytes`);
  }
  const ct = b64urlDecode(value.ct, `${label}.ct`);
  if (ct.length < SYNC_ENC_TAG_BYTES + 1) throw new SyncEncError('invalid_sync_envelope', `${label}.ct must carry ciphertext and a 16-byte tag`);
  if (ct.length > SYNC_ENC_MAX_RECORD_CT_BYTES) throw new SyncEncError('sync_envelope_too_large', `${label}.ct exceeds the record limit`);
  return { v: 1, alg: SYNC_ENC_ALG, epoch, nonce: value.nonce, ct: value.ct };
}

export function looksLikeSyncEnvelope(value) {
  try { parseSyncEnvelope(value); return true; } catch { return false; }
}

/** Fixed key order, no whitespace. */
export function canonicalEnvelopeJson(envelope) {
  return JSON.stringify({ v: envelope.v, alg: envelope.alg, epoch: envelope.epoch, nonce: envelope.nonce, ct: envelope.ct });
}

export async function envelopeDigestHex(envelope) {
  return sha256Hex(canonicalEnvelopeJson(envelope));
}

/** The string a message instruction signature signs in place of the plaintext body. */
export async function syncSignedBody(envelope) {
  return `${SYNC_ENC_PROTOCOL}:${await envelopeDigestHex(envelope)}`;
}

// ---------------------------------------------------------------------------
// AAD
// ---------------------------------------------------------------------------

export function syncAad({ workspaceId, epoch, type, context }) {
  if (!isLowerUuid(workspaceId)) throw new SyncEncError('invalid_sync_context', 'workspaceId must be a lowercase UUID');
  if (!SYNC_ENC_TYPES.includes(type)) throw new SyncEncError('invalid_sync_context', 'unknown type');
  if (!Number.isInteger(epoch) || epoch < 1) throw new SyncEncError('invalid_sync_context', 'epoch must be a positive integer');
  if (!context || /[\n\r\0]/.test(context)) throw new SyncEncError('invalid_sync_context', 'context is empty or contains control characters');
  return encoder.encode(`${SYNC_ENC_PROTOCOL}\n${workspaceId}\n${epoch}\n${type}\n${context}`);
}

export function syncRecordContext(channelId, recordId) {
  if (!isLowerUuid(channelId) || !isLowerUuid(recordId)) {
    throw new SyncEncError('invalid_sync_context', 'channel and record ids must be lowercase UUIDs');
  }
  return `${channelId}:${recordId}`;
}

// ---------------------------------------------------------------------------
// AES-256-GCM
// ---------------------------------------------------------------------------

export function randomWorkspaceKeyBytes() {
  return globalThis.crypto.getRandomValues(new Uint8Array(SYNC_ENC_KEY_BYTES));
}

/** Non-extractable AES-GCM key. Caller should zero `rawBytes` afterwards. */
export async function importWorkspaceKey(rawBytes) {
  if (!(rawBytes instanceof Uint8Array) || rawBytes.length !== SYNC_ENC_KEY_BYTES) {
    throw new SyncEncError('invalid_sync_key', 'workspace key must be 32 bytes');
  }
  return globalThis.crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function aesEncrypt(cryptoKey, nonce, plaintext, aad) {
  const out = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: SYNC_ENC_TAG_BYTES * 8 }, cryptoKey, plaintext);
  return new Uint8Array(out);
}

async function aesDecrypt(cryptoKey, nonce, ct, aad) {
  if (ct.length < SYNC_ENC_TAG_BYTES) throw new SyncEncError('sync_decrypt_failed', 'ciphertext too short');
  try {
    return new Uint8Array(await globalThis.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: SYNC_ENC_TAG_BYTES * 8 }, cryptoKey, ct));
  } catch {
    throw new SyncEncError('sync_decrypt_failed', 'authentication failed');
  }
}

/** Production seal: the nonce is always fresh CSPRNG output. */
export async function sealEnvelope(cryptoKey, epoch, plaintext, aad) {
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(SYNC_ENC_NONCE_BYTES));
  return sealEnvelopeWithNonceForVectors(cryptoKey, epoch, plaintext, aad, nonce);
}

/** Deterministic nonces are for cross-client test vectors ONLY. Never call from production paths. */
export async function sealEnvelopeWithNonceForVectors(cryptoKey, epoch, plaintext, aad, nonce) {
  if (nonce.length !== SYNC_ENC_NONCE_BYTES) throw new SyncEncError('invalid_sync_key', 'nonce must be 12 bytes');
  const bytes = typeof plaintext === 'string' ? encoder.encode(plaintext) : plaintext;
  const ct = await aesEncrypt(cryptoKey, nonce, bytes, syncAad({ ...aad, epoch }));
  return { v: 1, alg: SYNC_ENC_ALG, epoch, nonce: b64urlEncode(nonce), ct: b64urlEncode(ct) };
}

/** Returns plaintext bytes. Throws SyncEncError('sync_decrypt_failed') on any binding mismatch. */
export async function openEnvelope(cryptoKey, envelopeValue, aad) {
  const envelope = parseSyncEnvelope(envelopeValue);
  return aesDecrypt(cryptoKey, b64urlDecode(envelope.nonce), b64urlDecode(envelope.ct),
    syncAad({ ...aad, epoch: envelope.epoch }));
}

export async function openEnvelopeJson(cryptoKey, envelopeValue, aad) {
  const bytes = await openEnvelope(cryptoKey, envelopeValue, aad);
  let parsed;
  try { parsed = JSON.parse(decoder.decode(bytes)); } catch { throw new SyncEncError('sync_decrypt_failed', 'plaintext is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || parsed.v !== 1) throw new SyncEncError('sync_decrypt_failed', 'unsupported plaintext version');
  return parsed;
}

export function sealEnvelopeJson(cryptoKey, epoch, plaintextObject, aad) {
  return sealEnvelope(cryptoKey, epoch, JSON.stringify({ v: 1, ...plaintextObject }), aad);
}

// ---------------------------------------------------------------------------
// Blob container (file bytes): magic(8) | epoch u32be | nonce(12) | ct||tag
// ---------------------------------------------------------------------------

export function hasSyncBlobMagic(bytes) {
  if (!bytes || bytes.length < SYNC_ENC_BLOB_MAGIC.length) return false;
  for (let i = 0; i < SYNC_ENC_BLOB_MAGIC.length; i += 1) if (bytes[i] !== SYNC_ENC_BLOB_MAGIC[i]) return false;
  return true;
}

export function parseSyncBlobHeader(blob) {
  if (blob.length < SYNC_ENC_BLOB_HEADER_BYTES + SYNC_ENC_TAG_BYTES || !hasSyncBlobMagic(blob)) {
    throw new SyncEncError('invalid_sync_blob', 'encrypted workspace storage requires an NSSYNC1 container');
  }
  const epoch = new DataView(blob.buffer, blob.byteOffset + SYNC_ENC_BLOB_MAGIC.length, 4).getUint32(0, false);
  if (epoch < 1 || epoch > SYNC_ENC_MAX_EPOCH) throw new SyncEncError('invalid_sync_blob', 'blob epoch out of range');
  return { epoch };
}

export async function sealBlob(cryptoKey, epoch, bytes, { workspaceId, objectId }) {
  const header = new Uint8Array(4);
  new DataView(header.buffer).setUint32(0, epoch, false);
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(SYNC_ENC_NONCE_BYTES));
  return sealBlobWithNonceForVectors(cryptoKey, epoch, bytes, { workspaceId, objectId }, nonce, header);
}

/** Vector-only variant. */
export async function sealBlobWithNonceForVectors(cryptoKey, epoch, bytes, { workspaceId, objectId }, nonce, headerBytes = null) {
  const header = headerBytes || (() => { const h = new Uint8Array(4); new DataView(h.buffer).setUint32(0, epoch, false); return h; })();
  const ct = await aesEncrypt(cryptoKey, nonce, bytes,
    syncAad({ workspaceId, epoch, type: 'file', context: objectId }));
  return concatBytes(SYNC_ENC_BLOB_MAGIC, header, nonce, ct);
}

export async function openBlob(cryptoKey, blob, { workspaceId, objectId }) {
  const { epoch } = parseSyncBlobHeader(blob);
  const nonce = blob.slice(SYNC_ENC_BLOB_MAGIC.length + 4, SYNC_ENC_BLOB_HEADER_BYTES);
  const bytes = await aesDecrypt(cryptoKey, nonce, blob.subarray(SYNC_ENC_BLOB_HEADER_BYTES),
    syncAad({ workspaceId, epoch, type: 'file', context: objectId }));
  return { epoch, bytes };
}

// ---------------------------------------------------------------------------
// Key wrapping (NIP-44 v2)
// ---------------------------------------------------------------------------

export function wrapKeyPlaintext(workspaceId, epoch, keyBytes) {
  return `${SYNC_ENC_PROTOCOL}-key\n${workspaceId}\n${epoch}\n${b64urlEncode(keyBytes)}`;
}

/** Verifies the plaintext is bound to the expected workspace and epoch. Returns raw key bytes. */
export function parseWrappedKeyPlaintext(text, { workspaceId, epoch }) {
  const parts = String(text).split('\n');
  if (parts.length !== 4 || parts[0] !== `${SYNC_ENC_PROTOCOL}-key` || parts[1] !== workspaceId || parts[2] !== String(epoch)) {
    throw new SyncEncError('invalid_wrapped_key', 'wrapped key is bound to a different workspace or epoch');
  }
  const key = b64urlDecode(parts[3], 'key');
  if (key.length !== SYNC_ENC_KEY_BYTES) throw new SyncEncError('invalid_wrapped_key', 'wrapped key must be 32 bytes');
  return key;
}

export function npubToHex(npub) {
  const decoded = nip19.decode(String(npub || ''));
  if (decoded.type !== 'npub') throw new SyncEncError('invalid_npub', 'expected npub');
  return decoded.data;
}

/**
 * Wrap with a caller-provided NIP-44 encrypt function: (recipientPubkeyHex, plaintext) => payload.
 * Production passes the session signer; tests may pass a raw-secret encryptor.
 */
export async function wrapWorkspaceKey({ encrypt, recipientNpub, workspaceId, epoch, keyBytes }) {
  return encrypt(npubToHex(recipientNpub), wrapKeyPlaintext(workspaceId, epoch, keyBytes));
}

/** Returns raw key bytes (caller must zero them after import). */
export async function unwrapWorkspaceKey({ decrypt, wrapperNpub, workspaceId, epoch, wrappedKey }) {
  let text;
  try { text = await decrypt(npubToHex(wrapperNpub), wrappedKey); } catch (error) {
    if (error instanceof SyncEncError) throw error;
    throw new SyncEncError('invalid_wrapped_key', 'wrapped key did not authenticate');
  }
  return parseWrappedKeyPlaintext(text, { workspaceId, epoch });
}

/** Raw-secret NIP-44 helpers (tests, agents holding a secret key). */
export function rawSecretNip44(secretKeyBytes, nonce) {
  return {
    encrypt: async (recipientPubkeyHex, plaintext) => nip44.v2.encrypt(
      plaintext, nip44.v2.utils.getConversationKey(secretKeyBytes, recipientPubkeyHex), nonce),
    decrypt: async (wrapperPubkeyHex, payload) => nip44.v2.decrypt(
      payload, nip44.v2.utils.getConversationKey(secretKeyBytes, wrapperPubkeyHex)),
  };
}

/** Structural check on a NIP-44 v2 payload (mirrors the server). */
export function isNip44V2Payload(value) {
  if (typeof value !== 'string' || value.length < 132 || value.length > 4096 || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  try {
    const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    return bytes.length >= 99 && bytes[0] === 2 && btoa(String.fromCharCode(...bytes)) === value;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Plaintext shapes (what is encrypted)
// ---------------------------------------------------------------------------

export function messagePlaintext({ body, metadata }) {
  return { body: String(body ?? ''), metadata: metadata && typeof metadata === 'object' ? metadata : {} };
}
export function docPlaintext({ title, body }) {
  return { title: String(title ?? ''), body: String(body ?? '') };
}
export function taskPlaintext({ title, description, metadata }) {
  return {
    title: String(title ?? ''),
    description: description == null ? '' : String(description),
    metadata: metadata && typeof metadata === 'object' ? metadata : {},
  };
}

export function commentPlaintext({ body, metadata }) {
  return { body: String(body ?? ''), metadata: metadata && typeof metadata === 'object' ? metadata : {} };
}
export function threadPlaintext({ title }) { return { title: String(title ?? '') }; }
export function folderPlaintext({ title }) { return { title: String(title ?? '') }; }
export function reactionPlaintext({ emoji }) { return { emoji: String(emoji ?? '') }; }
export function profilePlaintext({ displayName }) { return { display_name: String(displayName ?? '') }; }
/** Library file record: display name, description, mime, size and any other private descriptor fields. */
export function filemetaPlaintext({ displayName, description, mime, size, metadata }) {
  return {
    display_name: String(displayName ?? ''),
    description: description == null ? null : String(description),
    mime: mime == null ? null : String(mime),
    size: Number.isFinite(Number(size)) ? Number(size) : null,
    ...(metadata && typeof metadata === 'object' && !Array.isArray(metadata) && Object.keys(metadata).length ? { metadata } : {}),
  };
}

// ---------------------------------------------------------------------------
// Out-of-band invitations (contract 4.10). The secret and both derived secret keys never leave the client.
// ---------------------------------------------------------------------------

export function randomInviteSecret() {
  return globalThis.crypto.getRandomValues(new Uint8Array(SYNC_ENC_KEY_BYTES));
}

/** HMAC-SHA256(secret, "nstack-sync-v1-invite-<wrap|proof>\n<workspace>\n<invite>") as a secp256k1 secret key. */
export function deriveInviteSecretKey(secret, purpose, { workspaceId, inviteId }) {
  if (purpose !== 'wrap' && purpose !== 'proof') throw new SyncEncError('invalid_sync_context', 'invite purpose must be wrap or proof');
  if (!(secret instanceof Uint8Array) || secret.length !== SYNC_ENC_KEY_BYTES) throw new SyncEncError('invalid_sync_key', 'invite secret must be 32 bytes');
  if (!isLowerUuid(workspaceId) || !isLowerUuid(inviteId)) throw new SyncEncError('invalid_sync_context', 'workspace and invite ids must be lowercase UUIDs');
  return hmac(sha256, secret, encoder.encode(`${SYNC_ENC_PROTOCOL}-invite-${purpose}\n${workspaceId}\n${inviteId}`));
}

export function deriveInviteKeys(secret, ids) {
  const wrapSecret = deriveInviteSecretKey(secret, 'wrap', ids);
  const proofSecret = deriveInviteSecretKey(secret, 'proof', ids);
  return { wrapSecret, proofSecret, wrapPubkey: getPublicKey(wrapSecret), proofPubkey: getPublicKey(proofSecret) };
}

/** Kind 33361 proof signed by the derived proof key; `actorNpub` is the redeemer. */
export function buildInviteProofEvent(proofSecret, { workspaceId, inviteId, actorNpub, createdAt = Math.floor(Date.now() / 1000) }) {
  return finalizeEvent({
    kind: SYNC_ENC_INVITE_PROOF_KIND,
    created_at: createdAt,
    content: '',
    tags: [['protocol', SYNC_ENC_INVITE_PROTOCOL], ['workspace_id', workspaceId], ['invite_id', inviteId], ['actor_npub', actorNpub]],
  }, proofSecret);
}

/** Wrap K for the invite's wrap public key using the inviter's NIP-44 encryptor. */
export async function wrapKeyForInvite({ encrypt, wrapPubkey, workspaceId, epoch, keyBytes }) {
  return encrypt(wrapPubkey, wrapKeyPlaintext(workspaceId, epoch, keyBytes));
}

/** Invitee opens one invite wrap with the derived wrap secret key. Returns raw key bytes (caller zeroes). */
export function openInviteWrap({ wrapSecret, wrapperNpub, workspaceId, epoch, wrappedKey }) {
  let text;
  try {
    text = nip44.v2.decrypt(wrappedKey, nip44.v2.utils.getConversationKey(wrapSecret, npubToHex(wrapperNpub)));
  } catch { throw new SyncEncError('invalid_wrapped_key', 'invite wrap did not authenticate'); }
  return parseWrappedKeyPlaintext(text, { workspaceId, epoch });
}

/**
 * Fragment-only invite link: the secret lives after "#" so a browser never sends it to any server.
 * The Tower host (public) rides along so the invitee knows which backend to redeem against.
 */
export function buildInviteFragment({ workspaceId, inviteId, secret, towerUrl = '' }) {
  return `#nssync-invite=${workspaceId}.${inviteId}.${b64urlEncode(secret)}${towerUrl ? `&tower=${encodeURIComponent(towerUrl)}` : ''}`;
}
export function parseInviteFragment(text) {
  const match = /nssync-invite=([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})(?:&tower=([^&#\s]*))?(?:$|&|#)/.exec(String(text || ''));
  if (!match || !isLowerUuid(match[1]) || !isLowerUuid(match[2])) return null;
  let towerUrl = '';
  try { towerUrl = match[4] ? decodeURIComponent(match[4]) : ''; } catch { towerUrl = ''; }
  if (towerUrl && !/^https?:\/\//i.test(towerUrl)) towerUrl = '';
  return { workspaceId: match[1], inviteId: match[2], secret: b64urlDecode(match[3], 'invite secret'), towerUrl };
}
