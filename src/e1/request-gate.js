import { E1Refusal, unknownWorkspaceStateRefusal, unsupportedCapability } from './errors.js';
import { assertClearFieldsOnly } from './payloads.js';
import {
  decodeBase64Url,
  headerToJ,
  parseE1Container,
  parseEpochManifestEvent,
  parseInstructionEvent,
  parsePolicyManifestEvent,
  parseRecipientProofEvent,
  sha256Hex,
  verifyInstructionEvent,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
  verifyWriteManifestEvent,
} from './sdk.js';
import { E1_WORKSPACE_STATES, resolveWorkspaceE1State, sessionIdentityHex } from './workspace-mode.js';
import { resolveTowerPgWorkspaceContext } from '../pg-workspace-context.js';

// Central request-layer gate (H2). Every Flight Deck network request built by
// src/api.js passes through `assertE1RequestAllowed` before signing and again
// before bytes leave the browser. For a workspace whose E1 state is encrypted
// or unknown, mutations are denied by default. The only exceptions are:
//   1. a reviewed structural allowlist whose bodies may hold ids, enums,
//      counters and tokens only (no free text), and
//   2. qualified E1 content routes whose bodies are validated by inspection
//      (clear-field allowlist, SDK-verified M bound to the route workspace,
//      family, record, channel and signed-in author, and a parsed container).
// There is no caller-supplied "trusted" flag: qualification comes only from the
// request content. Reads are allowed except search, whose query is user text.
// Standard workspaces are untouched.

const PG_WORKSPACE_PATH = /^\/api\/v4\/flightdeck-pg\/workspaces\/([^/]+)(\/.*)?$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const TASK_STATES = new Set(['new', 'ready', 'in_progress', 'blocked', 'review', 'done', 'archive']);
const E1_STORAGE_FILE_NAME = 'nstack-e1.bin';
const E1_STORAGE_CONTENT_TYPE = 'application/octet-stream';
const SEG = '([^/]+)';

function route(method, pattern, check, params = []) {
  return { method, pattern: new RegExp(`^${pattern}$`), check, params };
}

// A plain JSON object literal: FormData, URLSearchParams, Blob, streams, buffers
// and class instances are never plain objects here.
function plainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function refusal(detail) {
  return new E1Refusal('plaintext_write_rejected', 'This action would send unencrypted content to an encrypted workspace, so nothing was sent. Your draft has been kept.', { detail });
}

// Signed E1 events travel as exact NIP-01 objects: these seven keys, nothing else.
const NIP01_KEYS = 'content,created_at,id,kind,pubkey,sig,tags';

function assertStrictEvent(event, what) {
  if (!plainObject(event) || Object.keys(event).sort().join(',') !== NIP01_KEYS) throw refusal(`${what} must be an exact signed event object`);
}

// Typed field schemas. Structural bodies may hold only ids, enums, counters,
// booleans and server-issued opaque tokens; a single-word string is not an id.
const FIELD = Object.freeze({
  uuid: (value) => typeof value === 'string' && UUID.test(value),
  hex64: (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
  count: (value) => Number.isSafeInteger(value) && value >= 0,
  bool: (value) => typeof value === 'boolean',
  npub: (value) => typeof value === 'string' && /^npub1[02-9ac-hj-np-z]{58}$/.test(value),
  // Echo of a server-issued lease token; never derived from user input.
  leaseToken: (value) => typeof value === 'string' && /^[A-Za-z0-9_-]{16,512}$/.test(value),
  enumOf: (values) => (value) => values.includes(value),
  constant: (expected) => (value) => value === expected,
});

const TASK_STATE = FIELD.enumOf([...TASK_STATES]);

// Record-sync (protocol v2) device checkpoints, typed exactly as Tower validates them
// (flightdeck-pg.ts record-sync routes; flightdeck-record-{checkpoints,adoption,priority,large}.ts).
// Tower's record family enum (flightdeck-record-families.ts recordFamilies).
export const E1_RECORD_SYNC_FAMILIES = Object.freeze(['scope_order', 'scope', 'channel', 'thread', 'message', 'task', 'task_comment',
  'task_assignment', 'doc', 'doc_comment', 'file', 'file_folder', 'audio_note', 'daily_note', 'personal_wapp', 'resource_view_state',
  'autopilot_connection', 'workspace_agent', 'feed_subscription', 'feed_item_state', 'context_component', 'context_reference', 'personal_pin']);
const RECORD_SYNC_LIMIT = 200;
const DECIMAL = (value) => typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value);
const CLIENT_ID = (value) => FIELD.uuid(value) && value !== '00000000-0000-0000-0000-000000000000';
const RECORD_FAMILY = FIELD.enumOf(E1_RECORD_SYNC_FAMILIES);
// Record identities: a row UUID, task_assignment `task:actor`, resource_view_state `viewer:type:resource`.
const RECORD_ID = (value) => typeof value === 'string' && (
  FIELD.uuid(value)
  || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
  || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(thread|task|document):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
);

