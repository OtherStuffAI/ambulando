import { beforeEach, describe, expect, it, vi } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import fixture from './fixtures/flightdeck-record-delta-v1.json';

// Record-sync device checkpoints in an encrypted workspace, end to end through
// the real src/api.js and the real request gate. Only the network transport and
// the NIP-98 signer are replaced, so a refused request would never reach them.
const net = vi.hoisted(() => ({ fetch: null, sign: null }));

vi.mock('../src/tower-transport.js', () => ({
  towerFetch: (...args) => net.fetch(...args),
  nativeTowerFetch: vi.fn(),
  resolveTowerSigningUrl: (value) => String(value),
  getTowerTransport: () => ({ mode: 'public' }),
  normalizeTowerConnectionResponse: (value) => value,
}));

vi.mock('../src/auth/nostr.js', async (importOriginal) => ({
  ...(await importOriginal()),
  createNip98AuthHeader: (...args) => net.sign(...args),
  createNip98AuthHeaderForSecret: (...args) => net.sign(...args),
}));

const api = await import('../src/api.js');
const { setActiveSessionNpub } = await import('../src/crypto/group-keys.js');
const { assertE1RequestAllowed, configureE1RequestGate, resetE1RequestGateForTests, E1_RECORD_SYNC_FAMILIES } = await import('../src/e1/request-gate.js');
const { makeCustodyStore } = await import('./helpers/e1-custody.js');
const { openWorkspaceDb } = await import('../src/db.js');
const { hydrateTowerPgSyncBundle, resolveTowerPgWorkspaceContext } = await import('../src/pg-read-hydrator.js');
const { recordDeltaCursorKey, PG_RECORD_DELTA_FAMILIES } = await import('../src/pg-record-delta.js');
const { syncDeviceRecords } = await import('../src/pg-device-checkpoints.js');
const { hydrateFeedReader, feedReaderAllowed } = await import('../src/feed/tower.js');
const { resetE1ExpectationCacheForTests } = await import('../src/e1/workspace-mode.js');

const BASE = 'https://tower.example';
const WS = fixture.one_message_delta.changes[0].workspace_id;
const CANARY = 'CANARY-recordsync-9b1f-never-sent';
const PG = `${BASE}/api/v4/flightdeck-pg/workspaces/${WS}`;

let me;
let keys;
let store;

function okJson(payload) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

const sent = () => net.fetch.mock.calls.map(([url, init]) => ({ method: init?.method || 'GET', path: new URL(String(url)).pathname, query: new URL(String(url)).search, body: init?.body }));

async function refused(request) {
  await expect(assertE1RequestAllowed({ sessionNpub: me.npub, ...request })).rejects.toMatchObject({ preserveDraft: true });
}

/** Minimal Tower double for the v2 checkpoint protocol with UUID cursors, as Tower issues them. */
function towerDouble() {
  const clients = new Map();
  return vi.fn(async (url, init = {}) => {
    const { pathname } = new URL(String(url));
    const method = init.method || 'GET';
    const clientMatch = /\/record-sync\/clients\/([^/]+)(\/ack)?$/.exec(pathname);
    if (clientMatch && method === 'POST' && !clientMatch[2]) {
      const id = clientMatch[1];
      if (!clients.has(id)) clients.set(id, { initial: crypto.randomUUID(), cursor: null, revision: 0, issued: new Set(), pages: 0 });
      const c = clients.get(id);
      c.issued.add(c.initial);
      return okJson({ protocol_version: 2, client_id: id, authority_epoch: 'epoch', initial_cursor: c.initial, checkpoint_cursor: c.cursor, checkpoint_revision: String(c.revision) });
    }
    if (clientMatch && clientMatch[2] && method === 'POST') {
      const id = clientMatch[1];
      const c = clients.get(id);
      const body = JSON.parse(init.body);
      if (c.cursor !== body.cursor) { c.cursor = body.cursor; c.revision += 1; }
      return okJson({ protocol_version: 2, client_id: id, authority_epoch: 'epoch', initial_cursor: c.initial, checkpoint_cursor: c.cursor, checkpoint_revision: String(c.revision) });
    }
    if (pathname.endsWith('/record-sync') && method === 'GET') {
      const params = new URL(String(url)).searchParams;
      const c = clients.get(params.get('client_id'));
      const next = crypto.randomUUID();
      c.issued.add(next);
      const first = c.pages === 0;
      c.pages += 1;
      return okJson({ ...(first ? fixture.canonical_upserts : fixture.one_message_delta), protocol_version: 2, client_id: params.get('client_id'),
        checkpoint_revision: String(c.revision), mode: first ? 'snapshot' : 'delta', changes: [],
        snapshot_id: first ? `snapshot:${params.get('client_id')}` : null, snapshot_complete: first,
        partitions_complete: fixture.canonical_upserts.families, has_more: first, next_cursor: next });
    }
    throw new Error(`unexpected ${method} ${pathname}`);
  });
}

