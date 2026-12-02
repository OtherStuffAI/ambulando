import {
  E1_ERROR_CODES,
  E1Error,
  buildInstructionManifestJ,
  buildWriteManifestJ,
  canonicalizeInstructionRecipients,
  canonicalizeNotifyPubkeys,
  decodeBase64Url,
  encodeBase64Url,
  extractVisibleAgentMentionPubkeys,
  npubToCanonicalHex,
  parseInstructionEvent,
  randomUuidV4,
  verifyInstructionEvent,
  verifyWriteManifestEvent,
} from './sdk.js';
import { signE1EventWithSigner } from './signer.js';
import { PAYLOAD_CODECS, assertE1WebFamily } from './payloads.js';
import { E1_ROW_STATES, rowStateForError } from './errors.js';

const E1_APP_NAMESPACE = 'flightdeck';
const INSTRUCTION_TTL_SECONDS = 15 * 60;

function str(value) {
  return value === undefined || value === null ? '' : String(value);
}

/**
 * Custody contract used by the content boundary (implemented by the device key
 * store over the shared keyring; see key-store.js). Key bytes never reach this
 * module; the keyring seals and opens:
 *
 *   getActiveEpoch(workspaceId) -> { epoch, key_id, policy_generation }
 *   sealContent(header fields + plaintext) -> { header, contentDigest, containerBytes }
 *   openContent({ workspace_uuid, epoch, containerBytes, expectedContext, expectedContentDigest })
 *
 * All throw E1 errors (`missing_epoch_key`, `keyring_locked`) instead of
 * returning nothing, so callers can never fall back to plaintext.
 */
function assertKeyring(keyring) {
  if (!keyring || typeof keyring.getActiveEpoch !== 'function' || typeof keyring.sealContent !== 'function' || typeof keyring.openContent !== 'function') {
    throw new E1Error(E1_ERROR_CODES.MISSING_EPOCH_KEY, 'Workspace keyring is not available');
  }
}

