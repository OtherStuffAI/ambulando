import {
  completeStorageObject,
  createTowerPgChannelDoc,
  createTowerPgChannelTask,
  prepareTowerPgStorageObject,
  updateTowerPgDoc,
  updateTowerPgTask,
  uploadStorageObject,
} from '../api.js';
import {
  e1RequestEnvelope,
  sealE1Content,
  sealE1Write,
  signE1Instruction,
  signE1WriteManifest,
} from './content.js';
import { E1Refusal, missingEpochKey, unsupportedCapability } from './errors.js';
import { PAYLOAD_CODECS, assertClearFieldsOnly } from './payloads.js';
import { isE1RowEditable } from './row-fields.js';
import { nip19 } from 'nostr-tools';
import { E1_ERROR_CODES, verifyInstructionEvent, verifyWriteManifestEvent } from './sdk.js';

// Encrypted write boundary for existing Tower record routes. Plaintext stays in
// the local row; requests carry only the reviewed clear fields plus `e1`.
// Backend contract (ENC-03 draft, not yet deployed): routes accept
// body.e1 = { m_event, container_b64url | storage_object_id, i_event? } and
// echo metadata.e1 on the stored row.

const E1_STORAGE_FILE_NAME = 'nstack-e1.bin';
const E1_STORAGE_CONTENT_TYPE = 'application/octet-stream';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function text(value) {
  return String(value ?? '').trim();
}

function requireUuidV4(value, what) {
  if (!UUID_V4.test(text(value))) {
    throw new E1Refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `${what} needs a client-allocated id before it can be encrypted. Your draft has been kept.`);
  }
  return text(value);
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** NStack's required policy-generation fence: the generation this revision was sealed under. */
function expectedPolicyGeneration(sealed) {
  return Number(sealed.header.policy_generation);
}

/** Wraps keyring failures as draft-preserving refusals. */
async function withRefusals(workspaceId, fn) {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof E1Refusal) throw error;
    if (error?.code === E1_ERROR_CODES.MISSING_EPOCH_KEY || error?.code === 'keyring_locked') throw missingEpochKey(workspaceId);
    throw error;
  }
}

function channelScopeId(store, channelId) {
  const channel = (store?.channels || []).find((entry) => entry?.record_id === channelId);
  return text(channel?.scope_id || channel?.scope_l1_id);
}

/**
 * Accepted rows come back with metadata.e1. The writer already knows the
 * plaintext for exactly the revision it sealed, so it overlays it instead of
 * waiting for the decrypt pass; any other revision stays pending.
 */
export function overlayAcceptedPlaintext(row, mEvent, fields) {
  if (!row?.pg_e1) {
    throw new E1Refusal(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'The server did not store this item encrypted. Encrypted writes are not available on this server yet.');
  }
  const revision = verifiedRevision(mEvent);
  if (row.pg_e1.m_event?.id !== mEvent.id) return row;
  const authorNpub = nip19.npubEncode(revision.author_pubkey);
  return {
    ...row,
    ...fields,
    ...(row.pg_record_type === 'message' ? { sender_npub: authorNpub } : {}),
    ...(revision.operation === 'create' && row.pg_record_type !== 'message' ? { pg_created_by_actor_npub: authorNpub } : {}),
    e1_author_npub: authorNpub,
    e1_reader: revision.author_pubkey,
    e1_state: 'decrypted',
    e1_revision: revision,
    ...(row.pg_record_type === 'doc' ? { e1_purged: false } : {}),
  };
}

/** Revision facts from our own signed manifest (already verified when sealed). */
function verifiedRevision(mEvent) {
  const manifest = verifyWriteManifestEvent(mEvent);
  const h = manifest.header;
  return {
    revision_write_uuid: h.revision_write_uuid,
    content_digest: manifest.content_digest,
    epoch: h.epoch,
    key_id: h.key_id,
    author_pubkey: manifest.author_pubkey,
    operation: manifest.operation,
    thread_mode: h.thread_mode,
    thread_uuid: h.thread_uuid,
  };
}

// --- Messages -------------------------------------------------------------