beforeEach(async () => {
  resetE1RequestGateForTests();
  resetE1ExpectationCacheForTests();
  api.setBaseUrl(BASE);
  const pubkey = getPublicKey(generateSecretKey());
  me = { pubkeyHex: pubkey, npub: nip19.npubEncode(pubkey) };
  setActiveSessionNpub(me.npub);
  net.sign = vi.fn(async () => 'Nostr signed');
  net.fetch = vi.fn(async () => okJson({}));
  keys = makeCustodyStore();
  await keys.unlock(pubkey);
  const { getE1KeyStore } = await import('../src/e1/gate.js');
  Object.assign(getE1KeyStore(), keys);
  // This identity expects WS to be encrypted (local pin): every untyped write is refused.
  await keys.markEncryptedExpected(pubkey, WS, 'local_pin');
  store = { workspaceDbKey: `e1-recordsync-${crypto.randomUUID()}`, backendUrl: BASE, session: { npub: me.npub },
    currentWorkspace: { workspaceId: WS, workspaceOwnerNpub: me.npub, pgBackendMode: true, directHttpsUrl: BASE, capabilities: ['pg_workspace_sync'] } };
  configureE1RequestGate({
    activeContext: () => ({ workspaceId: WS, sessionNpub: me.npub, workspace: store.currentWorkspace }),
    contextFor: (id) => (id === WS ? { workspaceId: WS, sessionNpub: me.npub, workspace: store.currentWorkspace } : null),
  });
});

