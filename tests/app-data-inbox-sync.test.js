import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyGenericInboxOperation } from '../src/app-data/inbox-store.js';
import { synchronizeGenericInbox } from '../src/app-data/inbox-sync.js';
import { genericInboxManagerMixin } from '../src/app-data/inbox-manager.js';
import { parseInboxSyncPage, prepareInboxAttempt } from '../src/app-data/inbox-protocol.js';
import legacyManifest from '../src/app-data/generated/ambulando-app-data.release.v5.2.json';
import vectors from './fixtures/app-data/inbox-commands.v1.json';
import { INBOX_PROFILE } from '../src/app-data/inbox-protocol.js';
vi.mock('../src/app-data/inbox-store.js', async importOriginal => ({ ...await importOriginal(), genericInboxContext: store => store.testContext }));
const context = { appNpub: 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5', key: 'actor-context', workspaceId: '2e5caefd-dd65-45d2-b747-ee874e8e5fc9', actorId: 'actor' };
const vector = vectors.vectors.find(v => v.name === 'dismiss-preserves-read-and-override');
const stored = extra => ({ ...vector.input.existing, workspace_id: context.workspaceId, created_by_actor_id: context.actorId, ...extra });
const table = 'resource_view_states';
const databases = [];
function database() { const db = new Dexie(`inbox-test-${crypto.randomUUID()}`); db.version(1).stores({ generic_inbox_rows: '&key, context', generic_inbox_state: '&key' }); databases.push(db); return db; }
afterEach(async () => { for (const db of databases.splice(0)) await db.delete(); });
const apply = (db, action, fields = {}) => applyGenericInboxOperation({ context, action, ...fields }, db);

describe('atomic worker state and queue', () => {
  it('retains pending request bytes through reset/error/snapshot and reload', async () => {
    const db = database();
    await apply(db, 'profile');
    await apply(db, 'sync', { snapshot: true, rows: [{ table, row: stored() }], cursor: 'cursor' });
    await apply(db, 'queue', { command: vector.input });
    const attempt = prepareInboxAttempt(context, vector.input, stored());
    await apply(db, 'attempt', { id: vector.input.mutationId, attempt });
    await apply(db, 'reset');
    await apply(db, 'error', { error: 'profile mismatch' });
    db.close(); await db.open();
    const state = await db.generic_inbox_state.get(context.key);
    expect(state.everGeneric).toBe(true);
    expect(state.ready).toBe(false);
    expect(state.pending[0].attempt.request).toEqual(attempt.request);
    await apply(db, 'sync', { snapshot: true, rows: [], cursor: 'recovered' });
    expect((await db.generic_inbox_state.get(context.key)).pending).toHaveLength(1);
  });
  it('rolls back the complete snapshot on foreign actor/workspace/partition and retains the previous cache', async () => {
    const db = database();
    await apply(db, 'sync', { snapshot: true, rows: [{ table, row: stored() }], cursor: 'original' });
    for (const entry of [{ table, row: stored({ created_by_actor_id: 'other' }) }, { table, row: stored({ workspace_id: 'other' }) }, { table: 'file_resource_view_states', row: stored() }]) {
      await expect(apply(db, 'sync', { snapshot: true, rows: [{ table, row: stored({ row_version: '9007199254740998' }) }, entry], cursor: 'bad' })).rejects.toThrow();
      expect((await db.generic_inbox_rows.toArray())[0].row.row_version).toBe(vector.input.existing.row_version);
      expect((await db.generic_inbox_state.get(context.key)).cursor).toBe('original');
    }
  });
  it('preserves newer row versions and tombstones against late original receipts', async () => {
    const db = database();
    await apply(db, 'sync', { rows: [{ table, row: stored({ row_version: '9007199254741000', deleted_at: 'deleted' }), operation: 'delete' }], cursor: 'deleted' });
    await apply(db, 'ack', { id: 'old', entry: { table, row: stored() } });
    expect((await db.generic_inbox_rows.toArray())[0].row.deleted_at).toBe('deleted');
    await apply(db, 'sync', { snapshot: true, rows: [], cursor: 'new' });
    await apply(db, 'ack', { id: 'old', entry: { table, row: stored() } });
    expect((await db.generic_inbox_rows.toArray())[0].row.deleted_at).toBe('deleted');
  });
  it('retains domain conflicts for review and never overwrites pending bytes', async () => {
    const db = database();
    await apply(db, 'sync', { rows: [], cursor: 'c' });
    await apply(db, 'queue', { command: vector.input });
    await apply(db, 'conflict', { id: vector.input.mutationId });
    const state = await db.generic_inbox_state.get(context.key);
    expect(state.pending[0]).toMatchObject({ conflict: true, command: vector.input });
  });
});

it('recognizes explicit expiry/access reset and preserves cursors on transient failure', () => {
  expect(parseInboxSyncPage({ status: 409, body: { code: 'reset_required' } })).toEqual({ reset: true });
  expect(parseInboxSyncPage({ status: 200, body: { access_changed: {}, rows: [], cursor: null } })).toEqual({ reset: true });
  expect(() => parseInboxSyncPage({ status: 503, body: { code: 'temporarily_unavailable' } })).toThrow();
});

it('UI joins only independently authorized local sources; generic unavailability is neutral', () => {
  const store = { genericInboxState: { ready: true, everGeneric: true }, genericInboxRows: [{ row: stored() }], genericInboxSources: [], genericInboxShowDismissed: false };
  expect(genericInboxManagerMixin.projectGenericInboxCards.call(store, [{ inboxKind: 'task', recordId: vector.input.resourceId, inboxActivityAt: new Date().toISOString() }])).toEqual([]);
  store.genericInboxState.ready = false;
  expect(genericInboxManagerMixin.projectGenericInboxCards.call(store, [{ title: 'private source' }])).toEqual([]);
});

function harness(db, transport) {
  const service = { disposed: false, readAbortController: new AbortController(), coalesce: (_key, work) => work(), materialize: (_family, input) => applyGenericInboxOperation(input.generic_inbox_operation, db) };
  const store = { testContext: context, getTowerSyncService: () => service, workspaceDbKey: 'isolated', buildTowerPgMaterializationStoreSnapshot: () => ({}) };
  return { store, service, options: { db, transport, readSource: async () => ({ id: vector.input.resourceId, scope_id: vector.input.scopeId, channel_id: vector.input.channelId, activity_version: vector.input.activityVersion }) } };
}
const caps = { contract: 'app-data-v5', app_slug: 'ambulando', ready: true, manifest_version: '2', manifest_sha256: INBOX_PROFILE.checksum, storage_manifest_version: '2', storage_manifest_sha256: INBOX_PROFILE.checksum, read_profile: { version: '2', verified: true }, tables: ['resource_view_states', 'file_resource_view_states'].map(name => ({ name, key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: true } })) };
const preflight = request => request.path.endsWith('/capabilities') ? { status: 200, body: request.headers['x-nstack-app-data-manifest-version'] === '1' ? { ...caps, manifest_version: '1', manifest_sha256: legacyManifest.checksum, read_profile: { version: '1', verified: true } } : caps } : request.path.endsWith('/sync') ? { status: 200, body: { rows: [], cursor: 'server-cursor', has_more: false } } : null;