function exactKeys(value, keys) {
  return plainObject(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
}

function boundedRows(value, check, { min = 0 } = {}) {
  return Array.isArray(value) && value.length >= min && value.length <= RECORD_SYNC_LIMIT && value.every(check);
}

const RECEIPT_ROW = (row) => exactKeys(row, ['manifest_id', 'sha256']) && FIELD.uuid(row.manifest_id) && FIELD.hex64(row.sha256);
const INVENTORY_ROW = (row) => plainObject(row) && RECORD_FAMILY(row.family) && RECORD_ID(row.id) && (
  (exactKeys(row, ['family', 'id', 'state']) && row.state === 'missing')
  || (exactKeys(row, ['family', 'id', 'state', 'version']) && ['active', 'deleted'].includes(row.state) && DECIMAL(row.version))
);
const REPAIRED_ROW = (row) => exactKeys(row, ['family', 'id', 'state', 'version']) && RECORD_FAMILY(row.family) && RECORD_ID(row.id)
  && ['active', 'deleted'].includes(row.state) && DECIMAL(row.version);
const REPAIR_ROW = (row) => plainObject(row) && RECORD_FAMILY(row.family) && RECORD_ID(row.id)
  && (exactKeys(row, ['family', 'id']) || (exactKeys(row, ['family', 'id', 'version']) && DECIMAL(row.version)));

const NO_BODY = (body) => body === undefined || body === null;

function recordSyncBody(check) {
  const inspect = (body) => {
    if (!check(body)) throw refusal('Record-sync request does not match the typed checkpoint shape');
  };
  if (check === NO_BODY) inspect.bodyless = true;
  return inspect;
}

const VIEW_TYPE = FIELD.enumOf(['thread', 'task', 'document']);
const LEASE_ENTITY = FIELD.enumOf(['doc', 'document', 'task', 'scope']);

function schemaBody(schema, { required = [] } = {}) {
  return (body) => {
    if (body === undefined || body === null) {
      if (required.length) throw refusal('Structural request body is missing');
      return;
    }
    if (!plainObject(body)) throw refusal('Structural request body is not an object');
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      if (!schema[key]) throw refusal(`Structural request carries a non-allowlisted field: ${key}`);
      if (!schema[key](value)) throw refusal(`Structural field ${key} is not a typed routing value`);
    }
    for (const key of required) if (body[key] === undefined) throw refusal(`Structural field ${key} is required`);
  };
}

const VIEWED_RESOURCE = schemaBody({ resource_type: VIEW_TYPE, resource_id: FIELD.uuid, viewed_activity_version: FIELD.count }, { required: ['resource_type', 'resource_id'] });