describe('record-sync device checkpoints through the real gate in an encrypted workspace', () => {
  it('a fresh device registers, reads a page and acknowledges through the real client (the M1 stall)', async () => {
    net.fetch = towerDouble();
    const db = openWorkspaceDb(store.workspaceDbKey);
    await db.open();
    const context = resolveTowerPgWorkspaceContext(store);
    const cursorKey = recordDeltaCursorKey(store);
    await syncDeviceRecords({
      context, cursorKey, options: {},
      readState: async (key) => (await db.sync_state.get(key))?.value,
      materialize: (bundle) => hydrateTowerPgSyncBundle(store, bundle, { migrateLegacyAutopilotLaunchers: async () => {} }),
      readPage: api.getTowerPgRecordSync,
      client: api.towerPgRecordClient,
      assertCurrent: () => {},
    });
    const calls = sent();
    const shapes = calls.map((call) => `${call.method} ${call.path.replace(/[0-9a-f-]{36}/g, ':id')}`);
    expect(shapes[0]).toBe('POST /api/v4/flightdeck-pg/workspaces/:id/record-sync/clients/:id');
    expect(calls[0].body).toBe('');
    expect(shapes).toContain('GET /api/v4/flightdeck-pg/workspaces/:id/record-sync');
    const acks = calls.filter((call) => call.path.endsWith('/ack'));
    expect(acks.length).toBeGreaterThanOrEqual(1);
    for (const ackCall of acks) expect(Object.keys(JSON.parse(ackCall.body)).sort()).toEqual(['cursor', 'expected_revision']);
    expect(new Set(shapes)).toEqual(new Set([
      'POST /api/v4/flightdeck-pg/workspaces/:id/record-sync/clients/:id',
      'GET /api/v4/flightdeck-pg/workspaces/:id/record-sync',
      'POST /api/v4/flightdeck-pg/workspaces/:id/record-sync/clients/:id/ack',
    ]));
    expect((await db.sync_state.get(cursorKey))?.value?.device?.registered).toBe(true);
    db.close();
  });

  it('retire, cache adoption (start, inventory, repaired) and selective repair pass through the real API helpers', async () => {
    const clientId = crypto.randomUUID();
    const row = { family: 'message', id: crypto.randomUUID(), state: 'active', version: '3' };
    net.fetch = vi.fn(async () => okJson({}));
    await api.towerPgRecordClient(WS, clientId, { operation: 'retire', baseUrl: BASE });
    await api.towerPgRecordClient(WS, clientId, { operation: 'ack', cursor: crypto.randomUUID(), expectedRevision: '2',
      largeRecordReceipts: [{ manifest_id: crypto.randomUUID(), sha256: 'a'.repeat(64) }], baseUrl: BASE });
    await api.postTowerPgRecordAdoption(WS, clientId, { request_id: crypto.randomUUID(), manifest_cursor: crypto.randomUUID(), expected_checkpoint_revision: '0' }, { baseUrl: BASE });
    await api.postTowerPgRecordAdoption(WS, clientId, { cursor: crypto.randomUUID(), inventory: [row, { family: 'task', id: crypto.randomUUID(), state: 'missing' }] }, { baseUrl: BASE });
    await api.postTowerPgRecordAdoption(WS, clientId, { cursor: crypto.randomUUID(), repaired: [row] }, { baseUrl: BASE });
    await api.postTowerPgRecordRepair(WS, [{ family: 'task_assignment', id: `${crypto.randomUUID()}:${crypto.randomUUID()}`, version: '1' },
      { family: 'resource_view_state', id: `${crypto.randomUUID()}:thread:${crypto.randomUUID()}` }], { baseUrl: BASE });
    expect(sent().map((call) => call.method)).toEqual(['DELETE', 'POST', 'POST', 'POST', 'POST', 'POST']);
  });

  it('refuses free text, extra fields, non-empty raw bodies and malformed values before signing', async () => {
    const client = `${PG}/record-sync/clients/${crypto.randomUUID()}?protocol_version=2`;
    const ack = `${PG}/record-sync/clients/${crypto.randomUUID()}/ack?protocol_version=2`;
    const adoption = `${PG}/record-sync/clients/${crypto.randomUUID()}/adoption?protocol_version=2`;
    const repair = `${PG}/record-sync/repair`;
    const goodAck = { cursor: crypto.randomUUID(), expected_revision: '1' };
    await refused({ url: client, method: 'POST', body: CANARY });
    await refused({ url: client, method: 'POST', body: '{}' });
    await refused({ url: client, method: 'POST', body: { note: CANARY } });
    await refused({ url: `${PG}/record-sync/clients/00000000-0000-0000-0000-000000000000?protocol_version=2`, method: 'POST', body: '' });
    await refused({ url: `${PG}/record-sync/clients/my-device?protocol_version=2`, method: 'POST', body: '' });
    await refused({ url: ack, method: 'POST', body: { ...goodAck, note: CANARY } });
    await refused({ url: ack, method: 'POST', body: { ...goodAck, cursor: CANARY } });
    await refused({ url: ack, method: 'POST', body: { ...goodAck, expected_revision: 1 } });
    await refused({ url: ack, method: 'POST', body: { ...goodAck, expected_revision: '01' } });
    await refused({ url: ack, method: 'POST', body: { ...goodAck, large_record_receipts: [{ manifest_id: crypto.randomUUID(), sha256: 'a'.repeat(64), label: CANARY }] } });
    await refused({ url: adoption, method: 'POST', body: { request_id: crypto.randomUUID(), manifest_cursor: crypto.randomUUID(), expected_checkpoint_revision: '0', cursor: crypto.randomUUID() } });
    await refused({ url: adoption, method: 'POST', body: { cursor: crypto.randomUUID(), inventory: [{ family: CANARY, id: crypto.randomUUID(), state: 'missing' }] } });
    await refused({ url: adoption, method: 'POST', body: { cursor: crypto.randomUUID(), inventory: [{ family: 'message', id: CANARY, state: 'missing' }] } });
    await refused({ url: adoption, method: 'POST', body: { cursor: crypto.randomUUID(), inventory: [{ family: 'message', id: crypto.randomUUID(), state: 'missing', version: '1' }] } });
    await refused({ url: adoption, method: 'POST', body: { cursor: crypto.randomUUID(), repaired: [{ family: 'message', id: crypto.randomUUID(), state: 'missing', version: '1' }] } });
    await refused({ url: repair, method: 'POST', body: { records: [] } });
    await refused({ url: repair, method: 'POST', body: { records: [{ family: 'message', id: crypto.randomUUID(), title: CANARY }] } });
    await refused({ url: repair, method: 'POST', body: { records: Array.from({ length: 201 }, () => ({ family: 'message', id: crypto.randomUUID() })) } });
    await refused({ url: repair, method: 'POST', body: { records: [{ family: 'message', id: `${crypto.randomUUID()}:secret:${crypto.randomUUID()}` }] } });
    // A raw string that is not the canonical form of the validated body never passes.
    await refused({ url: ack, method: 'POST', body: `{"note":"${CANARY}",${JSON.stringify(goodAck).slice(1)}` });
    expect(net.fetch).not.toHaveBeenCalled();
    expect(net.sign).not.toHaveBeenCalled();
  });

  it('record page reads with the negotiated extensions are typed; other values are refused', async () => {
    const clientId = crypto.randomUUID();
    const page = (extra) => `${PG}/record-sync?protocol_version=2&limit=200&client_id=${clientId}&cursor=${crypto.randomUUID()}${extra}`;
    await expect(assertE1RequestAllowed({ url: page('&extension=bounded_snapshot_v1&large_records=chunked_v1'), method: 'GET', sessionNpub: me.npub })).resolves.toBeUndefined();
    await expect(assertE1RequestAllowed({ url: `${PG}/record-sync/repair-manifest?limit=200&family=message&task_id=${crypto.randomUUID()}`, method: 'GET', sessionNpub: me.npub })).resolves.toBeUndefined();
    await expect(assertE1RequestAllowed({ url: `${PG}/record-sync/priority?limit=200&document_id=${crypto.randomUUID()}`, method: 'GET', sessionNpub: me.npub })).resolves.toBeUndefined();
    await refused({ url: page('&large_records=everything'), method: 'GET' });
    await refused({ url: page(`&extension=${encodeURIComponent(CANARY.toLowerCase())}`), method: 'GET' });
  });

  it('the gate family enum is Tower\'s record family list and covers every client family (thread_pin is the client alias of personal_pin)', () => {
    expect(E1_RECORD_SYNC_FAMILIES).toHaveLength(23);
    const clientFamilies = PG_RECORD_DELTA_FAMILIES.filter((family) => family !== 'thread_pin');
    expect(clientFamilies.every((family) => E1_RECORD_SYNC_FAMILIES.includes(family))).toBe(true);
    expect(E1_RECORD_SYNC_FAMILIES).toContain('personal_pin');
    expect(E1_RECORD_SYNC_FAMILIES).not.toContain('thread_pin');
  });
});

describe('feeds are an unqualified family in encrypted workspaces', () => {
  it('loads nothing and reports no failure in an encrypted workspace; a standard workspace still loads', async () => {
    const request = vi.fn(async () => ({ subscriptions: [], next_cursor: null }));
    expect(await feedReaderAllowed(store)).toBe(false);
    expect(await hydrateFeedReader(store, { request })).toEqual({ subscriptions: 0, unavailable: 'encrypted_workspace' });
    expect(request).not.toHaveBeenCalled();
    expect(net.fetch).not.toHaveBeenCalled();
    // Unknown (no capability statement) fails closed as well.
    const unknown = { ...store, currentWorkspace: { ...store.currentWorkspace, workspaceId: crypto.randomUUID(), capabilities: undefined } };
    expect(await feedReaderAllowed(unknown)).toBe(false);
    // A positively standard workspace keeps feeds.
    const standard = { ...store, currentWorkspace: { ...store.currentWorkspace, workspaceId: crypto.randomUUID(), capabilities: ['pg_workspace_sync'] } };
    expect(await feedReaderAllowed(standard)).toBe(true);
  });
});
