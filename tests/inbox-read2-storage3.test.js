import 'fake-indexeddb/auto';
import Dexie from 'dexie';
import { afterEach, expect, it, vi } from 'vitest';
import { applyGenericInboxOperation } from '../src/app-data/inbox-store.js';
import { synchronizeGenericInbox } from '../src/app-data/inbox-sync.js';
import { INBOX_COMPATIBILITY, INBOX_PROFILE, prepareInboxAttempt } from '../src/app-data/inbox-protocol.js';
import vectors from './fixtures/app-data/inbox-commands.v1.json';
import legacyManifest from '../src/app-data/generated/ambulando-app-data.release.v5.2.json';

import chief from './fixtures/routines-channel/shipped-5.json';
import { channelRoutinesDeclaration } from '../src/app-data/routines-channel.js';
import { checksum } from '../src/app-data/grammar.js';

vi.mock('../src/app-data/inbox-store.js', async original => ({ ...await original(), genericInboxContext: store => store.testContext }));
const context = { baseUrl: 'https://offline.invalid', key: 'read2-compatibility', workspaceId: '2e5caefd-dd65-45d2-b747-ee874e8e5fc9', actorId: 'actor', appNpub: 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5' };
const command = vectors.vectors.find(vector => vector.name === 'dismiss-preserves-read-and-override').input;
const row = { ...command.existing, workspace_id: context.workspaceId, created_by_actor_id: context.actorId };
const databases = [];
const capabilities = profile => ({ contract: 'app-data-v5', features: ['manifest_read_profiles_v1'], app_slug: 'ambulando', ready: true,
  manifest_version: profile.readVersion, manifest_sha256: profile.readChecksum,
  storage_manifest_version: profile.storageVersion, storage_manifest_sha256: profile.storageChecksum,
  read_profile: { selection: 'x-nstack-app-data-manifest-version', version: profile.readVersion, verified: true },
  tables: ['resource_view_states', 'file_resource_view_states'].map(name => ({ name, key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: true } })),
});
const apply = (db, action, fields = {}) => applyGenericInboxOperation({ context, action, ...fields }, db);
async function database() {
  const db = new Dexie(`read2-storage3-${crypto.randomUUID()}`);
  db.version(1).stores({ generic_inbox_rows: '&key, context', generic_inbox_state: '&key' });
  databases.push(db);
  await apply(db, 'sync', { rows: [], cursor: 'storage2-cursor' });
  await apply(db, 'queue', { command });
  return db;
}
afterEach(async () => { for (const db of databases.splice(0)) await db.delete(); });
function harness(db, transport) {
  const service = { disposed: false, readAbortController: new AbortController(), coalesce: (_key, run) => run(),
    materialize: (_family, input) => applyGenericInboxOperation(input.generic_inbox_operation, db) };
  const store = { testContext: context, workspaceDbKey: 'isolated', getTowerSyncService: () => service, buildTowerPgMaterializationStoreSnapshot: () => ({}) };
  return { store, options: { db, transport, readSource: async () => ({ id: command.resourceId, scope_id: command.scopeId, channel_id: command.channelId, activity_version: command.activityVersion }) } };
}
function transport(state, requests, writes) {
  return async request => {
    requests.push(structuredClone(request));
    if (request.path.endsWith('/capabilities')) {
      const body = state.caps ?? capabilities(state.profile);
      return { status: 200, body: request.headers['x-nstack-app-data-manifest-version'] === '1'
        ? { ...body, manifest_version: '1', manifest_sha256: legacyManifest.checksum, read_profile: { selection: 'x-nstack-app-data-manifest-version', version: '1', verified: true } } : body };
    }
    if (request.path.endsWith('/sync')) {
      if (state.reset) { state.reset = false; return { status: 409, body: { code: 'reset_required' } }; }
      return { status: 200, body: { rows: [], cursor: 'compatible-cursor', has_more: false } };
    }
    if (request.path.endsWith('/query')) return { status: 200, body: { rows: [row], has_more: false } };
    if (request.path.includes('/tables/resource_view_states/rows/')) {
      writes.push(structuredClone(request));
      if (state.loseReply) { state.loseReply = false; throw new Error('Response lost after commit'); }
      return { status: 200, body: { status: 'committed', replayed: true } };
    }
    throw new Error(`Unexpected compatibility request: ${request.path}`);
  };
}