// Reviewed structural operations for encrypted or unknown workspaces. No wildcard.
// `params` lists the type of each path segment captured by the pattern.
const STRUCTURAL_WORKSPACE_ROUTES = Object.freeze([
  route('POST', '/edit-leases/acquire', schemaBody({
    entity_type: LEASE_ENTITY, entity_id: FIELD.uuid, ttl_seconds: FIELD.count,
    document_edit_protocol: FIELD.constant('document_edit_session_v1'), editor_session_id: FIELD.uuid,
    takeover: FIELD.bool, expected_lease_id: FIELD.uuid,
  }, { required: ['entity_type', 'entity_id'] })),
  route('POST', `/edit-leases/${SEG}/renew`, schemaBody({ lease_token: FIELD.leaseToken, ttl_seconds: FIELD.count }), [FIELD.uuid]),
  route('POST', `/edit-leases/${SEG}/release`, schemaBody({ lease_token: FIELD.leaseToken }), [FIELD.uuid]),
  route('PUT', `/resource-view-states/${SEG}/${SEG}`, schemaBody({ viewed_activity_version: FIELD.count }), [VIEW_TYPE, FIELD.uuid]),
  route('POST', '/resource-view-states/mark-viewed', (body) => {
    schemaBody({ resources: (value) => Array.isArray(value) && value.length <= 500 }, { required: ['resources'] })(body);
    for (const resource of body.resources) VIEWED_RESOURCE(resource);
  }),
  // No clear task state route: NStack blocks it in encrypted workspaces; state rides the E1 PATCH.
  // Existing membership administration, without free-text profile fields.
  route('POST', '/members', schemaBody({
    member_npub: FIELD.npub, kind: FIELD.enumOf(['human', 'agent']), role: FIELD.constant('member'),
  }, { required: ['member_npub'] })),
  route('POST', `/members/${SEG}/removal-preview`, schemaBody({}), [FIELD.uuid]),
  // Adding an existing (or, with ensure_workspace_member, a new) member to a group: identity fields only. Tower enforces
  // workspace.manage. Group create, rename, nesting, removal and channel grants stay unsupported.
  route('POST', `/groups/${SEG}/members`, (body) => {
    schemaBody({ member_npub: FIELD.npub, ensure_workspace_member: FIELD.bool, kind: FIELD.enumOf(['human', 'agent']) },
      { required: ['member_npub'] })(body);
    if (body.kind !== undefined && body.ensure_workspace_member !== true) throw refusal('Structural field kind needs ensure_workspace_member');
  }, [FIELD.uuid]),
  // Record-sync device checkpoints: without these an encrypted workspace cannot sync at all.
  route('POST', `/record-sync/clients/${SEG}`, recordSyncBody(NO_BODY), [CLIENT_ID]),
  route('DELETE', `/record-sync/clients/${SEG}`, recordSyncBody(NO_BODY), [CLIENT_ID]),
  route('POST', `/record-sync/clients/${SEG}/ack`, recordSyncBody((body) => plainObject(body)
    && Object.keys(body).every((key) => ['cursor', 'expected_revision', 'large_record_receipts'].includes(key))
    && FIELD.uuid(body.cursor) && DECIMAL(body.expected_revision)
    && (body.large_record_receipts === undefined || boundedRows(body.large_record_receipts, RECEIPT_ROW))), [CLIENT_ID]),
  route('POST', `/record-sync/clients/${SEG}/adoption`, recordSyncBody((body) => (
    (exactKeys(body, ['request_id', 'manifest_cursor', 'expected_checkpoint_revision'])
      && FIELD.uuid(body.request_id) && FIELD.uuid(body.manifest_cursor) && DECIMAL(body.expected_checkpoint_revision))
    || (exactKeys(body, ['cursor', 'inventory']) && FIELD.uuid(body.cursor) && boundedRows(body.inventory, INVENTORY_ROW))
    || (exactKeys(body, ['cursor', 'repaired']) && FIELD.uuid(body.cursor) && boundedRows(body.repaired, REPAIRED_ROW))
  )), [CLIENT_ID]),
  route('POST', '/record-sync/repair', recordSyncBody((body) => exactKeys(body, ['records']) && boundedRows(body.records, REPAIR_ROW, { min: 1 }))),
  route('POST', `/members/${SEG}/remove`, schemaBody({ confirmation_token: FIELD.uuid, confirm_npub: FIELD.npub }, { required: ['confirmation_token', 'confirm_npub'] }), [FIELD.uuid]),
]);

// Non-workspace routes that never carry workspace content.
const STRUCTURAL_GLOBAL_ROUTES = Object.freeze([
  route('POST', '/api/v4/user/workspace-keys', schemaBody({ workspace_owner_npub: FIELD.npub, ws_key_npub: FIELD.npub })),
]);

// --- Qualified E1 storage objects ------------------------------------------

const e1StorageObjects = new Map();

function neutralStoragePrepare(body) {
  return plainObject(body)
    && Object.keys(body).every((key) => ['owner_npub', 'content_type', 'size_bytes', 'file_name'].includes(key))
    && body.file_name === E1_STORAGE_FILE_NAME
    && body.content_type === E1_STORAGE_CONTENT_TYPE
    && Number.isInteger(body.size_bytes) && body.size_bytes > 0
    && FIELD.npub(body.owner_npub);
}

/**
 * Called by api.js after a workspace storage prepare returns. Only the neutral
 * E1 prepare shape registers an object; registration binds the object id and
 * upload URL to that workspace for the following upload/complete/record write.
 */
export function noteE1StoragePrepared(workspaceId, body, result) {
  if (!neutralStoragePrepare(body) || !result?.object_id || !workspaceId) return;
  e1StorageObjects.set(String(result.object_id), {
    workspaceId: String(workspaceId),
    uploadUrl: String(result.upload_url || ''),
    sizeBytes: body.size_bytes,
    digest: '',
    header: null,
  });
}

async function bytesOf(body) {
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof Blob !== 'undefined' && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  return null;
}

async function validateE1Upload(entry, bytes) {
  if (!bytes || bytes.byteLength !== entry.sizeBytes) throw refusal('Upload is not the prepared encrypted container');
  let header;
  try {
    ({ header } = parseE1Container(bytes, 'doc-body'));
  } catch {
    throw refusal('Upload is not an encrypted container');
  }
  if (header.workspace_uuid !== entry.workspaceId) throw refusal('Encrypted container belongs to another workspace');
  entry.digest = await sha256Hex(bytes);
  entry.header = header;
}

// --- Qualified E1 record routes ----------------------------------------------

// Typed values for the reviewed clear fields of qualified record routes.
const CLEAR_VALUE = Object.freeze({
  thread_id: FIELD.uuid,
  create_thread: FIELD.constant(true),
  state: TASK_STATE,
  lease_token: FIELD.leaseToken,
  expected_policy_generation: FIELD.count,
  expected_membership_revision: FIELD.count,
});