function messagePayloadFromLocal(message = {}, { threadTitle = '' } = {}) {
  const metadata = message.pg_metadata && typeof message.pg_metadata === 'object' && !Array.isArray(message.pg_metadata)
    ? { ...message.pg_metadata }
    : {};
  const mentions = Array.isArray(metadata.mentions) ? metadata.mentions : (Array.isArray(message.mentions) ? message.mentions : []);
  delete metadata.mentions;
  delete metadata.e1;
  return {
    body: String(message.body ?? ''),
    mentions,
    thread_title: threadTitle,
    attachments: Array.isArray(message.attachments) ? message.attachments : [],
    metadata,
  };
}

/**
 * Builds the frozen outbox command for an encrypted message. The command JSON
 * is the exact request body; `e1` beside it is local-only validation state.
 */
export async function buildE1MessageCommand({ store, message, identity, threadId, threadTitle = '', clientRequestId = '', keyring, signer }) {
  const recordUuid = requireUuidV4(message.record_id, 'This message');
  const channelId = requireUuidV4(identity.channelId, 'This channel');
  const payload = messagePayloadFromLocal(message, { threadTitle });
  if (payload.attachments.length) throw unsupportedCapability('Attachments');
  // A re-encryption after a definite stale_epoch keeps the same record and thread ids,
  // so a late-landing earlier attempt can only collide (record_id_conflict), never duplicate.
  const superseded = message.pg_e1_superseded || {};
  const supersededAttempts = Array.isArray(superseded.attempts) ? superseded.attempts : [];
  const threadUuid = threadId || superseded.thread_uuid || crypto.randomUUID();
  return withRefusals(identity.workspaceId, async () => {
    const sealed = await sealE1Write({
      family: 'message',
      workspaceId: identity.workspaceId,
      recordUuid,
      operation: 'create',
      channelUuid: channelId,
      scopeUuid: channelScopeId(store, channelId),
      threadMode: threadId ? 'reply' : 'root',
      threadUuid,
      payload,
      keyring,
      signer,
    });
    // (B, M) are frozen now; I is signed at first transmission (deferred local I signing)
    // so a send delayed past the admission window does not carry an expired instruction.
    // The client request id stays local (outbox identity); NStack idempotency is M's operation_uuid.
    const body = {
      ...(threadId ? { thread_id: threadId } : { create_thread: true }),
      expected_policy_generation: expectedPolicyGeneration(sealed),
      e1: e1RequestEnvelope(sealed),
    };
    assertClearFieldsOnly('message', body);
    return {
      version: 1,
      ...identity,
      json: JSON.stringify(body),
      e1: {
        record_uuid: recordUuid,
        client_request_id: clientRequestId,
        thread_uuid: threadUuid,
        revision_write_uuid: sealed.revisionWriteUuid,
        plaintext_sha256: await sha256Hex(PAYLOAD_CODECS.message.encode(payload)),
        recipients: sealed.recipients,
        i_event: null,
        // Content re-sealed after the workspace key changed never carries an agent
        // instruction automatically: only an explicit Ask again may sign one.
        instruction_withheld: supersededAttempts.length > 0 && sealed.recipients.length > 0,
        superseded_attempts: supersededAttempts,
      },
    };
  });
}

/** Validates a frozen encrypted command against the current pending row. */
export async function validateE1MessageCommand(command, { message, identity, threadId, clientRequestId = '', threadTitle = '' }) {
  const payload = JSON.parse(command.json);
  assertClearFieldsOnly('message', payload);
  const manifest = verifyWriteManifestEvent(payload.e1?.m_event);
  const h = manifest.header;
  const local = command.e1 || {};
  const currentDigest = await sha256Hex(PAYLOAD_CODECS.message.encode(messagePayloadFromLocal(message, { threadTitle })));
  if (h.workspace_uuid !== identity.workspaceId || h.channel_uuid !== identity.channelId
    || h.record_uuid !== text(message.record_id) || h.family !== 'message'
    || local.record_uuid !== h.record_uuid || local.revision_write_uuid !== h.revision_write_uuid
    || payload.client_request_id !== undefined || (local.client_request_id || '') !== clientRequestId
    || (threadId ? (h.thread_mode !== 'reply' || h.thread_uuid !== threadId || payload.thread_id !== threadId || payload.create_thread)
      : (h.thread_mode !== 'root' || h.thread_uuid !== local.thread_uuid || payload.create_thread !== true || payload.thread_id))
    || local.plaintext_sha256 !== currentDigest
    || payload.e1.i_event !== undefined
    || !Array.isArray(local.recipients)
    || (local.instruction_withheld && local.i_event)) {
    throw new Error('Saved message command differs from its original message. Recovery is required.');
  }
  if (local.i_event) assertInstructionBindsCommand(local.i_event, payload.e1.m_event, manifest, local.recipients);
  return payload;
}

