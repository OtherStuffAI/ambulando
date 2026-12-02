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
export function planInboxReadProfile(discovered, matrix = INBOX_COMPATIBILITY) {
  // Discovery remains on the known legacy profile; never guess a newer header
  // against old storage. The selected response must be verified separately.
  if (discovered?.contract !== 'app-data-v5' || discovered.app_slug !== 'ambulando' || discovered.ready !== true
    || discovered.manifest_version !== '1' || discovered.manifest_sha256 !== legacyManifest.checksum
    || discovered.read_profile?.version !== '1' || discovered.read_profile.verified !== true) fail('inbox_discovery_mismatch');
  const candidates = matrix.filter(pair => pair.storageVersion === discovered.storage_manifest_version && pair.storageChecksum === discovered.storage_manifest_sha256);
  if (!candidates.length) fail('inbox_storage_held');
  return candidates.reduce((best, pair) => BigInt(pair.readVersion) > BigInt(best.readVersion) ? pair : best);
}
export function verifyInboxCapabilities(capabilities, matrix = INBOX_COMPATIBILITY) {
  const pair = matrix.find(entry => entry.readVersion === capabilities?.manifest_version && entry.readChecksum === capabilities?.manifest_sha256
    && entry.storageVersion === capabilities?.storage_manifest_version && entry.storageChecksum === capabilities?.storage_manifest_sha256);
  if (capabilities?.contract !== 'app-data-v5' || capabilities.app_slug !== 'ambulando' || !capabilities.ready
    || !pair || capabilities.read_profile?.version !== pair.readVersion || capabilities.read_profile?.verified !== true) fail('inbox_profile_mismatch');
  for (const table of INBOX_TABLES) {
    const row = capabilities.tables?.find(t => t.name === table);
    if (row?.key_scope !== 'actor' || row?.policy_mode !== 'owner_only' || row?.binding?.state !== 'active' || row?.binding?.verified !== true) fail('inbox_binding_unavailable');
  }
  return true;
}
// Backend read-profile verification preserves every old column/policy, and its
// receipt hash excludes storage version. Only this reviewed read2 upgrade may
// cross a frozen storage pair; neither request bytes nor saved metadata change.
export function verifyInboxAttemptCompatibility(attempt, profile, matrix = INBOX_COMPATIBILITY) {
  const same = (a, b) => ['readVersion', 'readChecksum', 'storageVersion', 'storageChecksum'].every(key => a?.[key] === b?.[key]);
  const known = (candidate, allowed) => allowed.some(pair => same(pair, candidate));
  const prior = attempt.profile ?? INBOX_COMPATIBILITY[0]; // historical writers only emitted header2
  const unchanged = known(prior, matrix) && same(prior, profile);
  const forward = known(prior, INBOX_COMPATIBILITY) && known(profile, INBOX_COMPATIBILITY)
    && prior.readVersion === '2' && profile.readVersion === '2' && prior.storageVersion === '2' && profile.storageVersion === '3';
  if (!known(profile, matrix) || !unchanged && !forward
    || attempt.request && attempt.request.headers?.['x-nstack-app-data-manifest-version'] !== profile.readVersion) {
    throw Object.assign(new Error('A saved inbox change needs compatibility review. Its original request has been kept.'), { code: 'inbox_attempt_profile_held' });
  }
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
  return { command, plan, profile: ctx.readProfile ?? INBOX_COMPATIBILITY[0], sourceSelection: command.resourceType === 'file' ? ctx.sourceSelection ?? null : null, request: ['noop', 'conflict'].includes(plan.op) ? null : inboxPlanRequest(ctx, plan) };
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
