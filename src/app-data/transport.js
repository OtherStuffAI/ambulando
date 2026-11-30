import { validateValue } from './grammar.js';
import { declarationForFamily, declarationForTable, isActivated } from './compile.js';
import { CODECS, MappingError, codecFor, versionToWire, validateRowData } from './mapping.js';

// Pure request builders and response parsers for the NStack v5 routes
// (/api/v5/workspaces/{workspace}/apps/{app npub}/...). Nothing here signs or
// fetches: callers hand the {method, path, body} to the existing NIP-98 signing
// transport. POST/PATCH/DELETE bodies must be hashed into the NIP-98 payload tag.

const MUTATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const WORKSPACE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const fail = (code, detail) => { throw new MappingError(code, detail); };

function base(ctx) {
  if (!WORKSPACE.test(ctx?.workspaceId || '') || !/^npub1[023456789acdefghjklmnpqrstuvwxyz]+$/.test(ctx?.appNpub || '')) fail('bad_context');
  return `/api/v5/workspaces/${ctx.workspaceId}/apps/${ctx.appNpub}`;
}
// Only families in the approved release manifest are addressable. Held families and
// stage-2 drafts are not on the server; `ctx.candidate` is the rehearsal switch for a
// namespace provisioned from the candidate manifest.
const table = (family, ctx) => {
  const declaration = declarationForFamily(family);
  if (!declaration) fail('unknown_family', family);
  if (!CODECS[family]) fail('family_not_generic', family);
  if (!isActivated(family) && ctx?.candidate !== true) fail('family_not_activated', family);
  return declaration;
};
const rowPath = (ctx, declaration, key) => {
  if (!KEY.test(key || '')) fail('bad_key', String(key));
  return `${base(ctx)}/tables/${declaration.table}/rows/${encodeURIComponent(key)}`;
};

export const manifestRequests = (ctx, { expectedManifestVersion, manifest, manifestVersion }) => ({
  register: { method: 'POST', path: `${base(ctx)}/registration`, body: {} },
  stage: { method: 'PUT', path: `${base(ctx)}/manifest`, body: { expected_manifest_version: expectedManifestVersion, manifest } },
  approve: { method: 'POST', path: `${base(ctx)}/manifest/approve`, body: { manifest_version: manifestVersion ?? manifest.version } },
});

export function readRequest(ctx, family, key) {
  return { method: 'GET', path: rowPath(ctx, table(family, ctx), key), body: null };
}

// op: insert (expected version 0) | update (partial data) | delete (tombstone).
export function mutationRequest(ctx, { family, op, key, data, expectedRowVersion = 0, mutationId, containerId }) {
  const declaration = table(family, ctx);
  if (!MUTATION_ID.test(mutationId || '')) fail('bad_mutation_id');
  const expected = versionToWire(op === 'insert' ? 0 : expectedRowVersion);
  if (op !== 'insert' && expected === '0') fail('expected_version_required');
  const body = { client_mutation_id: mutationId, expected_row_version: expected };
  if (op === 'insert') {
    body.data = validateRowData(family, data || {});
    if (declaration.policy.mode === 'container') body.container_id = containerId ?? fail('container_required', family);
    else if (containerId) fail('container_forbidden', family);
    return { method: 'POST', path: rowPath(ctx, declaration, key), body };
  }
  if (op === 'update') {
    const columns = declaration.columns;
    for (const [name, value] of Object.entries(data || {})) {
      if (!columns[name] || name === 'id') fail('unknown_column', `${family}.${name}`);
      if (columns[name].immutable) fail('immutable_column', `${family}.${name}`);
      validateValue(columns[name], value);
    }
    if (!Object.keys(data || {}).length) fail('empty_update');
    body.data = data;
    return { method: 'PATCH', path: rowPath(ctx, declaration, key), body };
  }
  if (op === 'delete') return { method: 'DELETE', path: rowPath(ctx, declaration, key), body };
  return fail('bad_operation', String(op));
}