describe('source-only fixture installation integration', () => {
  const selection = { alias: 'fixture_only', profileVersion: '2', profileChecksum: INBOX_PROFILE.checksum };
  const fileCommand = vectors.vectors.find(v => v.name === 'file-partition').input;
  const parent = revision => ({ source_role: 'parent', source_id: fileCommand.resourceId, parent_id: fileCommand.resourceId, revision, deleted: false });
  const snapshot = rows => ({ status: 200, body: { head: 'fixture-head', rows, after: null, complete: true, completeness: 'complete_retained', recovery: 'full_recapture' } });
  const config = () => ({ sourceCards: [{ record_id: fileCommand.resourceId, activityAt: new Date().toISOString() }], approvedSourceInstallations: [selection],
    readSource: async () => ({ id: fileCommand.resourceId, scope_id: fileCommand.scopeId, channel_id: fileCommand.channelId }) });
  it('atomically persists a complete exact file witness through the existing worker owner', async () => {
    const db = database();
    const transport = vi.fn(async request => preflight(request) ?? snapshot([parent(fileCommand.activityVersion)]));
    const h = harness(db, transport);
    await synchronizeGenericInbox(h.store, { ...h.options, ...config() });
    const state = await db.generic_inbox_state.get(context.key);
    expect(state.fileSourcesFresh).toBe(true);
    expect(state.fileSources[fileCommand.resourceId]).toMatchObject({ activity_version: fileCommand.activityVersion, rows: [parent(fileCommand.activityVersion)] });
    expect(transport.mock.calls.some(([r]) => r.path.endsWith('/sources/fixture_only/snapshot'))).toBe(true);
  });
  it.each(['retention_incomplete', 'reset_required', 'access_changed', 'schema_changed', 'expired', 'quota'])('holds freshness on %s without losing witness or serialized command', async code => {
    const db = database();
    let broken = false;
    const transport = async request => preflight(request) ?? (broken ? { status: 409, body: { code } } : snapshot([parent(fileCommand.activityVersion)]));
    const h = harness(db, transport);
    await synchronizeGenericInbox(h.store, { ...h.options, ...config() });
    await apply(db, 'queue', { command: fileCommand });
    const attempt = prepareInboxAttempt(context, fileCommand, null);
    await apply(db, 'attempt', { id: fileCommand.mutationId, attempt });
    broken = true;
    await synchronizeGenericInbox(h.store, { ...h.options, ...config() });
    const state = await db.generic_inbox_state.get(context.key);
    expect(state.fileSources[fileCommand.resourceId].held).toBe(true);
    expect(state.fileSourceError).toBe(code);
    expect(state.fileSources[fileCommand.resourceId].activity_version).toBe(fileCommand.activityVersion);
    expect(state.pending[0].attempt.request).toEqual(attempt.request);
  });
  it('never calls source endpoint for the installed old profile without fixture approval', async () => {
    const db = database();
    const transport = vi.fn(async request => preflight(request));
    const h = harness(db, transport);
    await synchronizeGenericInbox(h.store, { ...h.options, sourceCards: config().sourceCards });
    expect(transport.mock.calls.every(([r]) => !r.path.includes('/sources/'))).toBe(true);
    expect((await db.generic_inbox_state.get(context.key)).fileSourcesFresh).toBe(false);
  });
  it.each(['missing-selection', 'capture-failure'])('holds just file commands during %s and restores them without changing retry bytes', async reason => {
    const db = database();
    let failing = reason === 'capture-failure';
    const writes = [];
    const transport = async request => {
      const ready = preflight(request); if (ready) return ready;
      if (request.path.includes('/sources/')) return failing ? { status: 409, body: { code: 'access_changed' } } : snapshot([parent(fileCommand.activityVersion)]);
      if (request.path.endsWith('/query')) return { status: 200, body: { rows: [], has_more: false } };
      writes.push(request);
      return { status: 200, body: { status: 'committed' } };
    };
    const h = harness(db, transport);
    await apply(db, 'sync', { rows: [], cursor: 'start' });
    await apply(db, 'queue', { command: fileCommand });
    const attempt = prepareInboxAttempt(context, fileCommand, null);
    await apply(db, 'attempt', { id: fileCommand.mutationId, attempt });
    const task = { ...fileCommand, resourceType: 'task', mutationId: 'independent-task' };
    await apply(db, 'queue', { command: task });
    const settings = { ...h.options, ...config(), readSource: async (_ctx, command) => ({ id: command.resourceId, scope_id: command.scopeId ?? fileCommand.scopeId, channel_id: command.channelId ?? fileCommand.channelId, activity_version: fileCommand.activityVersion }) };
    await synchronizeGenericInbox(h.store, { ...settings, ...(reason === 'missing-selection' ? { approvedSourceInstallations: [] } : {}) });
    let state = await db.generic_inbox_state.get(context.key);
    expect(state.pending).toHaveLength(1);
    expect(state.pending[0].attempt.request).toEqual(attempt.request);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toContain('/tables/resource_view_states/');
    failing = false;
    await synchronizeGenericInbox(h.store, settings);
    state = await db.generic_inbox_state.get(context.key);
    expect(state.pending).toHaveLength(0);
    expect(writes[1]).toEqual(attempt.request);
  });
});

