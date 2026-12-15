const { test, expect } = require('playwright/test');
const { build } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
const vectors = require('../fixtures/app-data/inbox-commands.v1.json');
const { serveBuiltFlightDeck } = require('./fixtures/serve-built-flightdeck.cjs');
const root = path.resolve(__dirname, '../..');
const command = vectors.vectors.find(vector => vector.name === 'dismiss-preserves-read-and-override').input;
const file = { ...vectors.vectors.find(vector => vector.name === 'file-partition').input, mutationId: 'browser-file.1' };
const appNpub = 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5';
let bundle;
test.use({ serviceWorkers: 'block' });
test.beforeAll(async () => {
  bundle = await build({ bundle: true, write: false, format: 'esm', logLevel: 'silent', loader: { '.html': 'text' },
    define: { __FLIGHT_DECK_PG_APP_NPUB__: JSON.stringify(appNpub) },
    stdin: { resolveDir: root, contents: `
      import Dexie from 'dexie';
      import legacyManifest from './src/app-data/generated/ambulando-app-data.release.v5.2.json';
      import {synchronizeGenericInbox} from './src/app-data/inbox-sync.js';
      import {applyGenericInboxOperation,genericInboxContext} from './src/app-data/inbox-store.js';
      import {INBOX_COMPATIBILITY,prepareInboxAttempt} from './src/app-data/inbox-protocol.js';
      window.__compatModules={legacyManifest,Dexie,synchronizeGenericInbox,applyGenericInboxOperation,genericInboxContext,INBOX_COMPATIBILITY,prepareInboxAttempt};` } });
});
async function load(page) {
  await page.route('**/*', route => serveBuiltFlightDeck(route));
  await page.goto('/');
  await page.waitForFunction(() => window.Alpine?.store('chat'));
  await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
  await page.waitForFunction(() => window.__compatModules);
  const version = await page.evaluate(() => fetch('/version.json').then(response => response.json()));
  expect(version.buildNumber).toBe(JSON.parse(fs.readFileSync(path.join(root, 'dist/version.json'))).buildNumber);
}
async function fixture(page, name) {
  await page.evaluate(async ({ command, file, appNpub, name }) => {
    const m = window.__compatModules;
    const db = new m.Dexie(name);
    db.version(1).stores({ generic_inbox_rows: '&key, context', generic_inbox_state: '&key' });
    await db.open();
    const store = { session: { npub: 'npub1compatviewer' }, _workspaceSelectionGeneration: 1, workspaceDbKey: 'synthetic',
      currentWorkspace: { workspaceId: '2e5caefd-dd65-45d2-b747-ee874e8e5fc9', appNpub, directHttpsUrl: location.origin,
        pgMe: { actor: { actor_id: 'actor', npub: 'npub1compatviewer' } } }, buildTowerPgMaterializationStoreSnapshot: () => ({}) };
    const context = m.genericInboxContext(store);
    const apply = (action, fields = {}) => m.applyGenericInboxOperation({ context, action, ...fields }, db);
    const service = { disposed: false, readAbortController: new AbortController(), coalesce: (_key, run) => run(),
      materialize: (_family, input) => m.applyGenericInboxOperation(input.generic_inbox_operation, db) };
    store.getTowerSyncService = () => service;
    const row = { ...command.existing, workspace_id: context.workspaceId, created_by_actor_id: context.actorId };
    const f = { db, store, context, apply, command, file, row, profile: 0, requests: [], writes: [], loseReply: false };
    const transport = async request => {
      f.requests.push(structuredClone(request));
      if (request.path.endsWith('/capabilities')) {
        const pair = (f.compatibility ?? m.INBOX_COMPATIBILITY)[f.profile];
        const discovery = request.headers['x-nstack-app-data-manifest-version'] === '1';
        return { status: 200, body: { contract: 'app-data-v5', features: ['manifest_read_profiles_v1'], app_slug: 'ambulando', ready: true,
          manifest_version: discovery ? '1' : pair.readVersion, manifest_sha256: discovery ? m.legacyManifest.checksum : pair.readChecksum,
          storage_manifest_version: pair.storageVersion, storage_manifest_sha256: pair.storageChecksum,
          read_profile: { selection: 'x-nstack-app-data-manifest-version', version: discovery ? '1' : pair.readVersion, verified: true },
          tables: ['resource_view_states', 'file_resource_view_states'].map(name => ({ name, key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: true } })), ...f.badCaps } };
      }
      if (request.path.endsWith('/sync')) return { status: 200, body: { rows: [], cursor: 'browser-cursor', has_more: false } };
      if (request.path.endsWith('/file_resource_view_states/query')) return { status: 200, body: { rows: [], has_more: false } };
      if (request.path.endsWith('/query')) return { status: 200, body: { rows: [row], has_more: false } };
      if (request.path.includes('/tables/resource_view_states/rows/') || request.path.includes('/tables/file_resource_view_states/rows/')) {
        f.writes.push(structuredClone(request));
        if (f.loseReply) { f.loseReply = false; throw new Error('Response lost after commit'); }
        return { status: 200, body: { status: 'committed', replayed: true } };
      }
      throw new Error(`Unexpected fixture request ${request.path}`);
    };
    f.seed = async () => { await apply('sync', { rows: [], cursor: 'old-cursor' }); await apply('queue', { command }); };
    f.run = () => m.synchronizeGenericInbox(store, { db, transport, compatibility: f.compatibility, retryEdges: f.retryEdges,
      readSource: async (_ctx, source) => ({ id: source.resourceId, scope_id: source.scopeId, channel_id: source.channelId, activity_version: source.activityVersion }) });
    f.state = () => db.generic_inbox_state.get(context.key);
    window.__compatFixture = f;
  }, { command, file, appNpub, name });
}
test.afterEach(async ({ page }) => { await page.evaluate(() => window.__compatFixture?.db.delete()).catch(() => {}); });

