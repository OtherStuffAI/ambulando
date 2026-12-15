import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import manifest from './generated/ambulando-app-data.release.v5.3.json';
import legacyManifest from './generated/ambulando-app-data.release.v5.2.json';
import { MappingError } from './mapping.js';
import { inboxCounter, inboxTable, planInboxCommand } from './inbox-commands.js';

export const INBOX_PROFILE = Object.freeze({ version: '2', checksum: manifest.checksum });
export const INBOX_TABLES = Object.freeze(['resource_view_states', 'file_resource_view_states']);
// Explicit read/storage pairs. A retained read manifest alone does not promise
// compatibility with newer installed storage. Retain immutable read2 across this
// exact additive upgrade; read3 and source installations remain fixture-only.
export const INBOX_COMPATIBILITY = Object.freeze([
  Object.freeze({ readVersion: '2', readChecksum: manifest.checksum, storageVersion: '2', storageChecksum: manifest.checksum }),
  Object.freeze({ readVersion: '2', readChecksum: manifest.checksum, storageVersion: '3', storageChecksum: '835d0fa72e64f168213251594d6dfe12c0a6b0e94b7f4a9290cda34617adadbc' }),
]);
const fail = code => { throw new MappingError(code); };
const part = value => encodeURIComponent(String(value));
function base(ctx) {
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(ctx.workspaceId ?? '') || !/^npub1[023456789acdefghjklmnpqrstuvwxyz]+$/.test(ctx.appNpub ?? '')) fail('bad_context');
  return `/api/v5/workspaces/${part(ctx.workspaceId)}/apps/${part(ctx.appNpub)}`;
}
export function inboxRequest(ctx, suffix, method = 'GET', body = null) {
  return { method, path: `${base(ctx)}/${suffix}`, headers: { 'x-nstack-app-data-manifest-version': ctx.readProfile?.readVersion ?? '2' }, body: body === null ? null : JSON.stringify(body) };
}
const header = 'x-nstack-app-data-manifest-version';
const samePair = (a, b) => ['readVersion', 'readChecksum', 'storageVersion', 'storageChecksum']
  .every(key => typeof a?.[key] === 'string' && a[key] === b?.[key]);
const supported = pair => ['2', '3', '5'].includes(pair?.readVersion)
  && /^[a-f0-9]{64}$/.test(pair.readChecksum) && /^[a-f0-9]{64}$/.test(pair.storageChecksum)
  && (pair.storageVersion === 'unnumbered' || /^[1-9][0-9]*$/.test(pair.storageVersion)
    && (BigInt(pair.storageVersion) > BigInt(pair.readVersion)
      || pair.storageVersion === pair.readVersion && pair.storageChecksum === pair.readChecksum));
function verified(caps, version, checksum) {
  return caps?.contract === 'app-data-v5' && caps.app_slug === 'ambulando' && caps.ready === true
    && caps.manifest_version === version && caps.manifest_sha256 === checksum
    && caps.read_profile?.version === version && caps.read_profile.verified === true
    && caps.read_profile.selection === header && Array.isArray(caps.features)
    && caps.features.includes('manifest_read_profiles_v1');
}
export function planInboxReadProfile(discovered, matrix = INBOX_COMPATIBILITY) {
  if (!verified(discovered, '1', legacyManifest.checksum)) fail('inbox_discovery_mismatch');
  const candidates = matrix.filter(pair => supported(pair) && pair.storageVersion === discovered.storage_manifest_version
    && pair.storageChecksum === discovered.storage_manifest_sha256);
  if (!candidates.length) fail('inbox_storage_held');
  return candidates.reduce((best, pair) => BigInt(pair.readVersion) > BigInt(best.readVersion) ? pair : best);
}
const inboxBindings = INBOX_TABLES.map(name => ({ name, key_scope: 'actor', policy_mode: 'owner_only' }));
export function verifyInboxCapabilities(caps, matrix = INBOX_COMPATIBILITY, bindings = inboxBindings) {
  const pair = matrix.find(entry => supported(entry) && verified(caps, entry.readVersion, entry.readChecksum)
    && entry.storageVersion === caps.storage_manifest_version && entry.storageChecksum === caps.storage_manifest_sha256);
  if (!pair) fail('inbox_profile_mismatch');
  if (!bindings.length || !Array.isArray(caps.tables)) fail('inbox_binding_unavailable');
  for (const expected of bindings) {
    const rows = caps.tables.filter(t => t?.name === expected.name);
    const row = rows[0];
    if (rows.length !== 1 || row.key_scope !== expected.key_scope || row.policy_mode !== expected.policy_mode
      || row.binding?.state !== 'active' || row.binding.verified !== true) fail('inbox_binding_unavailable');
  }
  return true;
}