it('lost response and relaunch replay exact persisted bytes and original mutation ID', async () => {
  const db = database();
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  const sent = [];
  let loseResponse = true;
  const transport = async request => {
    const read = preflight(request); if (read) return read;
    if (request.path.endsWith('/query')) return { status: 200, body: { rows: [stored()] } };
    sent.push(JSON.parse(JSON.stringify(request)));
    if (loseResponse) { loseResponse = false; throw new TypeError('lost response'); }
    return { status: 200, body: { status: 'committed', replayed: true, row: stored({ row_version: '9007199254740996' }) } };
  };
  const h = harness(db, transport);
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toThrow('lost response');
  db.close(); await db.open();
  await synchronizeGenericInbox(h.store, h.options);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(JSON.parse(sent[1].body).client_mutation_id).toBe(vector.input.mutationId);
  expect((await db.generic_inbox_state.get(context.key)).pending).toHaveLength(0);
});

it.each([false, true])('explicit CAS rereads row; changed inbox token %s controls domain conflict', async changed => {
  const db = database();
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  const nextRow = stored({ row_version: '9007199254740996', viewed_activity_version: '9007199254740994', ...(changed ? { inbox_version: 3 } : {}) });
  const h = harness(db, async request => preflight(request) ?? (request.path.endsWith('/query') ? { status: 200, body: { rows: [stored()] } } : request.method === 'GET' ? { status: 200, body: { row: nextRow } } : { status: 409, body: { conflict: true } }));
  await synchronizeGenericInbox(h.store, h.options);
  const op = (await db.generic_inbox_state.get(context.key)).pending[0];
  if (changed) expect(op.conflict).toBe(true);
  else {
    expect(op.attempt.command.mutationId).not.toBe(vector.input.mutationId);
    expect(op.attempt.plan.expectedRowVersion).toBe(nextRow.row_version);
    expect(op.attempt.plan.data).not.toHaveProperty('viewed_activity_version');
  }
});

