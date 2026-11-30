import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';

// Ambulando-side acceptance check for the NStack App Data manifest grammar.
// It mirrors the contract (tower docs/contract/app-data-v5.md) so a manifest is
// rejected before it is staged, and so grammar drift shows up as a failing test
// instead of a runtime 400. NStack remains the authority: it re-validates
// everything on PUT manifest.
//
// Profiles:
//   v5    first committed contract, tower 3b4ca5d (file.read/file.write verbs only)
//   v5.2  current backend, tower 76e9762 (committed, pushed): channel permission aliases,
//         actor key_scope, actor->actor foreign keys, atomic batch, declarative column
//         rules, owner_or_grant (named delegation or app-owned grants table),
//         provenance-preserving release import and read-only /capabilities.
// There is deliberately no open-JSON profile: free-form metadata travels as
// lossless bounded opaque text (see declarations.js), never as weakened JSON.
export const APP_DATA_CONTRACT = Object.freeze({ id: 'app-data-v5', source: '76e9762', profile: 'v5.2' });

export const SYSTEM_COLUMNS = Object.freeze(['workspace_id', 'row_version', 'created_at', 'updated_at',
  'created_by_actor_id', 'updated_by_actor_id', 'deleted_at', 'container_id']);
const COLUMN_TYPES = ['uuid', 'text', 'int', 'bigint', 'bool', 'timestamptz', 'json'];
const COLUMN_KEYS = ['type', 'nullable', 'default', 'max_len', 'enum', 'max_bytes', 'schema', 'immutable', 'monotonic', 'transitions', 'initial', 'server'];
const TABLE_KEYS = ['profile', 'key_scope', 'columns', 'indexes', 'unique', 'foreign_keys', 'policy'];
const POLICY_KEYS = ['mode', 'owner_column', 'delegation', 'grants', 'read', 'insert', 'update_own', 'update_any', 'delete_own', 'delete_any'];
const SCHEMA_KEYS = ['type', 'properties', 'required', 'enum', 'minLength', 'maxLength', 'minimum', 'maximum', 'items', 'maxItems', 'additionalProperties'];
const SCHEMA_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'];
const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const IDENT = /^[a-z][a-z0-9_]{0,62}$/;

// Verb aliases per profile. v5.1 accepts only existing channel-anchored permission
// definitions, split by class; grant management and workspace/scope permissions
// are deliberately excluded by NStack.
const READ_ALIASES = ['channel.read', 'task.read', 'doc.read', 'file.read', 'audio_note.read'];
const WRITE_ALIASES = ['channel.write', 'task.create', 'task.update', 'task.comment', 'comment.create', 'doc.write', 'file.write', 'audio_note.write'];
export const VERB_ALIASES = Object.freeze({
  v5: Object.freeze({ read: ['file.read'], write: ['file.write'] }),
  'v5.2': Object.freeze({ read: READ_ALIASES, write: WRITE_ALIASES }),
});
// Closed registry of existing owner-to-actor delegation sources (engine-side, read only).
export const DELEGATIONS = Object.freeze({ daily_scope: 'flightdeck_pg_daily_scope_agent_access' });
const supportsKeyScope = profile => profile !== 'v5';
const supportsRules = profile => profile !== 'v5';

export class ManifestError extends Error {
  constructor(code, detail = '') {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
  }
}
const fail = (code, detail) => { throw new ManifestError(code, detail); };

function exactKeys(value, allowed, code) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) fail(code);
}

export function canonicalJson(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical)
    : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  return JSON.stringify(canonical(value));
}
// Same canonical form NStack uses for manifest checksums (sorted keys, sha-256).
export const checksum = value => bytesToHex(sha256(utf8ToBytes(canonicalJson(value))));

// Every object schema is closed and every array bounded; open JSON is not part of the contract.
function closedSchema(schema, profile, depth = 0) {
  exactKeys(schema, SCHEMA_KEYS, 'bad_json_schema');
  if (depth > 4 || !SCHEMA_TYPES.includes(schema.type)) fail('bad_json_schema');
  if (schema.type === 'object') {
    if (schema.additionalProperties !== false) fail('json_schema_must_be_closed');
    for (const child of Object.values(schema.properties || {})) closedSchema(child, profile, depth + 1);
  }
  if (schema.type === 'array') {
    if (!Number.isSafeInteger(schema.maxItems) || schema.maxItems < 0 || schema.maxItems > 1000 || !schema.items) fail('unbounded_json_array');
    closedSchema(schema.items, profile, depth + 1);
  }
}