function assertClearValues(body) {
  for (const [key, value] of Object.entries(body)) {
    if (key === 'e1' || value === undefined) continue;
    if (!CLEAR_VALUE[key]?.(value)) throw refusal(`${key} must be a typed routing value`);
  }
}

function sameHeader(a, b) {
  return JSON.stringify(headerToJ(a)) === JSON.stringify(headerToJ(b));
}

function e1RecordRoute(family, operation) {
  return async (body, { workspaceId, params, identityHex }) => {
    if (!plainObject(body) || !plainObject(body.e1)) throw refusal('Encrypted workspaces require an encrypted body');
    try {
      assertClearFieldsOnly(family, body);
    } catch {
      throw refusal('Request carries non-allowlisted clear fields');
    }
    assertClearValues(body);
    const extraE1 = Object.keys(body.e1).filter((key) => !['m_event', 'container_b64url', 'storage_object_id', 'i_event'].includes(key));
    if (extraE1.length) throw refusal('Unknown e1 envelope fields');
    assertStrictEvent(body.e1.m_event, 'Write manifest');
    if (body.e1.i_event !== undefined) assertStrictEvent(body.e1.i_event, 'Instruction');
    let manifest;
    try {
      manifest = verifyWriteManifestEvent(body.e1.m_event);
    } catch {
      throw refusal('Write manifest does not verify');
    }
    const h = manifest.header;
    if (manifest.author_pubkey !== identityHex) throw refusal('Write manifest is not signed by the signed-in account');
    if (h.workspace_uuid !== workspaceId || h.family !== family || manifest.operation !== operation) {
      throw refusal('Write manifest does not match this route');
    }
    if (operation === 'create' && h.channel_uuid !== params[0]) throw refusal('Write manifest channel does not match this route');
    if (operation === 'update' && h.record_uuid !== params[0]) throw refusal('Write manifest record does not match this route');
    if (family === 'document') {
      if (body.e1.container_b64url !== undefined) throw refusal('Document bodies must be uploaded containers');
      const entry = e1StorageObjects.get(String(body.e1.storage_object_id || ''));
      if (!entry || entry.workspaceId !== workspaceId || !entry.header) throw refusal('Document container was not uploaded through the encrypted path');
      if (entry.digest !== manifest.content_digest || !sameHeader(entry.header, h)) throw refusal('Uploaded container does not match the write manifest');
    } else {
      if (body.e1.storage_object_id !== undefined || typeof body.e1.container_b64url !== 'string') throw refusal('Inline container is required');
      let bytes;
      let parsed;
      try {
        bytes = decodeBase64Url(body.e1.container_b64url, { fieldName: 'container_b64url' });
        parsed = parseE1Container(bytes, 'record');
      } catch {
        throw refusal('Inline container does not parse');
      }
      if (!sameHeader(parsed.header, h) || (await sha256Hex(bytes)) !== manifest.content_digest) {
        throw refusal('Inline container does not match the write manifest');
      }
    }
    if (body.e1.i_event !== undefined) {
      try {
        verifyInstructionEvent(body.e1.i_event, { writeEvent: body.e1.m_event, writeManifest: manifest });
      } catch {
        throw refusal('Instruction does not bind to the write manifest');
      }
    }
  };
}

const QUALIFIED_WORKSPACE_ROUTES = Object.freeze([
  route('POST', `/channels/${SEG}/messages`, e1RecordRoute('message', 'create'), [FIELD.uuid]),
  route('POST', `/channels/${SEG}/tasks`, e1RecordRoute('task', 'create'), [FIELD.uuid]),
  route('PATCH', `/tasks/${SEG}`, e1RecordRoute('task', 'update'), [FIELD.uuid]),
  route('POST', `/channels/${SEG}/docs`, e1RecordRoute('document', 'create'), [FIELD.uuid]),
  route('PATCH', `/docs/${SEG}`, e1RecordRoute('document', 'update'), [FIELD.uuid]),
  // Explicit same-author standalone I: a resend after a terminal instruction_stale (parent-bound), or
  // Ask again for an instruction this device held back after a key change (Tower's deferred initial I,
  // empty parent; Tower admits it only while the message has no prior instruction).
  route('POST', '/encryption/instructions', (body, { workspaceId, identityHex }) => {
    if (!plainObject(body) || Object.keys(body).some((key) => key !== 'i_event' && key !== 'expected_policy_generation')) throw refusal('Instruction resend carries non-allowlisted fields');
    assertStrictEvent(body.i_event, 'Instruction');
    let instruction;
    try {
      instruction = parseInstructionEvent(body.i_event);
    } catch {
      throw refusal('Instruction does not verify');
    }
    if (instruction.author_pubkey !== identityHex || instruction.workspace_uuid !== workspaceId
      || instruction.trigger_revision !== '') {
      throw refusal('Only a same-author resend bound to this workspace is allowed');
    }
    // The required policy fence must be exactly the generation the I was signed under.
    if (!FIELD.count(body.expected_policy_generation) || body.expected_policy_generation !== Number(instruction.policy_generation)) {
      throw refusal('Instruction resend policy generation must match the signed instruction');
    }
  }),
  route('POST', '/storage/prepare', (body) => {
    if (!neutralStoragePrepare(body)) throw refusal('Storage prepare must use the neutral encrypted container shape');
  }),
]);