it('actor switch prevents a response materializing or replaying into the next actor', async () => {
  const db = database();
  const h = harness(db, async request => { h.store.testContext = { ...context, key: 'other', actorId: 'other' }; return preflight(request); });
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toMatchObject({ name: 'AbortError' });
  expect(await db.generic_inbox_state.count()).toBe(0);
});

it('insert natural-key constraint race adopts the canonical row and gets a new mutation ID', async () => {
  const db = database();
  const command = { ...vectors.vectors.find(v => v.name === 'insert-dismiss').input, activityVersion: '5' };
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command });
  let queries = 0;
  const canonical = stored({ row_version: '1', viewed_activity_version: '7', inbox_version: 0, inbox_dismissed_activity_version: null, inbox_unread_activity_version: null });
  const h = harness(db, async request => preflight(request) ?? (request.path.endsWith('/query') ? { status: 200, body: { rows: ++queries === 1 ? [] : [canonical] } } : { status: 422, body: { code: 'constraint_violation' } }));
  await synchronizeGenericInbox(h.store, h.options);
  const op = (await db.generic_inbox_state.get(context.key)).pending[0];
  expect(op.attempt.plan.op).toBe('update');
  expect(op.attempt.plan.key).toBe(canonical.id);
  expect(op.attempt.command.mutationId).not.toBe(command.mutationId);
});

it('uses source location rather than a stale card location when scope changes', () => {
  const source = { record_id: `task:${vector.input.resourceId}`, resource_type: 'task', resource_id: vector.input.resourceId, activity_version: '9', attention_activity_version: '9', attention_eligible: true, scope_id: 'moved' };
  const store = { genericInboxState: { ready: true }, genericInboxRows: [], genericInboxSources: [source], genericInboxShowDismissed: false, genericInboxSourceMatchesContext: row => row.scope_id === 'selected' };
  expect(genericInboxManagerMixin.projectGenericInboxCards.call(store, [{ inboxKind: 'task', recordId: vector.input.resourceId, inboxActivityAt: new Date().toISOString() }])).toEqual([]);
});