function assertInstructionBindsCommand(iEvent, mEvent, manifest, recipients) {
  const instruction = verifyInstructionEvent(iEvent, { writeEvent: mEvent, writeManifest: manifest });
  if (instruction.parent_instruction_uuid !== '' || JSON.stringify(instruction.recipients) !== JSON.stringify(recipients)) {
    throw new Error('Saved message instruction differs from its original message. Recovery is required.');
  }
}

/**
 * First transmission: signs I over the frozen M once and returns the command
 * holding it. `persist(next)` must atomically store `next` only if the stored
 * command is still this one without an instruction, and return the winning
 * command, so retries and concurrent senders reuse identical I bytes.
 */
export async function ensureE1MessageInstruction(command, { signer, persist = async (next) => next }) {
  const local = command.e1 || {};
  if (!local.recipients?.length || local.i_event || local.instruction_withheld) return command;
  const payload = JSON.parse(command.json);
  const iEvent = await signE1Instruction({ mEvent: payload.e1.m_event, recipients: local.recipients, signer });
  const next = { ...command, e1: { ...local, i_event: iEvent } };
  const winner = await persist(next);
  if (winner?.e1?.i_event) assertInstructionBindsCommand(winner.e1.i_event, payload.e1.m_event, verifyWriteManifestEvent(payload.e1.m_event), local.recipients);
  return winner;
}

/** Exact request body for a frozen encrypted message command. */
export function e1MessageRequestBody(command) {
  const payload = JSON.parse(command.json);
  return command.e1?.i_event ? { ...payload, e1: { ...payload.e1, i_event: command.e1.i_event } } : payload;
}

/**
 * Explicit same-author resend after a terminal `instruction_stale` (contract
 * §4.4: `I[24]` = prior instruction, `I[13] == M[4]`, `M.H[11] <= I[17] <=
 * current`). Refuses for any other state, including unconfirmed deliveries and
 * admitted (possibly completed) instructions.
 */
export async function buildE1InstructionResend({ row, keyring, signer, nowSeconds }) {
  const instruction = row?.e1_instruction;
  if (instruction?.state !== 'stale') {
    throw new E1Refusal(E1_ERROR_CODES.INSTRUCTION_STALE, 'Only an instruction the server reported as expired can be resent.');
  }
  if (row.e1_state !== 'decrypted' || !row.pg_e1?.m_event) {
    throw new E1Refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Refresh this message before resending its instruction.');
  }
  const manifest = verifyWriteManifestEvent(row.pg_e1.m_event);
  if (manifest.author_pubkey !== signer.pubkeyHex) {
    throw new E1Refusal(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'Only the author can resend an agent instruction.');
  }
  const active = await withRefusals(manifest.header.workspace_uuid, () => keyring.getActiveEpoch(manifest.header.workspace_uuid));
  return signE1Instruction({
    mEvent: row.pg_e1.m_event,
    recipients: instruction.recipients,
    signer,
    nowSeconds,
    parentInstructionUuid: instruction.instruction_uuid,
    currentPolicyGeneration: String(active.policy_generation),
  });
}

/**
 * Explicit same-author Ask again for an instruction this device withheld after
 * re-sealing the message under a changed workspace key. No instruction was ever
 * admitted for this M, so this is Tower's deferred initial I (empty parent,
 * `I[17] == M.H[11]`), valid only while the verified active generation still
 * equals the generation M was sealed under.
 */