// --- Qualified E1 governance routes -------------------------------------------
// Bodies hold only signed E1 governance events bound to the route workspace and
// the signed-in issuer, plus typed CAS counters. No free text can ride along.

function governanceBody(body, allowed, required) {
  if (!plainObject(body)) throw refusal('Governance request body must be a JSON object');
  for (const key of Object.keys(body)) if (!allowed.includes(key)) throw refusal(`Governance request carries a non-allowlisted field: ${key}`);
  for (const key of required) if (body[key] === undefined) throw refusal(`Governance field ${key} is required`);
  for (const key of ['expected_policy_generation', 'expected_membership_revision']) {
    if (body[key] !== undefined && !FIELD.count(body[key])) throw refusal(`${key} must be a typed counter`);
  }
}

function parsed(parse, event, what) {
  assertStrictEvent(event, what);
  try {
    return parse(event);
  } catch {
    throw refusal(`${what} does not verify`);
  }
}

function checkPolicyAndEpoch(body, { workspaceId, identityHex }) {
  const policy = parsed(parsePolicyManifestEvent, body.policy_event, 'Policy event');
  if (policy.workspace_uuid !== workspaceId || policy.issuer_pubkey !== identityHex || body.policy_event.pubkey !== identityHex) {
    throw refusal('Policy event is not bound to this workspace and account');
  }
  if (body.epoch_event !== undefined) {
    const epoch = parsed(parseEpochManifestEvent, body.epoch_event, 'Epoch event');
    if (epoch.workspace_uuid !== workspaceId || body.epoch_event.id !== policy.epoch_manifest_digest || body.epoch_event.pubkey !== identityHex) {
      throw refusal('Epoch event is not bound to this policy');
    }
  }
  return policy;
}

const GOVERNANCE_WORKSPACE_ROUTES = Object.freeze([
  route('POST', '/encryption/policy', (body, context) => {
    governanceBody(body, ['expected_policy_generation', 'expected_membership_revision', 'policy_event', 'epoch_event'], ['expected_policy_generation', 'policy_event']);
    checkPolicyAndEpoch(body, context);
  }),
  route('POST', '/encryption/invite-anchors', (body, { workspaceId, identityHex }) => {
    governanceBody(body, ['anchor_event'], ['anchor_event']);
    const anchor = parsed(verifyInviteAnchorEvent, body.anchor_event, 'Invite anchor');
    if (anchor.workspace_uuid !== workspaceId || anchor.inviter_pubkey !== identityHex) throw refusal('Invite anchor is not bound to this workspace and account');
  }),
  route('POST', '/encryption/recipient-proofs', (body, { workspaceId, identityHex }) => {
    governanceBody(body, ['proof_event'], ['proof_event']);
    const proof = parsed(parseRecipientProofEvent, body.proof_event, 'Recipient proof');
    if (proof.workspace_uuid !== workspaceId || proof.recipient_pubkey !== identityHex) throw refusal('Recipient proof is not bound to this workspace and account');
  }),
  route('POST', '/encryption/grants', (body, { workspaceId, identityHex }) => {
    governanceBody(body, ['expected_membership_revision', 'expected_policy_generation', 'grant_event'], ['expected_membership_revision', 'grant_event']);
    const grant = parsed(verifyKeyGrantOuterEvent, body.grant_event, 'Key grant');
    if (grant.workspace_uuid !== workspaceId || grant.issuer_pubkey !== identityHex) throw refusal('Key grant is not bound to this workspace and account');
  }),
]);

// Greenfield encrypted genesis (no workspace exists yet). Names must be neutral
// structural labels (ENC-03 §2); descriptions and service/app npubs are never sent.
const ENCRYPTED_GENESIS_PATH = '/api/v4/flightdeck-pg/workspaces/encrypted';
const NEUTRAL_WORKSPACE_NAME = /^(Workspace|Encrypted Workspace)( ([1-9][0-9]{0,3}))?$|^ws-[a-z0-9]{4,36}$/;
const NEUTRAL_SCOPE_NAME = /^Scope [1-9][0-9]{0,3}$|^(Workspace|General)$|^scope-[a-z0-9]{4,36}$/;
const NEUTRAL_CHANNEL_NAME = /^general$|^Channel [1-9][0-9]{0,3}$|^(channel|dm)-[a-z0-9]{4,36}$/;