// Exact current backend draft identities, injected only; production pins stay empty.
const draftDigest = '835d0fa72e64f168213251594d6dfe12c0a6b0e94b7f4a9290cda34617adadbc';
const draftPair = { readVersion: '3', readChecksum: draftDigest, storageVersion: '3', storageChecksum: draftDigest };
const draftSelection = { alias: 'file_revisions', profileVersion: '3', profileChecksum: draftDigest, providerId: 'ambulando-file-revisions', providerVersion: 1, providerChecksum: '04e5accc75afd9e7fcf88a8277ef3a3f97e0a2f5f0fc482d8f4e857c2d663b19' };
function draftTransport(writes, { lose = false } = {}) {
  return async request => {
    const header = request.headers['x-nstack-app-data-manifest-version'];
    if (request.path.endsWith('/capabilities')) return { status: 200, body: { ...caps,
      manifest_version: header, manifest_sha256: header === '1' ? legacyManifest.checksum : draftDigest,
      storage_manifest_version: '3', storage_manifest_sha256: draftDigest, read_profile: { version: header, verified: true } } };
    expect(header).toBe('3');
    if (request.path.endsWith('/sync')) return { status: 200, body: { rows: [], cursor: 'draft-cursor', has_more: false } };
    if (request.path.endsWith('/query')) return { status: 200, body: { rows: [stored()] } };
    writes.push(structuredClone(request));
    if (lose) { lose = false; throw new Error('uncertain draft response'); }
    return { status: 200, body: { status: 'committed' } };
  };
}
it('constructor-selected draft3 discovers through legacy1, routes every request and retries exact persisted bytes', async () => {
  const db = database(), writes = [];
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  const transport = vi.fn(draftTransport(writes, { lose: true }));
  const h = harness(db, transport);
  h.service.inboxConfiguration = { compatibility: [draftPair], approvedSourceInstallations: [draftSelection] };
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toThrow('uncertain draft response');
  const saved = (await db.generic_inbox_state.get(context.key)).pending[0].attempt;
  expect(saved.profile).toEqual(draftPair);
  db.close(); await db.open();
  await synchronizeGenericInbox(h.store, h.options);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(transport.mock.calls[0][0].headers['x-nstack-app-data-manifest-version']).toBe('1');
  expect(transport.mock.calls[1][0].headers['x-nstack-app-data-manifest-version']).toBe('3');
});
it('unknown storage pair stops before selected requests and retains pending state', async () => {
  const db = database(), writes = [];
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  const fixture = draftTransport(writes);
  const transport = vi.fn(async request => {
    const response = await fixture(request);
    return { ...response, body: { ...response.body, storage_manifest_version: '4' } };
  });
  const h = harness(db, transport);
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toThrow('inbox_storage_held');
  expect(transport).toHaveBeenCalledTimes(1);
  expect((await db.generic_inbox_state.get(context.key)).pending).toHaveLength(1);
});
it('holds frozen profile2 attempts when an injected profile3 becomes selected', async () => {
  const db = database(), writes = [];
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  const attempt = prepareInboxAttempt(context, vector.input, stored());
  await apply(db, 'attempt', { id: vector.input.mutationId, attempt });
  const h = harness(db, draftTransport(writes));
  await synchronizeGenericInbox(h.store, { ...h.options, compatibility: [draftPair] });
  expect(writes).toHaveLength(0);
  expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt).toEqual(attempt);
});
it('generation change while persisting an attempt prevents final transmission', async () => {
  const db = database(), writes = [];
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  const h = harness(db, draftTransport(writes));
  const materialize = h.service.materialize;
  h.service.materialize = async (family, input) => {
    const result = await materialize(family, input);
    if (input.generic_inbox_operation.action === 'attempt') h.store.testContext = { ...context, generation: 2 };
    return result;
  };
  await expect(synchronizeGenericInbox(h.store, { ...h.options, compatibility: [draftPair] })).rejects.toMatchObject({ name: 'AbortError' });
  expect(writes).toHaveLength(0);
  expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt.request.headers['x-nstack-app-data-manifest-version']).toBe('3');
});
it('draft3 isolates a failed file, sends another file through header3, and holds a changed provider retry', async () => {
  const db = database(), writes = [];
  const file = vectors.vectors.find(v => v.name === 'file-partition').input;
  const badId = '33333333-3333-4333-8333-333333333333';
  let lose = true;
  const baseline = draftTransport(writes);
  const h = harness(db, async request => {
    if (request.path.includes('/sources/')) {
      expect(request.headers['x-nstack-app-data-manifest-version']).toBe('3');
      const parentId = JSON.parse(request.body).parent_id;
      if (parentId === badId) return { status: 409, body: { code: 'retention_incomplete' } };
      return { status: 200, body: { head: 'draft-head', complete: true, after: null, completeness: 'complete_retained', recovery: 'full_recapture', rows: [{ source_role: 'parent', source_id: parentId, parent_id: parentId, revision: file.activityVersion, deleted: false }] } };
    }
    if (request.path.endsWith('/query')) return { status: 200, body: { rows: [] } };
    if (request.path.includes('/rows/')) {
      writes.push(structuredClone(request));
      if (lose) { lose = false; throw new Error('file response lost'); }
      return { status: 200, body: { status: 'committed' } };
    }
    return baseline(request);
  });
  const config = { ...h.options, compatibility: [draftPair], approvedSourceInstallations: [draftSelection],
    sourceCards: [badId, file.resourceId].map(record_id => ({ record_id, activityAt: new Date().toISOString() })),
    readSource: async (_context, command) => ({ id: command.resourceId, scope_id: file.scopeId, channel_id: file.channelId }) };
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: { ...file, resourceId: badId, mutationId: 'bad-file', sourceSelection: draftSelection } });
  await apply(db, 'queue', { command: { ...file, sourceSelection: draftSelection } });
  await expect(synchronizeGenericInbox(h.store, config)).rejects.toThrow('file response lost');
  let state = await db.generic_inbox_state.get(context.key);
  expect(state.fileSources[badId].held).toBe(true);
  expect(state.fileSources[file.resourceId].activity_version).toBe(file.activityVersion);
  const attempt = state.pending.find(op => op.id === file.mutationId).attempt;
  expect(attempt.sourceSelection).toEqual(draftSelection);
  expect(attempt.request.headers['x-nstack-app-data-manifest-version']).toBe('3');
  await synchronizeGenericInbox(h.store, { ...config, approvedSourceInstallations: [{ ...draftSelection, providerChecksum: 'changed' }] });
  expect(writes).toHaveLength(1);
  await synchronizeGenericInbox(h.store, config);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  state = await db.generic_inbox_state.get(context.key);
  expect(state.pending.map(op => op.id)).toEqual(['bad-file']);
});
it('supports exact read2/storage3 compatibility and never sends header3 to storage2', async () => {
  const db = database(), requests = [];
  const pair = { ...draftPair, readVersion: '2', readChecksum: INBOX_PROFILE.checksum };
  const h = harness(db, async request => {
    requests.push(request);
    if (request.path.endsWith('/capabilities')) {
      const version = request.headers['x-nstack-app-data-manifest-version'];
      return { status: 200, body: { ...caps, manifest_version: version, manifest_sha256: version === '1' ? legacyManifest.checksum : INBOX_PROFILE.checksum,
        storage_manifest_version: '3', storage_manifest_sha256: draftDigest, read_profile: { version, verified: true } } };
    }
    return { status: 200, body: { rows: [], cursor: 'read2-storage3', has_more: false } };
  });
  await synchronizeGenericInbox(h.store, { ...h.options, compatibility: [pair] });
  expect(requests.map(request => request.headers['x-nstack-app-data-manifest-version'])).toEqual(['1', '2', '2']);
  requests.length = 0;
  h.options.transport = async request => { requests.push(request); return preflight(request); };
  await synchronizeGenericInbox(h.store, { ...h.options, compatibility: [pair, { readVersion: '2', readChecksum: INBOX_PROFILE.checksum, storageVersion: '2', storageChecksum: INBOX_PROFILE.checksum }, draftPair] });
  expect(requests.map(request => request.headers['x-nstack-app-data-manifest-version'])).toEqual(['1', '2', '2']);
});
it('a source hint during draft file capture fences only files and lets an unrelated task send', async () => {
  const db = database(), writes = [];
  // Independent operations need distinct IDs; frozen vectors reuse golden.1.
  const file = { ...vectors.vectors.find(v => v.name === 'file-partition').input, mutationId: 'hint-file.1' };
  const baseline = draftTransport(writes);
  const h = harness(db, async request => {
    if (request.path.includes('/sources/')) {
      h.store.genericInboxSourceEpoch = 1;
      return { status: 409, body: { code: 'reset_required' } };
    }
    return baseline(request);
  });
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: { ...file, sourceSelection: draftSelection } });
  await apply(db, 'queue', { command: vector.input });
  await synchronizeGenericInbox(h.store, { ...h.options, compatibility: [draftPair], approvedSourceInstallations: [draftSelection],
    sourceCards: [{ record_id: file.resourceId, activityAt: new Date().toISOString() }] });
  expect(writes).toHaveLength(1);
  expect(writes[0].path).toContain('/tables/resource_view_states/');
  expect((await db.generic_inbox_state.get(context.key)).pending.map(op => op.id)).toEqual([file.mutationId]);
});
it.each([401, 403, 409])('does not swallow authority/profile boundary %s as a single-file failure', async status => {
  const db = database(), writes = [];
  const file = vectors.vectors.find(v => v.name === 'file-partition').input;
  const baseline = draftTransport(writes);
  const h = harness(db, async request => request.path.includes('/sources/') ? { status, body: { code: status === 409 ? 'unsupported_read_profile' : 'denied' } } : baseline(request));
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  await expect(synchronizeGenericInbox(h.store, { ...h.options, compatibility: [draftPair], approvedSourceInstallations: [draftSelection],
    sourceCards: [{ record_id: file.resourceId, activityAt: new Date().toISOString() }] })).rejects.toThrow();
  expect(writes).toHaveLength(0);
  const state = await db.generic_inbox_state.get(context.key);
  expect(state.ready).toBe(false);
  expect(state.pending).toHaveLength(1);
});
it('a source hint during signing holds the exact file attempt and still sends an unrelated task', async () => {
  const db = database(), writes = [];
  // Independent operations need distinct IDs; frozen vectors reuse golden.1.
  const file = { ...vectors.vectors.find(v => v.name === 'file-partition').input, mutationId: 'hint-file.1' };
  const baseline = draftTransport(writes);
  const h = harness(db, async (request, transportContext) => {
    if (request.path.includes('/sources/')) return { status: 200, body: { head: 'lease-head', after: null, complete: true, completeness: 'complete_retained', recovery: 'full_recapture',
      rows: [{ source_role: 'parent', source_id: file.resourceId, parent_id: file.resourceId, revision: file.activityVersion, deleted: false }] } };
    if (request.path.includes('/tables/file_resource_view_states/rows/')) {
      h.store.genericInboxSourceEpoch = 1; // models a hint while signing awaited
      transportContext.beforeRequest();
      throw new Error('stale file request escaped final fence');
    }
    if (request.path.includes('/tables/file_resource_view_states/query')) return { status: 200, body: { rows: [] } };
    transportContext.beforeRequest();
    return baseline(request);
  });
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: { ...file, sourceSelection: draftSelection } });
  await apply(db, 'queue', { command: vector.input });
  await synchronizeGenericInbox(h.store, { ...h.options, compatibility: [draftPair], approvedSourceInstallations: [draftSelection],
    readSource: async (_ctx, command) => ({ id: command.resourceId, scope_id: command.scopeId, channel_id: command.channelId, activity_version: command.activityVersion }) });
  expect(writes).toHaveLength(1);
  expect(writes[0].path).toContain('/tables/resource_view_states/rows/');
  const state = await db.generic_inbox_state.get(context.key);
  expect(state.pending.map(op => op.id)).toEqual([file.mutationId]);
  expect(state.pending[0].attempt.request.headers['x-nstack-app-data-manifest-version']).toBe('3');
  expect(state.fileSources[file.resourceId].held).toBe(true);
  expect(state.ready).toBe(true);
});
it.each([401, 403])('propagates typed source reader HTTP%s as a family hold without losing queued bytes', async status => {
  const db = database(), writes = [];
  const file = vectors.vectors.find(v => v.name === 'file-partition').input;
  const h = harness(db, draftTransport(writes));
  await apply(db, 'sync', { rows: [], cursor: 'c' });
  await apply(db, 'queue', { command: vector.input });
  // api.js buildApiError shape used by getTowerPgFile/json; no inboxBoundary tag.
  const failure = Object.assign(new Error(`Tower PG API ${status}`), { status, method: 'GET', requestUrl: '/api/v4/flightdeck-pg/workspaces/w/files/f', code: 'denied', payload: { code: 'denied' } });
  await expect(synchronizeGenericInbox(h.store, { ...h.options, compatibility: [draftPair], approvedSourceInstallations: [draftSelection],
    sourceCards: [{ record_id: file.resourceId, activityAt: new Date().toISOString() }], readSource: async () => { throw failure; } })).rejects.toBe(failure);
  expect(writes).toHaveLength(0);
  expect((await db.generic_inbox_state.get(context.key)).ready).toBe(false);
  expect((await db.generic_inbox_state.get(context.key)).pending[0].command).toEqual(vector.input);
});