function threadFields(threadMode, threadUuid) {
  if (!['none', 'root', 'reply'].includes(threadMode)) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unknown thread_mode ${threadMode}`);
  }
  if (threadMode === 'none') return { thread_mode: 'none', thread_uuid: '' };
  if (!threadUuid) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `thread_mode ${threadMode} requires thread_uuid`);
  return { thread_mode: threadMode, thread_uuid: threadUuid };
}

/** Visible canonical agent mentions in the exact plaintext become explicit_mention recipients. */
export function explicitMentionRecipients(plaintextText) {
  const pubkeys = extractVisibleAgentMentionPubkeys(plaintextText);
  return canonicalizeInstructionRecipients(pubkeys.map((pubkey) => ['agent', pubkey, 'explicit_mention', '']));
}

/** Human mentions route label-free through M[10]; agents are never notified this way. */
function notifyPubkeysFromMentions(mentions = []) {
  const pubkeys = new Set();
  for (const mention of Array.isArray(mentions) ? mentions : []) {
    if (mention?.type !== 'person' || !mention.npub) continue;
    try {
      pubkeys.add(npubToCanonicalHex(mention.npub));
    } catch {
      // Non-canonical npub: skip rather than disclose an unverified identity.
    }
  }
  return canonicalizeNotifyPubkeys([...pubkeys]);
}

/**
 * Encrypts and signs one immutable record revision. Returns the frozen (B, M)
 * pair; the caller persists it as the durable outbox command so retries resend
 * identical bytes under the same operation_uuid.
 */
export async function sealE1Write(input) {
  const content = await sealE1Content(input);
  return signE1WriteManifest({ ...input, content });
}

/**
 * Encrypts one revision under the active epoch. Separate from manifest signing
 * so a document body can be uploaded before the update is signed.
 */
export async function sealE1Content(input) {
  const {
    family, workspaceId, recordUuid, keyring,
    channelUuid = '', scopeUuid = '', threadMode = 'none', threadUuid = '', payload = {},
  } = input;
  assertE1WebFamily(family);
  assertKeyring(keyring);
  const codec = PAYLOAD_CODECS[family];
  const plaintext = codec.encode(payload);
  const thread = threadFields(threadMode, threadUuid);
  const revisionWriteUuid = randomUuidV4();
  // The keyring fills epoch, key_id and policy_generation from its verified active head.
  const sealed = await keyring.sealContent({
    workspace_uuid: workspaceId,
    app_namespace: E1_APP_NAMESPACE,
    family,
    record_uuid: recordUuid,
    revision_write_uuid: revisionWriteUuid,
    purpose: codec.purpose,
    channel_uuid: channelUuid,
    thread_uuid: thread.thread_uuid,
    scope_uuid: scopeUuid,
    parent_family: '',
    parent_record_uuid: '',
    thread_mode: thread.thread_mode,
    plaintext,
  });
  return {
    family,
    header: sealed.header,
    contentDigest: sealed.contentDigest,
    containerBytes: sealed.containerBytes,
    revisionWriteUuid,
    notifyPubkeys: notifyPubkeysFromMentions(payload.mentions),
    recipients: explicitMentionRecipients(new TextDecoder().decode(plaintext)),
  };
}

/** Signs M over a sealed revision; the result is the frozen (B, M) outbox pair. */
export async function signE1WriteManifest(input) {
  const { content: sealed, operation, signer, previousRevisionId = '', baseRowVersion = '', nowSeconds } = input;
  const operationUuid = input.operationUuid || randomUuidV4();
  const manifest = {
    header: sealed.header,
    content_digest: sealed.contentDigest,
    author_pubkey: signer.pubkeyHex,
    previous_revision_id: operation === 'update' ? str(previousRevisionId) : '',
    base_row_version: operation === 'update' ? str(baseRowVersion) : '',
    operation,
    operation_uuid: operationUuid,
    attachment_refs: [],
    notify_pubkeys: sealed.notifyPubkeys,
  };
  const createdAt = Number.isInteger(nowSeconds) ? nowSeconds : Math.floor(Date.now() / 1000);
  const mEvent = await signE1EventWithSigner(signer, 'nstack-write-v1', buildWriteManifestJ(manifest), createdAt);
  // Re-verify the signed manifest exactly as a receiver would.
  const verified = verifyWriteManifestEvent(mEvent);
  if (verified.content_digest !== sealed.contentDigest) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Signed manifest digest mismatch');
  }
  return { ...sealed, mEvent, operationUuid };
}

/**
 * Signs the instruction at first transmission over an already-frozen M (§4.4
 * deferred local I signing), or as an explicit same-author resend after a
 * terminal `instruction_stale`. Only same-author explicit_mention instructions
 * are produced; scheduled/trigger shapes are never built by the web client.
 */
export async function signE1Instruction({
  mEvent, recipients, signer, nowSeconds, ttlSeconds = INSTRUCTION_TTL_SECONDS,
  parentInstructionUuid = '', currentPolicyGeneration = '',
}) {
  if (!recipients?.length) return null;
  const manifest = verifyWriteManifestEvent(mEvent);
  if (manifest.author_pubkey !== signer.pubkeyHex) {
    throw new E1Error(E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY, 'Only the author can instruct agents over this revision');
  }
  // An explicit same-author resend binds the prior instruction and the current
  // policy generation (M.H[11] <= I[17] <= current); an initial send uses M.H[11].
  if (parentInstructionUuid && !currentPolicyGeneration) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'A resend requires the current policy generation');
  }
  const h = manifest.header;
  const createdAt = Number.isInteger(nowSeconds) ? nowSeconds : Math.floor(Date.now() / 1000);
  const instruction = {
    workspace_uuid: h.workspace_uuid,
    app_namespace: h.app_namespace,
    family: h.family,
    record_uuid: h.record_uuid,
    revision_write_uuid: h.revision_write_uuid,
    channel_uuid: h.channel_uuid,
    thread_uuid: h.thread_uuid,
    scope_uuid: h.scope_uuid,
    parent_family: h.parent_family,
    parent_record_uuid: h.parent_record_uuid,
    thread_mode: h.thread_mode,
    author_pubkey: signer.pubkeyHex,
    recipients: canonicalizeInstructionRecipients(recipients),
    instruction_uuid: randomUuidV4(),
    operation_uuid: randomUuidV4(),
    policy_generation: parentInstructionUuid ? str(currentPolicyGeneration) : h.policy_generation,
    epoch: h.epoch,
    key_id: h.key_id,
    content_digest: manifest.content_digest,
    m_event_id: mEvent.id,
    created_seconds: String(createdAt),
    expires_seconds: String(createdAt + ttlSeconds),
    parent_instruction_uuid: parentInstructionUuid,
    trigger_revision: '',
  };
  const iEvent = await signE1EventWithSigner(signer, 'nstack-instruction-v2', buildInstructionManifestJ(instruction), createdAt);
  verifyInstructionEvent(iEvent, {
    writeEvent: mEvent,
    writeManifest: manifest,
    ...(parentInstructionUuid ? { currentPolicyGeneration: str(currentPolicyGeneration) } : {}),
  });
  return iEvent;
}

/** The wire `e1` object for existing record routes (backend draft shape). */
export function e1RequestEnvelope(sealed, { storageObjectId = '', iEvent = null } = {}) {
  const envelope = { m_event: sealed.mEvent };
  if (sealed.header.purpose === 'doc-body') {
    if (!storageObjectId) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Encrypted document body must be uploaded first');
    envelope.storage_object_id = storageObjectId;
  } else {
    envelope.container_b64url = encodeBase64Url(sealed.containerBytes);
  }
  if (iEvent) envelope.i_event = iEvent;
  return envelope;
}

/**
 * Route context a reader independently expects for a materialised row. Header
 * fields that the route does not pin are still bound by the signed M and AEAD.
 */
function expectedContextFromRoute({ family, workspaceId, recordId, channelId = '', scopeId = '', threadId = '', threadMode = null }) {
  return {
    workspace_uuid: str(workspaceId),
    app_namespace: E1_APP_NAMESPACE,
    family,
    record_uuid: str(recordId),
    channel_uuid: str(channelId),
    scope_uuid: str(scopeId),
    thread_uuid: str(threadId),
    thread_mode: threadMode,
  };
}

function assertRouteBinding(header, route) {
  const mismatches = [];
  for (const field of ['workspace_uuid', 'app_namespace', 'family', 'record_uuid']) {
    if (header[field] !== route[field]) mismatches.push(field);
  }
  // Channel/scope/thread are compared whenever the route row states them.
  for (const field of ['channel_uuid', 'scope_uuid', 'thread_uuid']) {
    if (route[field] && header[field] !== route[field]) mismatches.push(field);
  }
  if (route.thread_mode && header.thread_mode !== route.thread_mode) mismatches.push('thread_mode');
  if (mismatches.length) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `E1 header does not match this record: ${mismatches.join(', ')}`);
  }
}

/**
 * Verifies and decrypts one materialised revision. Never throws: returns a row
 * state so the UI can show locked/missing-key/unsupported/verify-failed notices
 * and never falls back to the server placeholder.
 */
export async function openE1Record({ family, metadataE1, route, keyring, containerBytes = null, expectedAuthorPubkey = '', expectedCreatorPubkey = '' }) {
  try {
    assertE1WebFamily(family);
    assertKeyring(keyring);
    if (!metadataE1 || typeof metadataE1 !== 'object') throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Missing E1 metadata');
    const manifest = verifyWriteManifestEvent(metadataE1.m_event);
    const header = manifest.header;
    assertRouteBinding(header, expectedContextFromRoute({ family, ...route }));
    // The signed author (M[4] == event.pubkey, checked by the SDK) is authoritative.
    // A server actor claim that disagrees means the row is misattributed or forged.
    if (expectedAuthorPubkey && manifest.author_pubkey !== expectedAuthorPubkey) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E1 author does not match the record actor');
    }
    if (expectedCreatorPubkey && manifest.operation === 'create' && manifest.author_pubkey !== expectedCreatorPubkey) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'E1 author does not match the record creator');
    }
    if (metadataE1.content_digest && metadataE1.content_digest !== manifest.content_digest) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Server digest does not match the signed manifest');
    }
    if (metadataE1.revision_write_uuid && metadataE1.revision_write_uuid !== header.revision_write_uuid) {
      throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Server revision does not match the signed manifest');
    }
    const codec = PAYLOAD_CODECS[family];
    let bytes = containerBytes;
    if (!bytes && codec.purpose === 'record') {
      if (typeof metadataE1.container_b64url !== 'string') throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Missing inline container');
      bytes = decodeBase64Url(metadataE1.container_b64url, { fieldName: 'container_b64url' });
    }
    if (!bytes) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Missing encrypted body');
    const expectedContext = {
      workspace_uuid: header.workspace_uuid,
      app_namespace: header.app_namespace,
      family: header.family,
      record_uuid: header.record_uuid,
      revision_write_uuid: header.revision_write_uuid,
      purpose: codec.purpose,
      channel_uuid: header.channel_uuid,
      thread_uuid: header.thread_uuid,
      scope_uuid: header.scope_uuid,
      parent_family: header.parent_family,
      parent_record_uuid: header.parent_record_uuid,
      thread_mode: header.thread_mode,
    };
    const opened = await keyring.openContent({
      workspace_uuid: header.workspace_uuid,
      epoch: header.epoch,
      key_id: header.key_id,
      containerBytes: bytes,
      expectedContext,
      expectedContentDigest: manifest.content_digest,
    });
    return {
      state: E1_ROW_STATES.DECRYPTED,
      payload: codec.decode(opened.plaintext),
      revision: {
        revision_write_uuid: header.revision_write_uuid,
        content_digest: manifest.content_digest,
        epoch: header.epoch,
        key_id: header.key_id,
        author_pubkey: manifest.author_pubkey,
        operation: manifest.operation,
        thread_mode: header.thread_mode,
        thread_uuid: header.thread_uuid,
      },
    };
  } catch (error) {
    return { state: rowStateForError(error), payload: null, revision: null };
  }
}

/**
 * Instruction outcome for one I this row's M carried. The receipt is the
 * write/resend response's `e1_receipts.instruction` (or a row echo of the same
 * shape: `{ status, i_event_id }`). Only `stale` (terminal `instruction_stale`)
 * permits an explicit resend; anything the server did not confirm for this exact
 * I stays `unconfirmed` and is never resent automatically. An I that does not
 * verify over M is ignored.
 */
export function instructionStateFor(iEvent, { mEvent, receipt = null } = {}) {
  if (!iEvent || !mEvent) return null;
  let instruction;
  try {
    // A resend's generation upper bound is its own I[17]; resend admission rechecks it live.
    const parsed = parseInstructionEvent(iEvent);
    instruction = verifyInstructionEvent(iEvent, {
      writeEvent: mEvent,
      ...(parsed.parent_instruction_uuid ? { currentPolicyGeneration: parsed.policy_generation } : {}),
    });
  } catch {
    return null;
  }
  const confirmed = receipt && receipt.i_event_id === iEvent.id ? String(receipt.status || '') : '';
  return {
    state: confirmed === 'admitted' ? 'admitted' : confirmed === 'instruction_stale' ? 'stale' : 'unconfirmed',
    instruction_uuid: instruction.instruction_uuid,
    i_event_id: iEvent.id,
    recipients: instruction.recipients,
  };
}

/** Row echo (`metadata.e1.i_event` + `instruction_status`) as an instruction state. */
export function instructionStateFromRowEcho(metadataE1) {
  const iEvent = metadataE1?.i_event;
  if (!iEvent) return null;
  return instructionStateFor(iEvent, {
    mEvent: metadataE1.m_event,
    receipt: { status: metadataE1.instruction_status, i_event_id: iEvent.id },
  });
}