function checkEncryptedGenesis(body, identityHex) {
  governanceBody(body, ['workspace_id', 'name', 'description', 'initial_scope_name', 'initial_channel_name', 'epoch_event', 'policy_event'],
    ['workspace_id', 'name', 'epoch_event', 'policy_event']);
  if (!FIELD.uuid(body.workspace_id)) throw refusal('Encrypted workspace id must be a UUID');
  if (typeof body.name !== 'string' || !NEUTRAL_WORKSPACE_NAME.test(body.name)) throw refusal('Encrypted workspace names must be neutral labels');
  if (body.description !== undefined && body.description !== null) throw refusal('Encrypted workspaces have no description');
  if (body.initial_scope_name !== undefined && (typeof body.initial_scope_name !== 'string' || !NEUTRAL_SCOPE_NAME.test(body.initial_scope_name))) {
    throw refusal('Encrypted scope names must be neutral labels');
  }
  if (body.initial_channel_name !== undefined && (typeof body.initial_channel_name !== 'string' || !NEUTRAL_CHANNEL_NAME.test(body.initial_channel_name))) {
    throw refusal('Encrypted channel names must be neutral labels');
  }
  const policy = checkPolicyAndEpoch(body, { workspaceId: body.workspace_id, identityHex });
  if (policy.generation !== '1' || !String(policy.mode).startsWith('encrypted')) throw refusal('Genesis must be an encrypted generation-1 policy');
}

// --- Typed reads ---------------------------------------------------------------
// Reads that could carry caller text in a path segment or query value are only
// sent to an explicitly standard workspace. A typed read has path segments that
// are route words used by the app's Tower routes, typed ids, or short slugs under
// known parents, and query values typed per key (server-issued opaque cursors are
// echoes, never user text). Typed reads skip state resolution entirely.

const ROUTE_WORDS = new Set(`api v4 v5 flightdeck-pg workspaces workspace encrypted encryption state policy grants invite-anchors
recipient-proofs revisions receipts instructions service descriptor me members access removal-preview remove agent-manager
profile scopes channels messages threads branches tasks docs body versions recoveries comments files file-folders
audio-notes attachments blossom object groups child-groups record-sync clients pages large-records chunks adoption context
repair events stream resource-view-states edit-leases mark-viewed reactions notifications preferences settings
subscriptions pins pin-order thread-pins scope-order autopilot-agents autopilot-connections agent-activities
agent-session-health response-activities message-activity invocations approvals personal-wapps apps napplets bundle
canvases org-data daily-notes daily-scope agent-access drive shares storage download-url content user workspace-keys
workspace-key-mappings keys records summary history schemas wapps workrooms workspace-agents workspace-report
participants relationships links components general priority repair-manifest`.split(/\s+/).filter(Boolean));
const SLUG_PARENTS = new Set(['preferences', 'pins', 'org-data', 'notifications', 'resource-view-states', 'record-sync', 'napplets', 'state', 'schemas']);
const SLUG = /^[a-z][a-z0-9_.-]{0,63}$/;
const DIGITS = (value) => /^\d{1,19}$/.test(value);
const OPAQUE = (value) => /^[A-Za-z0-9._~:+/=-]{1,4096}$/.test(value);
const WORD = (value) => /^[a-z][a-z0-9_.:-]{0,63}$/.test(value);
const BOOLISH = (value) => ['true', 'false', '1', '0'].includes(value);
const TIMESTAMP = (value) => /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})?)?$/.test(value);
const ID = (value) => FIELD.uuid(value) || FIELD.hex64(value);
const QUERY_VALUE = Object.freeze({
  limit: DIGITS, offset: DIGITS, history_limit: DIGITS, top_n: DIGITS, protocol_version: DIGITS, before_sequence: DIGITS,
  after_sequence: DIGITS, row_version: DIGITS, from_generation: DIGITS,
  cursor: OPAQUE, after_commentary_cursor: OPAQUE, last_event_id: OPAQUE, token: OPAQUE,
  channel_id: ID, scope_id: ID, thread_id: ID, target_id: ID, entity_id: ID, invocation_id: ID, activity_id: ID, session_id: ID,
  client_id: ID, origin_storage_object_id: ID, origin_message_id: ID, owner_actor_id: ID, invitation_uuid: ID,
  task_id: ID, document_id: ID, resource_id: ID,
  revision_write_uuid: ID, version_id: ID, record_family_hash: FIELD.hex64,
  app_npub: FIELD.npub, viewer_npub: FIELD.npub, owner_npub: FIELD.npub, ws_key_npub: FIELD.npub, workspace_user_key_npub: FIELD.npub,
  recipient_npub: FIELD.npub, created_by_npub: FIELD.npub, member_npub: FIELD.npub, npub: FIELD.npub, workspace_owner_npub: FIELD.npub,
  include_archived: BOOLISH, archived: BOOLISH, include_cleared: BOOLISH, latest: BOOLISH,
  // Record-sync page extensions (Tower accepts exactly these values).
  large_records: FIELD.constant('chunked_v1'), extension: FIELD.constant('bounded_snapshot_v1'),
  effective_transcript: BOOLISH, storage: BOOLISH,
  updated_since: TIMESTAMP, since: TIMESTAMP, note_date: TIMESTAMP,
  target_type: WORD, resource_type: WORD, entity_type: WORD, family: WORD, status: WORD, state: WORD, role: WORD, range: WORD,
  action: WORD,
});