// Minimal evaluator for the closed schema subset above (no external validator).
export function matchesSchema(schema, value) {
  switch (schema.type) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'integer': return Number.isInteger(value) && inRange(schema, value);
    case 'number': return typeof value === 'number' && Number.isFinite(value) && inRange(schema, value);
    case 'string': return typeof value === 'string' && (schema.minLength === undefined || value.length >= schema.minLength)
      && (schema.maxLength === undefined || value.length <= schema.maxLength) && (!schema.enum || schema.enum.includes(value));
    case 'array': return Array.isArray(value) && value.length <= schema.maxItems && value.every(item => matchesSchema(schema.items, item));
    case 'object': {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const props = schema.properties || {};
      return Object.keys(value).every(key => (props[key] ? matchesSchema(props[key], value[key]) : schema.additionalProperties === true))
        && (schema.required || []).every(key => key in value);
    }
    default: return false;
  }
}
const inRange = (schema, v) => (schema.minimum === undefined || v >= schema.minimum) && (schema.maximum === undefined || v <= schema.maximum);

const BIGINT = /^-?(0|[1-9][0-9]{0,18})$/;
const utf8Bytes = value => utf8ToBytes(JSON.stringify(value)).length;

// Validate one stored column value exactly as the engine will (null handling,
// bounded text/enums, int range, bigint as decimal string, closed JSON).
export function validateValue(def, value) {
  if (value === null) { if (!def.nullable) fail('null_forbidden'); return value; }
  switch (def.type) {
    case 'text': if (typeof value !== 'string' || value.length > def.max_len || value.includes('\0') || (def.enum && !def.enum.includes(value))) fail('bad_text'); break;
    case 'uuid': if (typeof value !== 'string' || !UUID.test(value)) fail('bad_uuid'); break;
    case 'int': if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) fail('bad_int'); break;
    case 'bigint': if (typeof value !== 'string' || !BIGINT.test(value) || BigInt(value) < -(2n ** 63n) || BigInt(value) > 2n ** 63n - 1n) fail('bad_bigint'); break;
    case 'bool': if (typeof value !== 'boolean') fail('bad_bool'); break;
    case 'timestamptz': if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) fail('bad_timestamp'); break;
    case 'json': if (utf8Bytes(value) > def.max_bytes || !matchesSchema(def.schema, value)) fail('bad_json'); break;
    default: fail('unsupported_type');
  }
  return value;
}

// Declarative, server-enforced column rules (tower 688532b/9f9cd5b). New columns only.
function validateRules(table, column, def, profile) {
  const at = `${table}.${column}`;
  const present = ['monotonic', 'transitions', 'initial', 'server'].filter(k => def[k] !== undefined);
  if (!present.length) return;
  if (!supportsRules(profile)) fail('bad_column', at);
  if (def.monotonic !== undefined && (!['increase', 'decrease'].includes(def.monotonic) || !['int', 'bigint', 'timestamptz'].includes(def.type))) fail('bad_monotonic', at);
  if (def.server !== undefined) {
    const typeOk = def.server === 'now' ? def.type === 'timestamptz' : def.server === 'counter' ? ['int', 'bigint'].includes(def.type) : false;
    if (!typeOk || def.nullable || 'default' in def || def.immutable || def.monotonic || def.transitions || def.initial) fail('bad_server_column', at);
  }
  if (def.transitions !== undefined) {
    const states = def.enum;
    if (!states || !def.transitions || typeof def.transitions !== 'object' || Array.isArray(def.transitions)) fail('bad_transitions', at);
    for (const [from, to] of Object.entries(def.transitions)) {
      if (!states.includes(from) || !Array.isArray(to) || to.length > states.length || to.some(x => !states.includes(x))) fail('bad_transitions', at);
    }
  }
  if (def.initial !== undefined && (!def.enum || !Array.isArray(def.initial) || !def.initial.length || def.initial.some(x => !def.enum.includes(x)))) fail('bad_initial', at);
  if (def.initial && 'default' in def && !def.initial.includes(def.default)) fail('bad_initial', at);
}

export function validateManifest(manifest, { profile = 'v5' } = {}) {
  const aliases = VERB_ALIASES[profile];
  if (!aliases) fail('unknown_profile', profile);
  const allAliases = [...aliases.read, ...aliases.write];
  exactKeys(manifest, ['version', 'app_slug', 'verbs', 'tables'], 'bad_manifest');
  if (!Number.isSafeInteger(manifest.version) || manifest.version < 1 || !/^[a-z][a-z0-9_]{0,31}$/.test(manifest.app_slug)) fail('bad_manifest');
  exactKeys(manifest.verbs, Object.keys(manifest.verbs || {}), 'bad_manifest');
  if (Object.keys(manifest.verbs).length > 64) fail('too_many_verbs');
  for (const [verb, alias] of Object.entries(manifest.verbs)) {
    if (!verb.startsWith(`${manifest.app_slug}.`) || !/^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/.test(verb) || !allAliases.includes(alias)) fail('bad_verb', `${verb}->${alias}`);
  }
  exactKeys(manifest.tables, Object.keys(manifest.tables || {}), 'bad_manifest');
  const names = Object.keys(manifest.tables);
  if (names.length < 1 || names.length > 100) fail('table_limit');
  for (const name of names) validateTable(manifest, name, manifest.tables[name], profile);
  return manifest;
}