export function assertE1DeferredInstructionRow({ row, withheld, signer }) {
  if (row?.e1_instruction?.state !== 'withheld' || !withheld) {
    throw new E1Refusal(E1_ERROR_CODES.INSTRUCTION_STALE, 'Only an agent request this device held back can be asked again.');
  }
  if (row.e1_state !== 'decrypted' || !row.pg_e1?.m_event || row.pg_e1.m_event.id !== withheld.m_event_id) {
    throw new E1Refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Refresh this message before asking the agent again.');
  }
  const manifest = verifyWriteManifestEvent(row.pg_e1.m_event);
  if (manifest.author_pubkey !== signer.pubkeyHex || withheld.author_pubkey !== signer.pubkeyHex) {
    throw new E1Refusal(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'Only the author can ask the agent again.');
  }
  // A persisted request must be the initial I over exactly this M (retries resend its bytes).
  if (withheld.i_event) {
    let instruction;
    try {
      instruction = verifyInstructionEvent(withheld.i_event, { writeEvent: row.pg_e1.m_event, writeManifest: manifest });
    } catch {
      instruction = null;
    }
    if (!instruction || instruction.parent_instruction_uuid !== '' || instruction.author_pubkey !== signer.pubkeyHex) {
      throw new Error('The saved agent request differs from its message. Recovery is required.');
    }
  }
  return manifest;
}

export async function buildE1DeferredInstruction({ row, withheld, signer, activeGeneration }) {
  const manifest = assertE1DeferredInstructionRow({ row, withheld, signer });
  if (String(activeGeneration) !== manifest.header.policy_generation) {
    throw new E1Refusal(E1_ERROR_CODES.AUTHORITY_CHANGED, 'The workspace key changed again, so the agent cannot be asked about this message. Send your request as a new message.');
  }
  return signE1Instruction({ mEvent: row.pg_e1.m_event, recipients: withheld.recipients, signer });
}

// --- Tasks ----------------------------------------------------------------

function taskPayloadFromLocal(task = {}, { metadata = {}, mentions = [] } = {}) {
  return {
    title: String(task.title ?? ''),
    description: String(task.description ?? ''),
    priority: String(task.priority ?? ''),
    mentions,
    metadata,
  };
}

export async function createE1Task({ context, channel, task, threadId, metadata, mentions, keyring, signer, requestOptions, deps = {} }) {
  // The encrypted task route has no clear thread link; refuse rather than drop it.
  if (threadId) throw unsupportedCapability('Creating encrypted tasks inside a thread');
  const recordUuid = requireUuidV4(task.record_id, 'This task');
  const payload = taskPayloadFromLocal(task, { metadata, mentions });
  const sealed = await withRefusals(context.workspaceId, () => sealE1Write({
    family: 'task',
    workspaceId: context.workspaceId,
    recordUuid,
    operation: 'create',
    channelUuid: channel.record_id,
    scopeUuid: text(channel.scope_id || channel.scope_l1_id),
    threadMode: 'none',
    payload,
    keyring,
    signer,
  }));
  const iEvent = await signE1Instruction({ mEvent: sealed.mEvent, recipients: sealed.recipients, signer });
  const body = {
    state: task.state || 'new',
    expected_policy_generation: expectedPolicyGeneration(sealed),
    e1: e1RequestEnvelope(sealed, { iEvent }),
  };
  assertClearFieldsOnly('task', body);
  const result = await (deps.createTowerPgChannelTask || createTowerPgChannelTask)(context.workspaceId, channel.record_id, body, requestOptions);
  return { result, sealed, payload };
}

export async function updateE1Task({ store, context, task, previousTask, metadata, mentions, rowVersion, state, keyring, signer, requestOptions, deps = {} }) {
  const recordUuid = requireUuidV4(task.record_id, 'This task');
  // Every task mutation re-encrypts the whole task, so both the base and the row it was built from must be
  // the same verified decrypted revision: a pending copy's notice text is never sealed as content.
  const previousRevisionId = text(previousTask?.e1_revision?.revision_write_uuid);
  if (!isE1RowEditable(previousTask) || !isE1RowEditable(task) || !previousRevisionId
    || text(task.e1_revision?.revision_write_uuid) !== previousRevisionId) {
    throw new E1Refusal(E1_ERROR_CODES.STALE_EPOCH, 'Refresh this task before editing it. Your edit has been kept.');
  }
  const channelId = text(task.pg_channel_id || task.channel_id);
  const payload = taskPayloadFromLocal(task, { metadata, mentions });
  const sealed = await withRefusals(context.workspaceId, () => sealE1Write({
    family: 'task',
    workspaceId: context.workspaceId,
    recordUuid,
    operation: 'update',
    previousRevisionId,
    baseRowVersion: rowVersion,
    channelUuid: channelId,
    scopeUuid: channelScopeId(store, channelId) || text(task.scope_id),
    threadMode: 'none',
    payload,
    keyring,
    signer,
  }));
  const iEvent = await signE1Instruction({ mEvent: sealed.mEvent, recipients: sealed.recipients, signer });
  // CAS (previous revision, base row version) is bound inside the signed manifest.
  const body = {
    ...(state !== undefined ? { state } : {}),
    expected_policy_generation: expectedPolicyGeneration(sealed),
    e1: e1RequestEnvelope(sealed, { iEvent }),
  };
  assertClearFieldsOnly('task', body);
  const result = await (deps.updateTowerPgTask || updateTowerPgTask)(context.workspaceId, recordUuid, body, requestOptions);
  return { result, sealed, payload };
}