function typedSegment(segment, previous) {
  return ROUTE_WORDS.has(segment) || ID(segment) || FIELD.npub(segment) || DIGITS(segment) || (SLUG_PARENTS.has(previous) && SLUG.test(segment));
}

/** True when a read carries only route words, typed ids and typed query values. */
export function isTypedE1Read(url) {
  let segments;
  try {
    segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    return false;
  }
  for (let index = 0; index < segments.length; index += 1) {
    if (!typedSegment(segments[index], segments[index - 1])) return false;
  }
  for (const [key, value] of url.searchParams) {
    if (!QUERY_VALUE[key]?.(value)) return false;
  }
  return true;
}

// Legacy storage routes (no workspace in the path) used for upload fallback and completion.
const LEGACY_STORAGE_OBJECT = /^\/api\/v4\/storage\/([^/]+)(\/complete)?$/;

// --- Configuration -----------------------------------------------------------

let config = null;

/**
 * Wires the gate to app state. `activeContext()` returns the selected Tower
 * workspace context; `contextFor(workspaceId)` returns a known workspace entry
 * context. Without configuration (workers, pre-selection) only requests whose
 * path names a workspace are gated.
 */
export function configureE1RequestGate(next) {
  config = next || null;
}

/** Standard wiring for an app store holding `currentWorkspace`, `knownWorkspaces` and `session`. */
export function wireE1RequestGateToStore(store) {
  configureE1RequestGate({
    activeContext: () => resolveTowerPgWorkspaceContext(store),
    contextFor: (workspaceId) => {
      const workspace = [store?.currentWorkspace, ...(store?.knownWorkspaces || [])]
        .find((entry) => entry?.workspaceId === workspaceId) || null;
      return workspace ? { workspaceId, sessionNpub: store?.session?.npub || '', workspace } : null;
    },
  });
}

function parseUrl(input) {
  try {
    return new URL(String(input?.url || input), 'http://flightdeck.invalid');
  } catch {
    return null;
  }
}

async function normalizedBody(body) {
  if (typeof body === 'string') {
    try {
      return { json: JSON.parse(body), bytes: null };
    } catch {
      return { json: undefined, bytes: new TextEncoder().encode(body) };
    }
  }
  const bytes = await bytesOf(body);
  if (bytes) return { json: undefined, bytes };
  return { json: body, bytes: null };
}

// A raw JSON string must be exactly the canonical serialization of what was
// validated, so duplicate keys or other parser-divergent text cannot ride along.
function assertCanonicalJsonText(body, json) {
  if (typeof body === 'string' && json !== undefined && JSON.stringify(json) !== body) {
    throw refusal('Request text is not the canonical form of the validated body');
  }
}

function matchRoute(routes, method, path) {
  for (const entry of routes) {
    if (entry.method !== method) continue;
    const match = entry.pattern.exec(path);
    if (!match) continue;
    const params = match.slice(1).map(decodeURIComponent);
    // Path segments are typed too, so ids cannot carry text.
    if (entry.params.some((check, index) => !check(params[index]))) throw refusal('Structural path segment is not a typed id');
    return { entry, params };
  }
  return null;
}

function contextForWorkspace(workspaceId, sessionNpub) {
  const known = config?.contextFor?.(workspaceId) || null;
  const active = config?.activeContext?.() || null;
  const base = known || (active?.workspaceId === workspaceId ? active : null) || {};
  return { workspaceId, sessionNpub: base.sessionNpub || sessionNpub, workspace: base.workspace || null };
}

function storageEntryForUpload(url, path) {
  const legacy = LEGACY_STORAGE_OBJECT.exec(path);
  if (legacy) return { entry: e1StorageObjects.get(decodeURIComponent(legacy[1])) || null, complete: Boolean(legacy[2]), legacy: true };
  for (const entry of e1StorageObjects.values()) {
    if (entry.uploadUrl && entry.uploadUrl === url.href) return { entry, complete: false, legacy: false };
  }
  return null;
}

