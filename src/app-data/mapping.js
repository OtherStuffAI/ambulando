import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { canonicalJson, validateValue } from './grammar.js';
import { declarationForFamily } from './compile.js';

// Typed Flight Deck PG record <-> generic App Data row, per Ambulando family.
// "Typed" is the shape Tower record-delta/sync delivers today (and the existing
// pg-record-delta mappers already consume). "Generic" is a v5 row: system fields
// are server-derived, bigints and row_version are decimal strings.

export class MappingError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}
const fail = (code, detail) => { throw new MappingError(code, detail); };

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const utf8Length = value => utf8ToBytes(value).length;

// row_version is bigint on the wire; typed rows (and Dexie) hold a safe integer.
export function versionToNumber(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1) return value;
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) fail('bad_row_version', String(value));
  return Number(value);
}
export const versionToWire = value => {
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) return value;
  return fail('bad_row_version', String(value));
};
// Typed activity counters were JSON numbers; keep exact decimal text if unsafe.
const counterToTyped = value => {
  const big = BigInt(value);
  return big <= BigInt(Number.MAX_SAFE_INTEGER) && big >= -BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : String(value);
};
const counterToWire = value => {
  if (typeof value === 'number') { if (!Number.isSafeInteger(value) || value < 0) fail('bad_counter', String(value)); return String(value); }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value)) return value;
  return fail('bad_counter', String(value));
};

const requireUuid = (value, label) => { if (typeof value !== 'string' || !UUID.test(value)) fail('bad_uuid', label); return value.toLowerCase(); };
const orNull = value => (value === undefined ? null : value);
const uuidOrNull = (value, label) => (value === undefined || value === null ? null : requireUuid(value, label));