function validateTable(manifest, name, table, profile) {
  if (!IDENT.test(name)) fail('bad_identifier', name);
  exactKeys(table, supportsKeyScope(profile) ? TABLE_KEYS : TABLE_KEYS.filter(k => k !== 'key_scope'), 'bad_table');
  if (!['MR', 'IH'].includes(table.profile)) fail('unsupported_profile', name);
  if (table.key_scope !== undefined && !['global', 'actor'].includes(table.key_scope)) fail('bad_key_scope', name);
  // Actor-keyed ids are unique per owner (PK created_by_actor_id,id): no update_any/delete_any,
  // and foreign keys only between two actor-keyed tables (scoped to the same actor).
  if (table.key_scope === 'actor' && (table.policy?.update_any || table.policy?.delete_any)) fail('actor_key_scope_unsupported', name);
  for (const fk of Array.isArray(table.foreign_keys) ? table.foreign_keys : []) {
    const target = manifest.tables[fk?.table];
    if (target && (target.key_scope === 'actor') !== (table.key_scope === 'actor')) fail('actor_key_scope_unsupported', name);
  }
  exactKeys(table.columns, Object.keys(table.columns || {}), 'bad_columns');
  const id = table.columns.id;
  if (Object.keys(table.columns).length > 64 - SYSTEM_COLUMNS.length || !id || !['uuid', 'text'].includes(id.type) || id.nullable || 'default' in id) fail('bad_columns', name);
  for (const [column, def] of Object.entries(table.columns)) {
    if (!IDENT.test(column)) fail('bad_identifier', `${name}.${column}`);
    if (SYSTEM_COLUMNS.includes(column)) fail('reserved_column', `${name}.${column}`);
    exactKeys(def, COLUMN_KEYS, 'bad_column');
    if (!COLUMN_TYPES.includes(def.type)) fail('unsupported_type', `${name}.${column}`);
    if ((def.nullable !== undefined && typeof def.nullable !== 'boolean') || (def.immutable !== undefined && typeof def.immutable !== 'boolean')) fail('bad_column');
    if (def.type === 'text' && (!Number.isSafeInteger(def.max_len) || def.max_len < 1 || def.max_len > 32768)) fail('bad_text_bound', `${name}.${column}`);
    if (def.enum && (def.type !== 'text' || !Array.isArray(def.enum) || def.enum.length < 1 || def.enum.length > 256
      || new Set(def.enum).size !== def.enum.length || def.enum.some(e => typeof e !== 'string' || e.length > def.max_len))) fail('bad_enum', `${name}.${column}`);
    if (def.type === 'json') {
      if (!Number.isSafeInteger(def.max_bytes) || def.max_bytes < 1 || def.max_bytes > 65536) fail('bad_json_bound', `${name}.${column}`);
      closedSchema(def.schema, profile);
    }
    if ('default' in def) validateValue(def, def.default);
    validateRules(name, column, def, profile);
  }
  const unique = table.unique || [];
  if (!Array.isArray(table.indexes) || table.indexes.length > 16 || unique.length > 16 || (table.foreign_keys || []).length > 16) fail('index_limit', name);
  for (const index of [...table.indexes, ...unique]) {
    if (!Array.isArray(index) || index.length < 1 || index.length > 8 || new Set(index).size !== index.length
      || index.some(c => !table.columns[c] && !['container_id', 'created_by_actor_id'].includes(c))) fail('bad_index', name);
  }
  exactKeys(table.policy, POLICY_KEYS, 'bad_policy');
  if (!['owner_only', 'container', 'owner_or_grant'].includes(table.policy.mode)) fail('unsupported_policy', name);
  if (table.policy.mode !== 'owner_or_grant' && (table.policy.owner_column !== undefined || table.policy.delegation !== undefined || table.policy.grants !== undefined)) fail('bad_policy', name);
  if (table.policy.mode === 'owner_or_grant') {
    const owner = table.columns[table.policy.owner_column], p = table.policy;
    // Exactly one authority: a named legacy adapter (closed registry) or an app-owned grants table. No verbs or actor keys.
    if (!owner || owner.type !== 'uuid' || owner.nullable || !owner.immutable || (p.delegation === undefined) === (p.grants === undefined) || table.key_scope === 'actor'
      || (table.foreign_keys || []).length || Object.keys(p).some(k => !['mode', 'owner_column', 'delegation', 'grants'].includes(k))
      || Object.values(manifest.tables).some(t => (t.foreign_keys || []).some(fk => fk.table === name))) fail('bad_owner_or_grant_policy', name);
    if (p.delegation !== undefined && !Object.hasOwn(DELEGATIONS, p.delegation)) fail('bad_owner_or_grant_policy', name);
    if (p.grants !== undefined) {
      exactKeys(p.grants, ['table', 'grantee_column', 'read_column', 'write_column'], 'bad_policy');
      const grants = manifest.tables[p.grants.table], col = c => (c === undefined ? undefined : grants?.columns?.[c]);
      if (!grants || p.grants.table === name || grants.profile !== 'MR' || grants.policy?.mode !== 'owner_only' || (grants.foreign_keys || []).length) fail('bad_grants_table', name);
      const who = col(p.grants.grantee_column);
      if (!who || who.type !== 'uuid' || who.nullable || !who.immutable || (p.grants.read_column === undefined && p.grants.write_column === undefined)) fail('bad_grants_table', name);
      for (const c of [p.grants.read_column, p.grants.write_column]) if (c !== undefined && (col(c)?.type !== 'bool' || col(c)?.nullable)) fail('bad_grants_table', name);
    }
  } else if (table.policy.mode === 'container') {
    if (!table.policy.read || !table.policy.insert) fail('policy_verbs_required', name);
    for (const [op, verb] of Object.entries(table.policy)) {
      if (op === 'mode') continue;
      const alias = manifest.verbs[verb];
      if (!alias || !(op === 'read' ? VERB_ALIASES[profile].read : VERB_ALIASES[profile].write).includes(alias)) fail('bad_policy_verb', `${name}.${op}`);
    }
  } else if (table.policy.mode === 'owner_only' && POLICY_KEYS.slice(3).some(op => table.policy[op])) fail('owner_only_takes_no_verbs', name);
  for (const fk of table.foreign_keys || []) {
    exactKeys(fk, ['columns', 'table', 'references', 'on_delete'], 'bad_foreign_key');
    const target = manifest.tables[fk.table];
    if (fk.on_delete !== 'restrict' || fk.columns?.length !== 1 || fk.references?.length !== 1 || fk.references[0] !== 'id' || !target
      || !table.columns[fk.columns[0]] || table.columns[fk.columns[0]].type !== target.columns.id.type) fail('bad_foreign_key', name);
    if (target.policy.mode !== table.policy.mode) fail('foreign_key_policy_mismatch', name);
  }
}