it.each(['legacy', 'frozen'])('replays exact %s read2 request after storage2 to storage3 and reload', async kind => {
  const db = await database(), requests = [], writes = [];
  const attempt = prepareInboxAttempt(context, command, row);
  if (kind === 'legacy') for (const key of ['profile', 'scope', 'requestDigest', 'id']) delete attempt[key];
  await apply(db, 'attempt', { id: command.mutationId, attempt });
  const state = { profile: INBOX_COMPATIBILITY[0], loseReply: true };
  const send = transport(state, requests, writes);
  let h = harness(db, send);
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toThrow('Response lost');
  const original = (await db.generic_inbox_state.get(context.key)).pending[0].attempt;
  db.close(); await db.open();
  h = harness(db, send);
  state.profile = INBOX_COMPATIBILITY[1]; state.reset = true;
  await expect(synchronizeGenericInbox(h.store, h.options)).resolves.toEqual({ reset: true });
  expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt).toEqual(original);
  await synchronizeGenericInbox(h.store, h.options);
  expect(writes).toEqual([original.request, original.request]);
  expect(JSON.parse(writes[1].body).client_mutation_id).toBe(command.mutationId);
  expect(requests.every(request => (request.headers['x-nstack-app-data-manifest-version'] === '2' || request.headers['x-nstack-app-data-manifest-version'] === '1' && request.method === 'GET' && request.path.endsWith('/capabilities')))).toBe(true);
  expect((await db.generic_inbox_state.get(context.key)).pending).toEqual([]);
});

it('freezes a new storage3 attempt under immutable read2 and holds it on storage rollback', async () => {
  const db = await database(), requests = [], writes = [];
  const state = { profile: INBOX_COMPATIBILITY[1], loseReply: true };
  const h = harness(db, transport(state, requests, writes));
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toThrow('Response lost');
  const original = (await db.generic_inbox_state.get(context.key)).pending[0].attempt;
  expect(original.profile).toEqual(INBOX_COMPATIBILITY[1]);
  state.profile = INBOX_COMPATIBILITY[0];
  await expect(synchronizeGenericInbox(h.store, h.options)).resolves.toEqual({ ready: true });
  const held = await db.generic_inbox_state.get(context.key);
  expect(held.pending[0].attempt).toEqual(original);
  expect(held.error).toContain('original request has been kept');
  expect(writes).toHaveLength(1);
});

it.each([
  { readVersion: '3', readChecksum: INBOX_COMPATIBILITY[1].storageChecksum },
  { readChecksum: 'wrong-reader' },
  { storageVersion: '3', storageChecksum: 'wrong-storage' },
  { storageVersion: '4', storageChecksum: 'unknown' },
])('holds unknown selected pair %j without writing or losing pending bytes', async changed => {
  const db = await database(), requests = [], writes = [];
  const attempt = prepareInboxAttempt(context, command, row);
  await apply(db, 'attempt', { id: command.mutationId, attempt });
  const state = { profile: { ...INBOX_COMPATIBILITY[0], ...changed } };
  const h = harness(db, transport(state, requests, writes));
  await expect(synchronizeGenericInbox(h.store, h.options)).rejects.toThrow();
  expect(writes).toEqual([]);
  expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt).toEqual(attempt);
  expect(requests.every(request => (request.headers['x-nstack-app-data-manifest-version'] === '2' || request.headers['x-nstack-app-data-manifest-version'] === '1' && request.method === 'GET' && request.path.endsWith('/capabilities')))).toBe(true);
});