const OPS = ['eq', 'neq', 'is_null', 'in', 'lt', 'lte', 'gt', 'gte', 'prefix'];
// Mirrors the engine's index rule so an unindexed query fails before the request.
export function queryRequest(ctx, family, { where = [], order, after, limit = 100 } = {}) {
  const declaration = table(family, ctx);
  const orderBy = order || [{ column: 'id', direction: 'asc' }];
  if (!Number.isInteger(limit) || limit < 1 || limit > 200 || where.length > 8 || orderBy.length !== 1) fail('bad_query');
  const column = orderBy[0].column, columns = declaration.columns;
  if (!columns[column] || columns[column].nullable || ['json', 'bool'].includes(columns[column].type)) fail('bad_order', column);
  const equality = [];
  for (const filter of where) {
    if (!columns[filter.column] || !OPS.includes(filter.op)) fail('bad_filter', String(filter.column));
    if (filter.op === 'eq') equality.push(filter.column);
  }
  // Stable tie-break columns the engine appends: id, plus the owner for actor-keyed tables.
  const tie = declaration.key_scope === 'actor' ? ['id', 'created_by_actor_id'] : ['id'];
  const indexes = [tie, ...(declaration.indexes || []).map(i => [...i, ...tie.filter(c => !i.includes(c))])];
  const used = [...new Set([...where.map(f => f.column), column])];
  const eq = equality.filter(c => c !== column);
  if (!indexes.some(i => eq.every(c => i.slice(0, eq.length).includes(c)) && i[eq.length] === column && used.every(c => [...eq, column].includes(c)))) fail('index_required', family);
  const body = { where, order: orderBy, limit };
  if (after) body.after = after;
  return { method: 'POST', path: `${base(ctx)}/tables/${declaration.table}/query`, body };
}

export const syncRequest = (ctx, { cursor, limit = 100 } = {}) => ({
  method: 'POST', path: `${base(ctx)}/sync`, body: { ...(cursor ? { cursor } : {}), limit },
});

// ---- responses ------------------------------------------------------------

// Only families with a codec are materialised; anything else is reported, not guessed.
const familyForTable = name => {
  const declaration = declarationForTable(name);
  return declaration && CODECS[declaration.id] ? declaration.id : null;
};

function typedRow(family, row) {
  if (row.deleted_at) return { tombstone: true, id: row.id, owner: row.created_by_actor_id ?? null };
  return { tombstone: false, id: row.id, typed: codecFor(family).fromGeneric(row) };
}

// HTTP status + JSON body of a row mutation -> one of committed / conflict / error.
export function parseMutationResponse(family, status, body) {
  if (status === 409 && body?.conflict) {
    const current = body.row ? typedRow(family, body.row) : null;
    return { kind: 'conflict', currentRowVersion: String(body.row_version), current };
  }
  if (status === 200 && body?.status === 'committed') {
    if (body.unavailable) return { kind: 'committed_unavailable', replayed: true, mutationId: body.client_mutation_id };
    return { kind: 'committed', replayed: Boolean(body.replayed), mutationId: body.client_mutation_id, ...typedRow(family, body.row) };
  }
  const code = body?.code || 'unknown';
  // 404 unavailable is deliberately neutral: missing, denied and foreign rows look alike.
  if (status === 422 && code === 'constraint_violation') return { kind: 'constraint_violation', code };
  if (status === 409) return { kind: 'error', retryable: false, code };
  if (status === 503 || status === 429 || status === 402) return { kind: 'error', retryable: status !== 402, code };
  return { kind: 'error', retryable: false, code };
}