// --- Documents ------------------------------------------------------------

function documentPayloadFromLocal(document = {}, { mentions = [], metadata = {} } = {}) {
  if (typeof document.e1_document_body !== 'string') {
    throw new E1Refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'The document body was not prepared for encryption. Your draft has been kept.');
  }
  return { title: String(document.title ?? ''), body: document.e1_document_body, mentions, metadata };
}

async function uploadE1Container(context, ownerNpub, sealed, requestOptions, deps) {
  const prepare = deps.prepareTowerPgStorageObject || prepareTowerPgStorageObject;
  const upload = deps.uploadStorageObject || uploadStorageObject;
  const complete = deps.completeStorageObject || completeStorageObject;
  // Fixed non-descriptive name/type and no metadata: titles never reach storage.
  const prepared = await prepare(context.workspaceId, {
    owner_npub: ownerNpub,
    content_type: E1_STORAGE_CONTENT_TYPE,
    size_bytes: sealed.containerBytes.byteLength,
    file_name: E1_STORAGE_FILE_NAME,
  }, requestOptions);
  await upload(prepared, sealed.containerBytes, E1_STORAGE_CONTENT_TYPE);
  await complete(prepared.object_id, { size_bytes: sealed.containerBytes.byteLength, sha256_hex: sealed.contentDigest });
  return prepared.object_id;
}

export async function writeE1Document({ context, channel, document, previousDocument = null, operation, mentions, metadata, saveFields = {}, keyring, signer, requestOptions, deps = {} }) {
  const recordUuid = requireUuidV4(document.record_id, 'This document');
  const payload = documentPayloadFromLocal(document, { mentions, metadata });
  const previousRevisionId = operation === 'update' ? text(previousDocument?.e1_revision?.revision_write_uuid || document.e1_revision?.revision_write_uuid) : '';
  if (operation === 'update' && !previousRevisionId) {
    throw new E1Refusal(E1_ERROR_CODES.STALE_EPOCH, 'Refresh this document before saving. Your draft has been kept.');
  }
  const content = await withRefusals(context.workspaceId, () => sealE1Content({
    family: 'document',
    workspaceId: context.workspaceId,
    recordUuid,
    channelUuid: channel.record_id,
    scopeUuid: text(channel.scope_id || channel.scope_l1_id),
    threadMode: 'none',
    payload,
    keyring,
  }));
  const storageObjectId = await uploadE1Container(context, context.workspaceOwnerNpub, content, requestOptions, deps);
  const sealed = await signE1WriteManifest({
    content,
    operation,
    previousRevisionId,
    baseRowVersion: saveFields.row_version,
    signer,
  });
  const iEvent = await signE1Instruction({ mEvent: sealed.mEvent, recipients: sealed.recipients, signer });
  // Only the edit lease travels clear; the base revision and row version are bound in M.
  const body = {
    ...(operation === 'update' && saveFields.lease_token ? { lease_token: saveFields.lease_token } : {}),
    expected_policy_generation: expectedPolicyGeneration(sealed),
    e1: e1RequestEnvelope(sealed, { storageObjectId, iEvent }),
  };
  assertClearFieldsOnly('document', body);
  const result = operation === 'create'
    ? await (deps.createTowerPgChannelDoc || createTowerPgChannelDoc)(context.workspaceId, channel.record_id, body, requestOptions)
    : await (deps.updateTowerPgDoc || updateTowerPgDoc)(context.workspaceId, recordUuid, body, requestOptions);
  return { result, sealed, payload, storageObjectId };
}

/** Operations without a qualified E1 route refuse before any network call. */
export function refuseUnsupportedE1Operation(what) {
  throw unsupportedCapability(what);
}
