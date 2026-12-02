import { E1Refusal, unsupportedCapability } from './errors.js';
import { npubToCanonicalHex } from './sdk.js';

// Encrypted plaintext payloads for the first web pilot families. Everything a
// user typed, plus any arbitrary app metadata, goes inside the ciphertext. Only
// the reviewed routing fields in CLEAR_FIELDS may travel in the request body
// (contract §6.1: ids, structural enums, CAS/lease fields, idempotency keys).
const E1_WEB_FAMILIES = Object.freeze(['message', 'task', 'document']);
const E1_PAYLOAD_VERSION = 1;

// Exactly the clear fields the ENC-03 record routes accept beside `e1`: the
// required `expected_policy_generation` fence, the optional
// `expected_membership_revision`, and per-route structure. Idempotency
// (operation_uuid) and CAS (previous_revision_id, base_row_version) travel inside
// the signed manifest, never as clear fields.
const FENCE_FIELDS = Object.freeze(['expected_policy_generation', 'expected_membership_revision']);
const CLEAR_FIELDS = Object.freeze({
  message: Object.freeze(['thread_id', 'create_thread', ...FENCE_FIELDS, 'e1']),
  // `state` is the structural task enum allowed by §6.1. Assignees continue to use
  // the existing ACL assignment routes (canonical pubkeys, no labels).
  task: Object.freeze(['state', ...FENCE_FIELDS, 'e1']),
  // `lease_token` is required on document updates (edit lease).
  document: Object.freeze(['lease_token', ...FENCE_FIELDS, 'e1']),
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

function text(value) {
  return typeof value === 'string' ? value : '';
}

function plainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function jsonClone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const MENTION_TYPES = Object.freeze(['agent', 'person']);
const MENTION_KEYS = Object.freeze(['type', 'npub', 'label']);

function canonicalNpub(value) {
  try {
    npubToCanonicalHex(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Mentions are `{ type, npub, label }` with `type` agent|person and a canonical
 * bech32 npub. Encode and decode apply the same rule: an invalid entry refuses
 * the write (draft kept) or makes the payload unsupported, never silently dropped.
 */
function mentionList(value, { decoding = false } = {}) {
  if (value === undefined || value === null) return [];
  const fail = (why) => {
    if (decoding) return unsupportedPayload(`Unsupported E1 mention: ${why}`);
    return new E1Refusal('invalid_e1_envelope', 'A mention in this item is not a valid account. Your draft has been kept.', { reason: why });
  };
  if (!Array.isArray(value)) throw fail('mentions must be a list');
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw fail('entry must be an object');
    if (decoding && Object.keys(entry).some((key) => !MENTION_KEYS.includes(key))) throw fail('unknown field');
    if (!MENTION_TYPES.includes(entry.type)) throw fail('type must be agent or person');
    if (typeof entry.npub !== 'string' || !canonicalNpub(entry.npub)) throw fail('npub must be canonical bech32');
    if (entry.label !== undefined && typeof entry.label !== 'string') throw fail('label must be text');
    return { type: entry.type, npub: entry.npub, label: entry.label || '' };
  });
}

function encode(family, fields) {
  return textEncoder.encode(JSON.stringify({ v: E1_PAYLOAD_VERSION, family, ...fields }));
}

// Exact top-level keys per family (docs/contract/e1-private-payloads-v1.md).
// Decoding is strict: an unknown version, family or key is refused, never
// partially rendered, so readers and writers cannot silently drift.
export const PAYLOAD_KEYS = Object.freeze({
  message: Object.freeze(['v', 'family', 'body', 'mentions', 'thread_title', 'metadata']),
  task: Object.freeze(['v', 'family', 'title', 'description', 'priority', 'mentions', 'metadata']),
  document: Object.freeze(['v', 'family', 'title', 'body', 'mentions', 'metadata']),
});

function unsupportedPayload(message) {
  const error = new Error(message);
  error.code = 'unsupported_crypto_capability';
  return error;
}

function decodeObject(bytes, family) {
  const parsed = JSON.parse(textDecoder.decode(bytes));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('E1 payload must be an object');
  if (parsed.v !== E1_PAYLOAD_VERSION || parsed.family !== family) throw unsupportedPayload('Unsupported E1 payload version');
  const keys = Object.keys(parsed);
  if (keys.length !== PAYLOAD_KEYS[family].length || keys.some((key) => !PAYLOAD_KEYS[family].includes(key))) {
    throw unsupportedPayload('Unsupported E1 payload fields');
  }
  return parsed;
}

function encodeMessagePayload(message = {}) {
  const attachments = Array.isArray(message.attachments) ? message.attachments : [];
  if (attachments.length) throw unsupportedCapability('Attachments');
  return encode('message', {
    body: text(message.body),
    mentions: mentionList(message.mentions),
    thread_title: text(message.thread_title),
    metadata: jsonClone(plainObject(message.metadata)),
  });
}

function decodeMessagePayload(bytes) {
  const parsed = decodeObject(bytes, 'message');
  return {
    body: text(parsed.body),
    mentions: mentionList(parsed.mentions, { decoding: true }),
    thread_title: text(parsed.thread_title),
    metadata: plainObject(parsed.metadata),
  };
}

function encodeTaskPayload(task = {}) {
  return encode('task', {
    title: text(task.title),
    description: text(task.description),
    priority: text(task.priority),
    mentions: mentionList(task.mentions),
    metadata: jsonClone(plainObject(task.metadata)),
  });
}

function decodeTaskPayload(bytes) {
  const parsed = decodeObject(bytes, 'task');
  return {
    title: text(parsed.title),
    description: text(parsed.description),
    priority: text(parsed.priority),
    mentions: mentionList(parsed.mentions, { decoding: true }),
    metadata: plainObject(parsed.metadata),
  };
}

/** Document title and body share one binary doc-body container per revision. */
function encodeDocumentPayload(document = {}) {
  return encode('document', {
    title: text(document.title),
    body: text(document.body),
    mentions: mentionList(document.mentions),
    metadata: jsonClone(plainObject(document.metadata)),
  });
}

function decodeDocumentPayload(bytes) {
  const parsed = decodeObject(bytes, 'document');
  return {
    title: text(parsed.title),
    body: text(parsed.body),
    mentions: mentionList(parsed.mentions, { decoding: true }),
    metadata: plainObject(parsed.metadata),
  };
}

export const PAYLOAD_CODECS = Object.freeze({
  message: { encode: encodeMessagePayload, decode: decodeMessagePayload, purpose: 'record' },
  task: { encode: encodeTaskPayload, decode: decodeTaskPayload, purpose: 'record' },
  document: { encode: encodeDocumentPayload, decode: decodeDocumentPayload, purpose: 'doc-body' },
});

export function assertE1WebFamily(family) {
  if (!E1_WEB_FAMILIES.includes(family)) throw unsupportedCapability(family ? `Encrypted ${family}` : 'This item');
}

/** Rejects any request body key outside the reviewed clear allowlist. */
export function assertClearFieldsOnly(family, body) {
  const allowed = CLEAR_FIELDS[family] || [];
  const extra = Object.keys(body || {}).filter((key) => !allowed.includes(key));
  if (extra.length) {
    const error = new Error(`Encrypted ${family} request would send clear fields: ${extra.sort().join(', ')}`);
    error.code = 'plaintext_write_rejected';
    throw error;
  }
}