// Deterministic uuid-shaped key from a family's natural key. Tables are actor-keyed
// (PK created_by_actor_id,id), so the same natural key from two actors never
// collides, and two devices of one actor racing to create the same row hit a
// clean CAS conflict instead of a unique violation. Rows copied from typed data
// that already own an id (pins, feed rows) keep that id.
export function derivedRowId(family, ...parts) {
  const bytes = sha256(utf8ToBytes(canonicalJson([family, ...parts])));
  const hex = bytesToHex(bytes.slice(0, 16)).split('');
  hex[12] = '5';
  hex[16] = '89ab'[bytes[8] & 3];
  const h = hex.join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function validateRowData(family, data) {
  const { columns } = declarationForFamily(family);
  for (const key of Object.keys(data)) if (!columns[key]) fail('unknown_column', `${family}.${key}`);
  for (const [name, def] of Object.entries(columns)) {
    if (name === 'id') continue;
    if (!(name in data)) { if (!def.nullable && !('default' in def)) fail('required_column', `${family}.${name}`); continue; }
    validateValue(def, data[name]);
  }
  return data;
}

const systemFields = row => ({
  workspace_id: row.workspace_id,
  actor_id: row.created_by_actor_id,
  row_version: versionToNumber(row.row_version),
});

// ---------------------------------------------------------------- personal_pin
const PIN_TYPES = ['thread', 'task', 'document', 'channel'];
function pinInvariant(type, resourceId, threadId) {
  if (!PIN_TYPES.includes(type)) fail('bad_pin_type', type);
  if (type === 'thread' ? threadId !== resourceId : threadId !== null) fail('pin_thread_invariant', `${type}:${resourceId}`);
}
const personalPin = {
  naturalKey: typed => `${typed.resource_type}:${typed.resource_id}`,
  fromGeneric(row) {
    const type = row.resource_type, resourceId = row.resource_id;
    pinInvariant(type, resourceId, row.thread_id ?? null);
    return {
      id: row.id, ...systemFields(row), thread_id: row.thread_id ?? null, resource_type: type, resource_id: resourceId,
      channel_id: row.channel_id ?? null, scope_id: row.scope_id ?? null, root_record_id: row.root_record_id ?? null,
      pinned: row.pinned, pinned_at: row.pinned_at ?? null, order_position: row.order_position ?? null, updated_at: row.updated_at,
    };
  },
  toGeneric(typed) {
    // Legacy rows predate resource_type/resource_id; thread_id is the identity.
    const type = typed.resource_type || 'thread', resourceId = requireUuid(typed.resource_id || typed.thread_id, 'resource_id');
    const threadId = type === 'thread' ? resourceId : null;
    if (typed.thread_id && type === 'thread' && typed.thread_id !== resourceId) fail('pin_thread_invariant', resourceId);
    pinInvariant(type, resourceId, threadId);
    return { key: requireUuid(typed.id, 'id'), data: validateRowData('personal_pin', {
      resource_type: type, resource_id: resourceId, thread_id: threadId, channel_id: uuidOrNull(typed.channel_id, 'channel_id'),
      scope_id: uuidOrNull(typed.scope_id, 'scope_id'), root_record_id: uuidOrNull(typed.root_record_id, 'root_record_id'),
      pinned: typed.pinned, pinned_at: orNull(typed.pinned_at), order_position: orNull(typed.order_position),
    }) };
  },
};

// -------------------------------------------------------- resource_view_state
const resourceViewState = {
  naturalKey: typed => `${typed.resource_type}:${typed.resource_id}`,
  fromGeneric(row) {
    return {
      workspace_id: row.workspace_id, viewer_actor_id: row.created_by_actor_id, resource_type: row.resource_type, resource_id: row.resource_id,
      scope_id: row.scope_id, channel_id: row.channel_id, viewed_activity_version: counterToTyped(row.viewed_activity_version),
      row_version: versionToNumber(row.row_version), created_at: row.created_at, updated_at: row.updated_at,
    };
  },
  toGeneric(typed) {
    const type = typed.resource_type, resourceId = requireUuid(typed.resource_id, 'resource_id');
    return { key: derivedRowId('resource_view_state', type, resourceId), data: validateRowData('resource_view_state', {
      resource_type: type, resource_id: resourceId, scope_id: requireUuid(typed.scope_id, 'scope_id'), channel_id: requireUuid(typed.channel_id, 'channel_id'),
      viewed_activity_version: counterToWire(typed.viewed_activity_version ?? 0),
    }) };
  },
};

// ---------------------------------------------------------------- scope_order
const scopeOrder = {
  naturalKey: typed => typed.actor_id,
  fromGeneric(row) {
    return { id: row.created_by_actor_id, ...systemFields(row), scope_ids: [...row.scope_ids], updated_at: row.updated_at };
  },
  toGeneric(typed) {
    const ids = (typed.scope_ids || []).map((id, i) => requireUuid(id, `scope_ids[${i}]`));
    return { key: derivedRowId('scope_order'), data: validateRowData('scope_order', { scope_ids: ids }) };
  },
};

// ----------------------------------------------------------- feed_subscription
const FEED_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Same normalisation Tower applies on subscribe (feed-reader.ts normalizeFeedSource).
export function normalizeFeedSource(source) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) fail('bad_feed_source');
  const keys = Object.keys(source);
  if (source.kind === 'wapp') {
    if (keys.some(k => !['kind', 'autopilot_connection_id', 'installation_id', 'feed_id', 'endpoint', 'format'].includes(k))) fail('bad_feed_source');
    if (!FEED_UUID.test(source.autopilot_connection_id) || !FEED_UUID.test(source.installation_id) || typeof source.feed_id !== 'string'
      || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(source.feed_id) || source.feed_id === 'list' || source.endpoint !== `/feed/${source.feed_id}` || source.format !== 'jsonfeed-1.1') fail('bad_feed_source');
    return { kind: 'wapp', autopilot_connection_id: source.autopilot_connection_id.toLowerCase(), installation_id: source.installation_id.toLowerCase(),
      feed_id: source.feed_id, endpoint: source.endpoint, format: source.format };
  }
  if (source.kind === 'public') {
    if (keys.some(k => !['kind', 'url', 'format'].includes(k)) || typeof source.url !== 'string' || source.url.length > 4096 || !['jsonfeed-1.1', 'rss'].includes(source.format)) fail('bad_feed_source');
    let url;
    try { url = new URL(source.url); } catch { return fail('bad_feed_source'); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) fail('bad_feed_source');
    url.hash = '';
    return { kind: 'public', url: url.href, format: source.format };
  }
  return fail('bad_feed_source');
}
export const typedSourceKey = source => (source.kind === 'wapp' ? ['wapp', source.autopilot_connection_id, source.installation_id, source.feed_id] : ['public', source.url]);
export const sourceKeyDigest = source => bytesToHex(sha256(utf8ToBytes(canonicalJson(typedSourceKey(source)))));