// One /sync or /query page -> typed upserts/deletes the existing materialisers
// understand. access_changed/reset means: drop the local generic cache, restart.
export function parseSyncPage(page) {
  if (page?.reset_required || page?.access_changed) return { kind: 'reset', accessRevision: page.access_changed?.access_revision ?? null };
  const upserts = [], deletes = [], unknown = [];
  for (const entry of page.rows || []) {
    const logical = entry.logical_table, row = entry.row;
    const family = familyForTable(logical);
    if (!family || !row) { unknown.push(logical || null); continue; }
    // Actor-keyed tables journal under '<actor>/<id>'; keep the plain id and the owner apart.
    const owner = row.created_by_actor_id ?? null;
    if (entry.operation === 'delete' || row.deleted_at) deletes.push({ family, id: row.id, owner });
    else upserts.push({ family, id: row.id, owner, typed: codecFor(family).fromGeneric(row), position: entry.position ?? null });
  }
  return { kind: 'page', phase: page.phase || null, hasMore: Boolean(page.has_more), cursor: page.cursor ?? null, upserts, deletes, unknown };
}

export function parseQueryPage(family, page) {
  const upserts = [], deletes = [];
  for (const row of page.rows || []) {
    const mapped = typedRow(family, row);
    if (mapped.tombstone) deletes.push({ family, id: mapped.id });
    else upserts.push({ family, id: mapped.id, typed: mapped.typed });
  }
  return { upserts, deletes, hasMore: Boolean(page.has_more), after: page.after ?? null };
}

// ---- atomic batch ---------------------------------------------------------

const MAX_BATCH_OPS = 100;
const BATCH_KIND = { insert: 'insert', update: 'update', delete: 'delete' };

// ops: command plans ({family, op, key, data, expectedRowVersion}). Each op is validated
// exactly like a single write; one batch is one transaction, one receipt, all-or-nothing.
export function batchRequest(ctx, { mutationId, ops }) {
  if (!MUTATION_ID.test(mutationId || '')) fail('bad_mutation_id');
  if (!Array.isArray(ops) || ops.length < 1 || ops.length > MAX_BATCH_OPS) fail('bad_batch');
  const seen = new Set();
  const wire = ops.map(plan => {
    const single = mutationRequest(ctx, { family: plan.family, op: plan.op, key: plan.key, data: plan.data, expectedRowVersion: plan.expectedRowVersion, mutationId });
    const tableName = table(plan.family, ctx).table;
    // One operation per row so any reported conflict version is canonical.
    if (seen.has(`${tableName}\0${plan.key}`)) fail('duplicate_batch_key', `${tableName}/${plan.key}`);
    seen.add(`${tableName}\0${plan.key}`);
    return { table: tableName, key: plan.key, kind: BATCH_KIND[plan.op], expected_row_version: single.body.expected_row_version, ...(plan.op === 'delete' ? {} : { data: single.body.data }) };
  });
  return { method: 'POST', path: `${base(ctx)}/batch`, body: { client_mutation_id: mutationId, ops: wire } };
}

// 200 committed -> typed results; 409 conflict rolled back everything and names the failing op.
export function parseBatchResponse(status, body) {
  if (status === 409 && body?.conflict) {
    const family = familyForTable(body.table);
    return { kind: 'conflict', failedIndex: body.failed_index, table: body.table, key: body.key, currentRowVersion: String(body.row_version),
      current: body.row && family ? typedRow(family, body.row) : null };
  }
  if (status === 200 && body?.status === 'committed') {
    const results = (body.results || []).map(entry => {
      const family = familyForTable(entry.table);
      if (entry.unavailable || !entry.row || !family) return { table: entry.table, key: entry.key, unavailable: true };
      return { table: entry.table, key: entry.key, ...typedRow(family, entry.row) };
    });
    return { kind: 'committed', replayed: Boolean(body.replayed), mutationId: body.client_mutation_id, results };
  }
  return parseMutationResponse(null, status, body);
}

// ---- capabilities (read-only status) -------------------------------------

export const capabilitiesRequest = ctx => ({ method: 'GET', path: `${base(ctx)}/capabilities`, body: null });