// Built candidate UI plus production owner/protocol code and native browser
// IndexedDB. Transport/authority ports are synthetic; no live NStack requests.
for (const profile of [0, 1]) test(`immutable read2 commands work on storage${profile + 2}`, async ({ page }) => {
  await load(page); await fixture(page, `compat-native-${profile}`);
  const result = await page.evaluate(async profile => {
    const f = window.__compatFixture; f.profile = profile;
    await f.seed(); await f.run();
    return { writes: f.writes.length, headers: f.requests.map(request => request.headers['x-nstack-app-data-manifest-version']), pending: (await f.state()).pending.length };
  }, profile);
  expect(result.writes).toBe(1); expect(result.pending).toBe(0);
  expect(result.headers.every(version => version === '1' || version === '2')).toBe(true); expect(result.headers.filter(version => version === '2').length).toBeGreaterThan(0);
});

test('legacy and frozen uncertain read2 requests survive real reload and storage3 unchanged', async ({ page }) => {
  for (const legacy of [false, true]) {
    await load(page); await fixture(page, `compat-reload-${legacy}`);
    const original = await page.evaluate(async legacy => {
      const f = window.__compatFixture, m = window.__compatModules;
      await f.seed();
      const attempt = m.prepareInboxAttempt(f.context, f.command, f.row);
      if (legacy) for (const key of ['profile', 'scope', 'requestDigest', 'id']) delete attempt[key];
      await f.apply('attempt', { id: f.command.mutationId, attempt });
      f.loseReply = true;
      try { await f.run(); } catch (error) { if (!error.message.includes('Response lost')) throw error; }
      return (await f.state()).pending[0].attempt;
    }, legacy);
    await page.reload(); await page.waitForFunction(() => window.Alpine?.store('chat'));
    await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
    await page.waitForFunction(() => window.__compatModules);
    await fixture(page, `compat-reload-${legacy}`);
    const result = await page.evaluate(async () => {
      const f = window.__compatFixture; f.profile = 1;
      const before = (await f.state()).pending[0].attempt;
      await f.run();
      return { before, writes: f.writes, pending: (await f.state()).pending };
    });
    expect(result.before).toEqual(original); expect(result.writes).toEqual([original.request]); expect(result.pending).toEqual([]);
    await page.evaluate(() => window.__compatFixture.db.delete());
  }
});