// Generation fences in-flight responses, but a restart may change it.
export function inboxScope(ctx) {
  const identity = [ctx.baseUrl, ctx.actorId, ctx.appNpub, ctx.workspaceId];
  if (identity.some(value => typeof value !== 'string' || !value.trim())) fail('bad_context');
  return JSON.stringify([...identity, ctx.key]);
}
const fingerprint = value => bytesToHex(sha256(utf8ToBytes(JSON.stringify(value))));
export function freezeInboxRequest(ctx, profile, id, request) {
  const scope = inboxScope(ctx);
  return { scope, profile, id, request, requestDigest: fingerprint([scope, profile, id, request]) };
}
const productionEdge = [INBOX_COMPATIBILITY[0], INBOX_COMPATIBILITY[1]];
export function verifyInboxAttemptCompatibility(attempt, profile, matrix = INBOX_COMPATIBILITY, edges = [], ctx, op) {
  const known = candidate => supported(candidate) && matrix.some(pair => samePair(pair, candidate));
  const prior = 'profile' in attempt ? attempt.profile : INBOX_COMPATIBILITY[0];
  const hold = () => {
    throw Object.assign(new Error('A saved inbox change needs compatibility review. Its original request has been kept.'), { code: 'inbox_attempt_profile_held' });
  };
  if (!ctx || (!op && !attempt.request) || !known(prior) || !known(profile)) hold();
  if (!samePair(prior, profile)) {
    if (prior.readVersion !== profile.readVersion || prior.readChecksum !== profile.readChecksum
      || prior.storageVersion === 'unnumbered'
      || (profile.storageVersion !== 'unnumbered' && BigInt(prior.storageVersion) >= BigInt(profile.storageVersion))
      || ![productionEdge, ...edges].some(([from, to]) => samePair(from, prior) && samePair(to, profile))) hold();
  }
  const { request, plan, command } = attempt;
  if (request && request.headers?.[header] !== prior.readVersion) hold();
  // Old queue entries predate the fingerprint. Only accept them in their
  // original Dexie partition with a complete matching command and plan.
  if ('scope' in attempt || 'requestDigest' in attempt || 'id' in attempt) {
    if (typeof attempt.id !== 'string' || !attempt.id || attempt.scope !== inboxScope(ctx) || attempt.requestDigest !== freezeInboxRequest(ctx, prior, attempt.id, request).requestDigest) hold();
  } else if (!op || !INBOX_COMPATIBILITY.some(pair => samePair(pair, prior))) hold();
  try {
    if (op) {
      if (op.id !== op.command.mutationId || (!op.rebases && command.mutationId !== op.id)
        || command.resourceType !== op.command.resourceType || command.resourceId !== op.command.resourceId
        || command.observedInboxVersion !== op.command.observedInboxVersion
        || command.intent !== op.command.intent || command.activityVersion !== op.command.activityVersion
        || (attempt.id !== undefined && command.mutationId !== attempt.id)) hold();
      const expected = plan.op === 'conflict' ? null : inboxPlanRequest({ ...ctx, readProfile: prior }, plan);
      if (JSON.stringify(request) !== JSON.stringify(expected) || request && plan.mutationId !== command.mutationId) hold();
    }
    if (request && (!['POST', 'PATCH'].includes(request.method) || !request.path.startsWith(base(ctx) + '/tables/')
      || JSON.parse(request.body).client_mutation_id !== (attempt.id ?? command.mutationId))) hold();
  } catch { hold(); }
  return true;
}
export function inboxPlanRequest(ctx, plan) {
  if (plan.op === 'noop') return null;
  if (!['insert', 'update'].includes(plan.op) || !INBOX_TABLES.includes(plan.table)) fail('bad_inbox_plan');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(plan.mutationId ?? '')) fail('bad_mutation_id');
  const body = { client_mutation_id: plan.mutationId, expected_row_version: inboxCounter(plan.expectedRowVersion), data: plan.data };
  return inboxRequest(ctx, `tables/${plan.table}/rows/${part(plan.key)}`, plan.op === 'insert' ? 'POST' : 'PATCH', body);
}