// Additive evolution check (same rules as the engine): tables, nullable or
// defaulted columns, indexes and enum values may be added; size bounds may widen.
export function assertAdditive(previous, next) {
  if (!previous) return;
  if (previous.app_slug !== next.app_slug) fail('non_additive');
  for (const [verb, alias] of Object.entries(previous.verbs)) if (next.verbs[verb] !== alias) fail('non_additive');
  for (const [name, table] of Object.entries(previous.tables)) {
    const after = next.tables[name];
    if (!after || table.profile !== after.profile || (table.key_scope ?? 'global') !== (after.key_scope ?? 'global') || checksum(table.policy) !== checksum(after.policy)
      || checksum(table.unique || []) !== checksum(after.unique || []) || checksum(table.foreign_keys || []) !== checksum(after.foreign_keys || [])) fail('non_additive', name);
    for (const index of table.indexes) if (!after.indexes.some(i => checksum(i) === checksum(index))) fail('non_additive', name);
    for (const [column, def] of Object.entries(table.columns)) {
      const now = after.columns[column];
      const base = d => ({ ...d, max_len: undefined, max_bytes: undefined, enum: undefined });
      if (!now || checksum(base(def)) !== checksum(base(now)) || (now.max_len ?? 0) < (def.max_len ?? 0) || (now.max_bytes ?? 0) < (def.max_bytes ?? 0)
        || (def.enum && (!now.enum || def.enum.some(e => !now.enum.includes(e)))) || (!def.enum && now.enum)) fail('non_additive', `${name}.${column}`);
    }
    for (const [column, def] of Object.entries(after.columns)) if (!table.columns[column] && !def.nullable && !('default' in def)) fail('new_column_needs_default', `${name}.${column}`);
  }
}
