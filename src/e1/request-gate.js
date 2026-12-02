import { E1Refusal, unknownWorkspaceStateRefusal, unsupportedCapability } from './errors.js';
import { assertClearFieldsOnly } from './payloads.js';
import {
  decodeBase64Url,
  headerToJ,
  parseE1Container,
  parseInstructionEvent,
  sha256Hex,
  verifyInstructionEvent,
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
  // Explicit same-author resend after a terminal instruction_stale (the only standalone I this client sends).
  route('POST', '/encryption/instructions', (body, { workspaceId, identityHex }) => {
    if (!plainObject(body) || Object.keys(body).some((key) => key !== 'i_event')) throw refusal('Instruction resend carries non-allowlisted fields');
    let instruction;
    try {
      instruction = parseInstructionEvent(body.i_event);
    } catch {
      throw refusal('Instruction does not verify');
    }
    if (instruction.author_pubkey !== identityHex || instruction.workspace_uuid !== workspaceId
      || !instruction.parent_instruction_uuid || instruction.trigger_revision !== '') {
      throw refusal('Only a same-author resend bound to this workspace is allowed');
    }
  }),
  route('POST', '/storage/prepare', (body) => {
    if (!neutralStoragePrepare(body)) throw refusal('Storage prepare must use the neutral encrypted container shape');
  }),
]);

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
  if (isRead && !isSearch) return;
  const resolved = await resolveWorkspaceE1State(context);
  if (resolved.state === E1_WORKSPACE_STATES.STANDARD) return;
  if (isRead) throw unsupportedCapability('Server search');

  const { json, bytes } = await normalizedBody(body);
  const rest = pg ? (pg[2] || '/') : path;
  const structural = matchRoute(pg ? STRUCTURAL_WORKSPACE_ROUTES : STRUCTURAL_GLOBAL_ROUTES, verb, rest);
  if (structural) {
    // Structural bodies are absent or a plain JSON object; text, bytes, FormData and the like never pass.
    if (bytes || (json !== undefined && json !== null && !plainObject(json))) throw refusal('Structural request body must be a JSON object');
    structural.entry.check(json, {});
    return;
  }
  if (resolved.state !== E1_WORKSPACE_STATES.ENCRYPTED) throw unknownWorkspaceStateRefusal(resolved.source);

  const identityHex = sessionIdentityHex(context.sessionNpub);
  if (pg) {
    const qualified = matchRoute(QUALIFIED_WORKSPACE_ROUTES, verb, rest);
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