// 200 -> status; 404 not_installed (member, nothing approved) is distinct from the neutral
// 404 unavailable (not a member / app not enabled) and from 503 (transient or unsafe).
export function parseCapabilitiesResponse(status, body) {
  if (status === 200 && body?.contract === 'app-data-v5') {
    return {
      kind: 'status', ready: body.ready === true, appSlug: body.app_slug, manifestVersion: String(body.manifest_version), manifestSha256: body.manifest_sha256,
      tables: Object.fromEntries((body.tables || []).map(t => [t.name, { keyScope: t.key_scope, policyMode: t.policy_mode, bindingState: t.binding?.state ?? 'missing', verified: t.binding?.verified === true }])),
      limits: body.limits ?? null, features: body.features ?? [],
    };
  }
  const code = body?.code || 'unknown';
  if (status === 404) return code === 'not_installed' ? { kind: 'not_installed' } : { kind: 'unavailable' };
  if (status === 503) return { kind: 'transient', code, retryable: true };
  return { kind: 'error', status, code, retryable: false };
}

// Per-family routing decision from the live capabilities and the pinned release artefact.
//   generic  the approved manifest is exactly ours, every table bound and verified: use v5.
//   typed    the family is not activated, or the namespace is definitively not installed and
//            the family never held generic rows on this device.
//   blocked  anything else. A transient, neutral or mismatching answer NEVER falls back to typed
//            writes: that would fork a family that may already be generic server-side.
export function routeFromCapabilities(parsed, { artefact, family, everGeneric = false }) {
  const declaration = declarationForFamily(family);
  if (!declaration || !CODECS[family]) fail('family_not_generic', family);
  const pinned = artefact?.manifest?.tables?.[declaration.table];
  if (!pinned) return { route: 'typed', reason: 'family_not_activated' };
  if (parsed.kind === 'not_installed') return everGeneric ? { route: 'blocked', reason: 'not_installed_after_generic', retryable: false } : { route: 'typed', reason: 'not_installed' };
  if (parsed.kind === 'unavailable') return { route: 'blocked', reason: 'unavailable', retryable: false };
  if (parsed.kind !== 'status') return { route: 'blocked', reason: parsed.kind, retryable: Boolean(parsed.retryable) };
  if (parsed.appSlug !== artefact.manifest.app_slug || parsed.manifestSha256 !== artefact.checksum || parsed.manifestVersion !== String(artefact.manifest_version)) {
    return { route: 'blocked', reason: 'manifest_mismatch', retryable: false };
  }
  const bound = parsed.tables[declaration.table];
  if (!parsed.ready || !bound || bound.bindingState !== 'active' || !bound.verified) return { route: 'blocked', reason: 'not_ready', retryable: true };
  return { route: 'generic', reason: 'ready', snapshotLimits: parsed.limits?.snapshot ?? null, batchMaxOps: parsed.limits?.batch?.max_ops ?? MAX_BATCH_OPS };
}

// /sync or /query response -> page, reset, snapshot ceiling (413, not retryable; keep the cache) or transient.
export function parseSyncResponse(status, body) {
  if (status === 200) return parseSyncPage(body);
  if (status === 413 && body?.code === 'snapshot_limit') {
    return { kind: 'snapshot_limit', retryable: false, keepCache: true, reason: body.reason, limits: body.limits ?? null, observed: body.observed ?? null };
  }
  if (status === 503) return { kind: 'transient', code: body?.code || 'unknown', retryable: true };
  return { kind: 'error', status, code: body?.code || 'unknown', retryable: false };
}

// A command plan (commands.js) -> its signed-transport request, or null for a noop.
export function planRequest(ctx, plan) {
  if (plan.op === 'noop') return null;
  return mutationRequest(ctx, { family: plan.family, op: plan.op, key: plan.key, data: plan.data, expectedRowVersion: plan.expectedRowVersion, mutationId: plan.mutationId });
}