test('unknown storage, read3 and frozen header3 retain pending bytes and never write', async ({ page }) => {
  await load(page);
  for (const kind of ['storage', 'read3', 'header3']) {
    await fixture(page, `compat-refused-${kind}`);
    const result = await page.evaluate(async kind => {
      const f = window.__compatFixture, m = window.__compatModules;
      f.profile = 1; await f.seed();
      const attempt = m.prepareInboxAttempt(f.context, f.command, f.row);
      if (kind === 'header3') attempt.request.headers['x-nstack-app-data-manifest-version'] = '3';
      else f.badCaps = kind === 'storage' ? { storage_manifest_sha256: 'unknown' } : { manifest_version: '3', read_profile: { version: '3', verified: true } };
      await f.apply('attempt', { id: f.command.mutationId, attempt });
      let error; try { await f.run(); } catch (failure) { error = failure.message; }
      return { error: error || (await f.state()).error, original: attempt, kept: (await f.state()).pending[0].attempt, writes: f.writes };
    }, kind);
    expect(result.error).toBeTruthy(); expect(result.kept).toEqual(result.original); expect(result.writes).toEqual([]);
    await page.evaluate(() => window.__compatFixture.db.delete());
  }
});

test('an ordinary file command and an unrelated read2 command both send on storage3', async ({ page }) => {
  await load(page); await fixture(page, 'compat-native-files');
  const result = await page.evaluate(async () => {
    const f = window.__compatFixture; f.profile = 1;
    await f.seed(); await f.apply('queue', { command: f.file }); await f.run();
    return { writes: f.writes.length, sourceCalls: f.requests.filter(request => request.path.includes('/sources/')).length, pending: (await f.state()).pending.map(op => op.id) };
  });
  expect(result).toEqual({ writes: 2, sourceCalls: 0, pending: [] });
});

test('read2 survives a lost reply on five and a reload into the reviewed successor', async ({ page }) => {
  const checksum = require('../fixtures/routines-channel/shipped-5.json').manifest_sha256;
  const name = 'compat-five-successor';
  await load(page);
  await fixture(page, name);
  const original = await page.evaluate(async storageChecksum => {
    const f = window.__compatFixture;
    f.compatibility = [{ ...window.__compatModules.INBOX_COMPATIBILITY[0], storageVersion: '5', storageChecksum }];
    await f.seed();
    f.loseReply = true;
    try { await f.run(); } catch (error) { if (!error.message.includes('Response lost')) throw error; }
    return { pair: f.compatibility[0], writes: f.writes };
  }, checksum);
  expect(original.writes).toHaveLength(1);
  await page.reload();
  await page.addScriptTag({ type: 'module', content: bundle.outputFiles[0].text });
  await page.waitForFunction(() => window.__compatModules);
  await fixture(page, name);
  const result = await page.evaluate(async five => {
    const f = window.__compatFixture;
    const draft = { ...five, storageVersion: 'unnumbered', storageChecksum: 'e3aa91d3a329a512e8240c557cd47c77988cb6134f01a5e99b45e809f2b890db' };
    f.compatibility = [five, draft];
    f.profile = 1;
    await f.run();
    const held = (await f.state()).pending.length;
    f.retryEdges = [[five, draft]];
    await f.run();
    return { held, writes: f.writes, pending: (await f.state()).pending };
  }, original.pair);
  expect(result).toEqual({ held: 1, writes: original.writes, pending: [] });
  await page.evaluate(() => window.__compatFixture.db.delete());
});