const feedSubscription = {
  naturalKey: typed => bytesToHex(sha256(utf8ToBytes(canonicalJson(typed.source_key || typedSourceKey(typed.source))))),
  fromGeneric(row) {
    const source = normalizeFeedSource(row.source);
    if (sourceKeyDigest(source) !== row.source_key) fail('source_key_mismatch', row.id);
    return {
      id: row.id, schema_version: row.schema_version, workspace_id: row.workspace_id, reader_actor_id: row.created_by_actor_id,
      source, source_key: typedSourceKey(source), title: row.title ?? null, status: row.status,
      row_version: versionToNumber(row.row_version), created_at: row.created_at, updated_at: row.updated_at,
    };
  },
  toGeneric(typed) {
    const source = normalizeFeedSource(typed.source);
    return { key: requireUuid(typed.id, 'id'), data: validateRowData('feed_subscription', {
      schema_version: typed.schema_version ?? 1, source, source_key: sourceKeyDigest(source), title: orNull(typed.title), status: typed.status,
    }) };
  },
};

// ------------------------------------------------------------- feed_item_state
function itemId(value) {
  if (typeof value !== 'string' || !value || utf8Length(value) > 2048) fail('bad_item_id');
  return value;
}
const feedItemState = {
  naturalKey: typed => `${typed.subscription_id}:${typed.item_id}`,
  fromGeneric(row) {
    return {
      id: row.id, schema_version: row.schema_version, workspace_id: row.workspace_id, reader_actor_id: row.created_by_actor_id,
      subscription_id: row.subscription_id, item_id: row.item_id, read: row.read, dismissed: row.dismissed, saved: row.saved,
      row_version: versionToNumber(row.row_version), updated_at: row.updated_at,
    };
  },
  toGeneric(typed) {
    return { key: requireUuid(typed.id, 'id'), data: validateRowData('feed_item_state', {
      schema_version: typed.schema_version ?? 1, subscription_id: requireUuid(typed.subscription_id, 'subscription_id'), item_id: itemId(typed.item_id),
      read: typed.read, dismissed: typed.dismissed, saved: typed.saved,
    }) };
  },
};

// Key a client uses when it first creates the row for a natural key.
export const NEW_ROW_KEYS = Object.freeze({
  personal_pin: ({ resourceType, resourceId }) => derivedRowId('personal_pin', resourceType, resourceId),
  resource_view_state: ({ resourceType, resourceId }) => derivedRowId('resource_view_state', resourceType, resourceId),
  scope_order: () => derivedRowId('scope_order'),
  feed_subscription: ({ source }) => derivedRowId('feed_subscription', sourceKeyDigest(normalizeFeedSource(source))),
  feed_item_state: ({ subscriptionId, itemId: item }) => derivedRowId('feed_item_state', subscriptionId, itemId(item)),
});

export const CODECS = Object.freeze({
  personal_pin: personalPin,
  resource_view_state: resourceViewState,
  scope_order: scopeOrder,
  feed_subscription: feedSubscription,
  feed_item_state: feedItemState,
});

export function codecFor(family) {
  const codec = CODECS[family];
  if (!codec) fail('family_not_generic', family);
  return codec;
}
export const toTyped = (family, row) => {
  if (row?.deleted_at) fail('tombstone_has_no_typed_row', family);
  return codecFor(family).fromGeneric(row);
};
export const toGeneric = (family, typed) => codecFor(family).toGeneric(typed);