// Persist this object BEFORE attempting the request. An uncertain response always
// retries this exact path/body/id. Only an explicit CAS rejection may replan.
export function prepareInboxAttempt(ctx, command, existing) {
  const plan = planInboxCommand({ ...command, existing });
  const request = ['noop', 'conflict'].includes(plan.op) ? null : inboxPlanRequest(ctx, plan);
  return { command, plan, ...freezeInboxRequest(ctx, ctx.readProfile ?? INBOX_COMPATIBILITY[0], command.mutationId, request) };
}
export function rebaseInboxAttempt(ctx, previous, canonical, newMutationId) {
  if (!newMutationId || newMutationId === previous.command.mutationId) fail('rebase_requires_new_mutation_id');
  return prepareInboxAttempt(ctx, { ...previous.command, mutationId: newMutationId }, canonical);
}
export const inboxRowRequest = (ctx, resourceType, key) => inboxRequest(ctx, `tables/${inboxTable(resourceType)}/rows/${part(key)}`);

// Network owner supplies send and an atomic commit port. No timers or alternate
// journal. A failed/reset snapshot never replaces the last complete cache or queue.
export async function readInboxSnapshot(ctx, send, { signal, maxPages = 1000 } = {}) {
  const rows = [];
  for (const table of INBOX_TABLES) {
    let after = null;
    const seen = new Set();
    for (let page = 0; ; page++) {
      signal?.throwIfAborted();
      if (page >= maxPages) fail('inbox_snapshot_limit');
      const response = await send(inboxRequest(ctx, `tables/${table}/query`, 'POST', { where: [], order: [{ column: 'id', direction: 'asc' }], limit: 200, ...(after ? { after } : {}) }));
      if (response.status !== 200) fail(response.body?.code ?? 'inbox_snapshot_failed');
      if (response.body?.reset_required || response.body?.access_changed) fail('inbox_snapshot_reset');
      if (!Array.isArray(response.body?.rows)) fail('bad_inbox_snapshot');
      for (const row of response.body.rows) rows.push({ table, row });
      if (!response.body.has_more) break;
      after = response.body.after;
      if (!after || seen.has(after)) fail('inbox_cursor_stalled');
      seen.add(after);
    }
  }
  return rows;
}

export function inboxSyncRequest(ctx, cursor = null) {
  return inboxRequest(ctx, 'sync', 'POST', { limit: 200, ...(cursor ? { cursor } : {}) });
}
export function parseInboxSyncPage(response) {
  if (response.status === 409 && response.body?.code === 'reset_required') return { reset: true };
  if (response.status !== 200) fail(response.body?.code ?? 'inbox_sync_failed');
  const page = response.body;
  if (page.reset_required || page.access_changed) return { reset: true };
  if (!Array.isArray(page.rows) || typeof page.cursor !== 'string') fail('bad_inbox_sync');
  return { reset: false, cursor: page.cursor, hasMore: page.has_more === true, rows: page.rows.filter(entry => INBOX_TABLES.includes(entry.logical_table)) };
}

export function inboxNaturalKeyRequest(ctx, resourceType, resourceId) {
  return inboxRequest(ctx, `tables/${inboxTable(resourceType)}/query`, 'POST', { where: [{ column: 'resource_type', op: 'eq', value: resourceType }, { column: 'resource_id', op: 'eq', value: resourceId }], order: [{ column: 'resource_id', direction: 'asc' }], limit: 2 });
}