it.each(['read-digest', 'storage-digest', 'header3'])('visibly holds incompatible frozen %s without re-encoding it', async reason => {
  const db = await database(), requests = [], writes = [];
  const attempt = prepareInboxAttempt(context, command, row);
  if (reason === 'header3') attempt.request.headers['x-nstack-app-data-manifest-version'] = '3';
  else attempt.profile = { ...attempt.profile, [reason === 'read-digest' ? 'readChecksum' : 'storageChecksum']: 'unapproved' };
  await apply(db, 'attempt', { id: command.mutationId, attempt });
  const state = { profile: INBOX_COMPATIBILITY[1] };
  const h = harness(db, transport(state, requests, writes));
  await expect(synchronizeGenericInbox(h.store, h.options)).resolves.toEqual({ ready: true });
  const held = await db.generic_inbox_state.get(context.key);
  expect(held.pending[0].attempt).toEqual(attempt);
  expect(held.error).toContain('compatibility review');
  expect(held.ready).toBe(true);
  expect(writes).toEqual([]);
});

it('sends an ordinary file command and an unrelated command under read2 on storage3', async () => {
  const db = await database(), requests = [], writes = [];
  const file = { ...vectors.vectors.find(vector => vector.name === 'file-partition').input, mutationId: 'compat-file.1' };
  await apply(db, 'queue', { command: file });
  const base = transport({ profile: INBOX_COMPATIBILITY[1] }, requests, writes);
  const h = harness(db, async request => {
    if (!request.path.includes('/tables/file_resource_view_states/')) return base(request);
    if (request.path.endsWith('/query')) return { status: 200, body: { rows: [], has_more: false } };
    writes.push(structuredClone(request));
    return { status: 200, body: { status: 'committed' } };
  });
  await synchronizeGenericInbox(h.store, h.options);
  expect(writes).toHaveLength(2);
  expect(writes.map(request => request.path).some(path => path.includes('/tables/file_resource_view_states/'))).toBe(true);
  expect(requests.every(request => !request.path.includes('/sources/'))).toBe(true);
  expect((await db.generic_inbox_state.get(context.key)).pending).toEqual([]);
  expect(INBOX_PROFILE.version).toBe('2');
});

it('keeps an incompatible frozen request visible while another approved action proceeds', async () => {
  const db = await database(), requests = [], writes = [];
  const attempt = prepareInboxAttempt(context, command, row);
  attempt.request.headers['x-nstack-app-data-manifest-version'] = '3';
  await apply(db, 'attempt', { id: command.mutationId, attempt });
  await apply(db, 'queue', { command: { ...command, mutationId: 'compat-continue.1' } });
  const h = harness(db, transport({ profile: INBOX_COMPATIBILITY[1] }, requests, writes));
  await synchronizeGenericInbox(h.store, h.options);
  const held = await db.generic_inbox_state.get(context.key);
  expect(held.ready).toBe(true);
  expect(held.pending.map(op => op.id)).toEqual([command.mutationId]);
  expect(held.pending[0].attempt).toEqual(attempt);
  expect(held.error).toContain('compatibility review');
  expect(writes).toHaveLength(1);
  expect(JSON.parse(writes[0].body).client_mutation_id).toBe('compat-continue.1');
});

const five = { ...INBOX_COMPATIBILITY[0], storageVersion: '5', storageChecksum: chief.manifest_sha256 };
const successor = { ...five, storageVersion: 'unnumbered', storageChecksum: checksum(channelRoutinesDeclaration(chief.manifest)) };
const compatibility = [...INBOX_COMPATIBILITY, five, successor];
const retryEdges = [[INBOX_COMPATIBILITY[0], five], [five, successor]];