/**
 * Throws an E1Refusal when the request must not leave the browser. Resolves
 * when the request is allowed. `phase` is 'sign' or 'send' for diagnostics.
 */
export async function assertE1RequestAllowed({ url: input, method = 'GET', body, sessionNpub = '' } = {}) {
  const url = parseUrl(input);
  if (!url) throw refusal('Unparseable request URL');
  const verb = String(method || 'GET').toUpperCase();
  const path = url.pathname;
  if (path === ENCRYPTED_GENESIS_PATH) {
    if (verb !== 'POST') throw unsupportedCapability('This action');
    const { json, bytes } = await normalizedBody(body);
    if (bytes) throw refusal('Genesis request body must be a JSON object');
    assertCanonicalJsonText(body, json);
    const identityHex = sessionIdentityHex(sessionNpub || config?.activeContext?.()?.sessionNpub || '');
    if (!identityHex) throw refusal('Sign in to create an encrypted workspace');
    checkEncryptedGenesis(json, identityHex);
    return;
  }
  const pg = PG_WORKSPACE_PATH.exec(path);
  let context;
  if (pg) {
    context = contextForWorkspace(decodeURIComponent(pg[1]), sessionNpub);
  } else {
    const active = config?.activeContext?.() || null;
    // Nothing workspace-bound can be targeted before a workspace is selected.
    if (!active?.workspaceId) return;
    context = { workspaceId: active.workspaceId, sessionNpub: active.sessionNpub || sessionNpub, workspace: active.workspace || null };
  }
  const isRead = READ_METHODS.has(verb);
  const isSearch = /(^|\/)search(\/|$)/.test(path);
  // Typed reads are safe in every state and never resolve workspace state (hot sync path).
  if (isRead && !isSearch && isTypedE1Read(url)) return;
  const resolved = await resolveWorkspaceE1State(context);
  if (resolved.state === E1_WORKSPACE_STATES.STANDARD) return;
  if (isRead && isSearch) throw unsupportedCapability('Server search');
  if (isRead) throw refusal('Read requests to encrypted workspaces may only carry typed ids and route words');

  const { json, bytes } = await normalizedBody(body);
  assertCanonicalJsonText(body, json);
  const rest = pg ? (pg[2] || '/') : path;
  const structural = matchRoute(pg ? STRUCTURAL_WORKSPACE_ROUTES : STRUCTURAL_GLOBAL_ROUTES, verb, rest);
  if (structural) {
    // Structural bodies are absent or a plain JSON object; text, bytes, FormData and the like never pass.
    // Exception, for inspection only: an empty raw body (record-sync register) counts as absent on the
    // body-less routes. The request bytes are not rewritten.
    const emptyRaw = bytes?.byteLength === 0 && structural.entry.check.bodyless === true;
    if ((bytes && !emptyRaw) || (json !== undefined && json !== null && !plainObject(json))) throw refusal('Structural request body must be a JSON object');
    structural.entry.check(emptyRaw ? undefined : json, {});
    return;
  }
  if (resolved.state !== E1_WORKSPACE_STATES.ENCRYPTED) throw unknownWorkspaceStateRefusal(resolved.source);

  const identityHex = sessionIdentityHex(context.sessionNpub);
  if (pg) {
    const qualified = matchRoute(QUALIFIED_WORKSPACE_ROUTES, verb, rest) || matchRoute(GOVERNANCE_WORKSPACE_ROUTES, verb, rest);
    if (!qualified) throw unsupportedCapability('This action');
    await qualified.entry.check(json, { workspaceId: context.workspaceId, params: qualified.params, identityHex });
    return;
  }
  // Non-workspace paths in an encrypted workspace: only registered E1 container uploads.
  const storage = storageEntryForUpload(url, path);
  if (!storage?.entry || storage.entry.workspaceId !== context.workspaceId) throw unsupportedCapability('This upload');
  if (storage.complete) {
    if (verb !== 'POST') throw unsupportedCapability('This upload');
    schemaBody({ size_bytes: FIELD.count, sha256_hex: FIELD.hex64 })(json);
    if (!storage.entry.digest || json?.sha256_hex !== storage.entry.digest) throw refusal('Completion does not match the uploaded container');
    return;
  }
  if (verb !== 'PUT') throw unsupportedCapability('This upload');
  if (storage.legacy) {
    if (!plainObject(json) || Object.keys(json).join() !== 'base64_data' || typeof json.base64_data !== 'string') throw refusal('Upload fallback must carry only the container');
    let decoded;
    try {
      decoded = Uint8Array.from(atob(json.base64_data), (char) => char.charCodeAt(0));
    } catch {
      throw refusal('Upload fallback is not base64');
    }
    await validateE1Upload(storage.entry, decoded);
    return;
  }
  await validateE1Upload(storage.entry, bytes);
}

export function resetE1RequestGateForTests() {
  config = null;
  e1StorageObjects.clear();
}