it.each(retryEdges)('retries reviewed read2 from $storageVersion after disconnect and restart', async (from, to) => {
  const db = await database(), writes = [];
  const state = { profile: from, loseReply: true };
  const send = transport(state, [], writes);
  const run = edges => {
    const h = harness(db, send);
    return synchronizeGenericInbox(h.store, { ...h.options, compatibility, retryEdges: edges });
  };
  await expect(run(retryEdges)).rejects.toThrow('Response lost');
  const pending = async () => (await db.generic_inbox_state.get(context.key)).pending;
  const original = await pending();
  db.close();
  await db.open();
  state.profile = to;
  await run([]);
  expect(await pending()).toEqual(original);
  expect(writes).toHaveLength(1);
  await run(retryEdges);
  expect(writes).toEqual([original[0].attempt.request, original[0].attempt.request]);
  expect(await pending()).toEqual([]);
});

it('rejects a different allowed storage after discovery and a stale workspace response', async () => {
  const db = await database(), requests = [];
  const state = { profile: five };
  const send = transport(state, requests, []);
  const h = harness(db, async request => {
    const result = await send(request);
    state.profile = successor;
    return result;
  });
  await expect(synchronizeGenericInbox(h.store, { ...h.options, compatibility })).rejects.toThrow('inbox_profile_mismatch');
  expect(requests).toHaveLength(2);
  h.options.transport = async request => {
    const result = await send(request);
    h.store.testContext = { ...context, workspaceId: crypto.randomUUID() };
    return result;
  };
  await expect(synchronizeGenericInbox(h.store, { ...h.options, compatibility })).rejects.toMatchObject({ name: 'AbortError' });
  expect(requests).toHaveLength(3);
  expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt).toBeNull();
});

it.each(['baseUrl', 'actorId', 'workspaceId', 'appNpub', 'method', 'path', 'body', 'id', 'header'])(
  'retains mismatched frozen %s without writing on reconnect', async field => {
    const db = await database(), writes = [];
    const attempt = prepareInboxAttempt({ ...context, readProfile: five }, command, row);
    if (field === 'header') attempt.request.headers['x-nstack-app-data-manifest-version'] = '5';
    else if (field === 'id') attempt.id = 'replaced';
    else if (field in attempt.request) attempt.request[field] += ' ';
    await apply(db, 'attempt', { id: command.mutationId, attempt });
    const h = harness(db, transport({ profile: successor }, [], writes));
    if (['baseUrl', 'actorId', 'workspaceId', 'appNpub'].includes(field))
      h.store.testContext = { ...context, [field]: { workspaceId: crypto.randomUUID(), appNpub: 'npub1ace' }[field] ?? 'other' };
    await synchronizeGenericInbox(h.store, { ...h.options, compatibility, retryEdges });
    expect(writes).toEqual([]);
    expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt).toEqual(attempt);
  });

it.each(['unsafe_read_profile', 'mutation_id_reused'])('never rebases a %s rejection', async code => {
  const db = await database(), requests = [];
  const attempt = prepareInboxAttempt({ ...context, readProfile: five }, command, row);
  await apply(db, 'attempt', { id: command.mutationId, attempt });
  const send = transport({ profile: successor }, requests, []);
  const h = harness(db, async request => request.method === 'PATCH'
    ? { status: 409, body: { code, conflict: true } } : send(request));
  await expect(synchronizeGenericInbox(h.store, { ...h.options, compatibility, retryEdges })).rejects.toThrow(code);
  expect(requests).toHaveLength(3);
  expect((await db.generic_inbox_state.get(context.key)).pending[0]).toMatchObject({ attempt, rebases: 0 });
});

it.each(['id', 'workspace_id', 'scope_id', 'channel_id'])('holds a changed source %s before retry', async field => {
  const db = await database(), writes = [];
  const attempt = prepareInboxAttempt({ ...context, readProfile: five }, command, row);
  await apply(db, 'attempt', { id: command.mutationId, attempt });
  const h = harness(db, transport({ profile: successor }, [], writes));
  const readSource = async () => ({ ...await h.options.readSource(), [field]: crypto.randomUUID() });
  await synchronizeGenericInbox(h.store, { ...h.options, compatibility, retryEdges, readSource });
  expect(writes).toEqual([]);
  expect((await db.generic_inbox_state.get(context.key)).pending[0].attempt).toEqual(attempt);
});
