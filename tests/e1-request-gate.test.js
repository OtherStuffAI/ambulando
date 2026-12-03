import { beforeEach, describe, expect, it, vi } from 'vitest';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import fixture from '../src/e1/vendor/workspace-e1-fixture-subset.json';

// The real src/api.js runs end to end; only the network transport and the
// NIP-98 signer are replaced so the test can observe what would leave the
// browser. A refused request must never reach either.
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
const { configureE1RequestGate, resetE1RequestGateForTests, wireE1RequestGateToStore } = await import('../src/e1/request-gate.js');
const { makeCustodyStore, makeCustodyWithWorkspace } = await import('./helpers/e1-custody.js');
const { buildE1MessageCommand, e1MessageRequestBody, writeE1Document } = await import('../src/e1/pg-writes.js');
const { e1RequestEnvelope, sealE1Write } = await import('../src/e1/content.js');
const { openWorkspaceDb } = await import('../src/db.js');
const { TaskTreeRuntime } = await import('../src/canvas/task-tree-runtime.js');

const C = fixture.constants;
const WS = C.workspace_uuid;
const SCOPE = C.scope_uuid;
const CHANNEL = C.channel_uuid;
const CANARY = 'CANARY-gate-4f2c-never-on-the-wire';
const BASE = 'https://tower.example';
const LEGACY_CAPS = ['pg_chat', 'pg_workspace_sync'];
const E1_ENCRYPTED = { capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], pgDescriptor: { e1: { mode: 'encrypted_active' } } };

function makeSigner() {
  const secret = generateSecretKey();
  const pubkeyHex = getPublicKey(secret);
  return { pubkeyHex, npub: nip19.npubEncode(pubkeyHex), signEvent: async (template) => finalizeEvent(template, secret) };
}

let counter = 0;
let me;
let keys;

function storeFor(workspace) {
  return {
    backendUrl: BASE,
    session: { npub: me.npub },
    currentWorkspace: { workspaceId: WS, workspaceKey: 'ws-key', directHttpsUrl: BASE, pgBackendMode: true, ...workspace },
    knownWorkspaces: [],
  };
}

const sentText = () => JSON.stringify(net.fetch.mock.calls.map(([url, init]) => [String(url), init?.method, typeof init?.body === 'string' ? init.body : init?.body ? new TextDecoder().decode(init.body) : null]));
const signedText = () => JSON.stringify(net.sign.mock.calls);

function okResponse(payload = {}) {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

// One canary per write entrypoint family that bypassed the old per-adapter gates.
const ENTRYPOINTS = Object.freeze([
  ['agent invocation prompt', () => api.createTowerPgInvocation(WS, { prompt: CANARY, channel_id: CHANNEL }, { baseUrl: BASE })],
  ['plaintext channel message', () => api.createTowerPgChannelMessage(WS, CHANNEL, { body: CANARY, create_thread: true }, { baseUrl: BASE })],
  ['plaintext task create', () => api.createTowerPgChannelTask(WS, CHANNEL, { title: CANARY }, { baseUrl: BASE })],
  ['plaintext task patch', () => api.updateTowerPgTask(WS, crypto.randomUUID(), { title: CANARY }, { baseUrl: BASE })],
  ['plaintext doc create', () => api.createTowerPgChannelDoc(WS, CHANNEL, { title: CANARY, summary: CANARY }, { baseUrl: BASE })],
  ['workroom create', () => api.createTowerPgWorkroom(WS, { title: CANARY }, { baseUrl: BASE })],
  ['context tree write', () => api.requestTowerPgContext(WS, SCOPE, '', { method: 'POST', body: { title: CANARY }, baseUrl: BASE })],
  ['workspace storage prepare (file names)', () => api.prepareTowerPgStorageObject(WS, { file_name: `${CANARY}.txt`, content_type: 'text/plain', size_bytes: 12 }, { baseUrl: BASE })],
  ['legacy storage prepare', () => api.prepareStorageObject({ file_name: `${CANARY}.png`, content_type: 'image/png', size_bytes: 12 })],
  ['direct storage upload (attachments/artefacts/canvas/napplets/audio)', () => api.uploadStorageObject({ object_id: 'o-1', upload_url: 'https://s3.example/put/o-1' }, new TextEncoder().encode(CANARY), 'text/plain')],
  ['storage complete', () => api.completeStorageObject('o-1', { size_bytes: 12, file_name: CANARY })],
  ['audio note', () => api.createTowerPgChannelAudioNote(WS, CHANNEL, { title: CANARY }, { baseUrl: BASE })],
  ['file record', () => api.createTowerPgChannelFile(WS, CHANNEL, { title: CANARY }, { baseUrl: BASE })],
  ['doc comment', () => api.createTowerPgDocComment(WS, crypto.randomUUID(), { body: CANARY }, { baseUrl: BASE })],
  ['thread title', () => api.updateTowerPgThread(WS, crypto.randomUUID(), { title: CANARY }, { baseUrl: BASE })],
  ['personal napplet', () => api.createTowerPgPersonalWapp(WS, { title: CANARY }, { baseUrl: BASE })],
  ['daily note', () => api.upsertTowerPgDailyNote(WS, { body: CANARY }, { baseUrl: BASE })],
  ['reaction', () => api.createTowerPgReaction(WS, { emoji: CANARY }, { baseUrl: BASE })],
  ['server search query', () => api.searchTowerPgWorkspace(WS, { query: CANARY, baseUrl: BASE })],
]);

async function expectNothingLeft(run) {
  await expect(run()).rejects.toMatchObject({ preserveDraft: true });
  expect(net.fetch).not.toHaveBeenCalled();
  expect(net.sign).not.toHaveBeenCalled();
}

beforeEach(async () => {
  resetE1RequestGateForTests();
  api.setBaseUrl(BASE);
  me = makeSigner();
  setActiveSessionNpub(me.npub);
  net.fetch = vi.fn(async () => okResponse({}));
  net.sign = vi.fn(async () => 'Nostr signed');
  keys = makeCustodyStore({ dbName: `e1-request-gate-${Date.now()}-${counter++}` });
  const { getE1KeyStore } = await import('../src/e1/gate.js');
  // Route the shared custody singleton to this test's isolated store.
  Object.assign(getE1KeyStore(), keys);
});

describe('central E1 request gate: unknown or encrypted workspaces send nothing outside qualified routes', () => {
  for (const [state, setup] of [
    ['locally expected encrypted (pin/observed)', async () => { await keys.markEncryptedExpected(me.pubkeyHex, WS, 'explicit_pin'); return storeFor({ capabilities: LEGACY_CAPS }); }],
    ['fresh IndexedDB, server advertises encrypted', async () => storeFor(E1_ENCRYPTED)],
    ['unknown (no capability statement)', async () => storeFor({})],
    ['unknown (E1 server without a mode)', async () => storeFor({ capabilities: ['pg_workspace_sync', 'workspace_e1_v1'] })],
  ]) {
    for (const [name, run] of ENTRYPOINTS) {
      it(`${state}: ${name} is refused before signing or transmission`, async () => {
        wireE1RequestGateToStore(await setup());
        await expectNothingLeft(run);
      });
    }
  }

  it('task tree (canvas) direct creation is refused through the real runtime', async () => {
    wireE1RequestGateToStore(storeFor(E1_ENCRYPTED));
    const db = openWorkspaceDb(`e1-gate-tasktree-${counter++}`);
    await db.open();
    const runtime = new TaskTreeRuntime({ workspaceId: WS, baseUrl: BASE, appNpub: 'app' }, { interval: 60_000 });
    try {
      await expect(runtime.create(CHANNEL, { title: CANARY })).rejects.toMatchObject({ preserveDraft: true });
    } finally {
      runtime.close();
    }
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('every exported mutation helper leaks no canary in an encrypted workspace (catch-all sweep)', async () => {
    wireE1RequestGateToStore(storeFor(E1_ENCRYPTED));
    const mutating = Object.entries(api).filter(([name, fn]) => typeof fn === 'function' && name !== 'setBaseUrl'
      && /^(create|update|upsert|put|patch|post|set|save|add|move|reorder|archive|delete|remove|mark|publish|submit|send|upload|prepare|complete|register|assign|release|renew|acquire|request|write|record|branch|start|decide|promote|discard)/i.test(name));
    expect(mutating.length).toBeGreaterThan(60);
    const body = { title: CANARY, body: CANARY, prompt: CANARY, name: CANARY, description: CANARY, file_name: CANARY };
    const attempt = async (call) => {
      try {
        await call();
      } catch {
        // Validation errors and refusals are both fine; only transmitted bytes matter.
      }
    };
    for (const [, fn] of mutating) {
      await attempt(() => fn(WS, CANARY, body, body, { baseUrl: BASE }));
      await attempt(() => fn(WS, body, { baseUrl: BASE }));
      await attempt(() => fn(body, { baseUrl: BASE }));
    }
    // Reads are allowed (ids by construction; server search is refused separately), so the sweep checks mutations.
    const leaks = net.fetch.mock.calls.filter(([, init]) => !['GET', 'HEAD', undefined].includes(init?.method))
      .filter(([url, init]) => `${url} ${typeof init?.body === 'string' ? init.body : ''}`.includes(CANARY))
      .map(([url, init]) => `${init?.method || 'GET'} ${url}`);
    expect(leaks).toEqual([]);
    expect(JSON.stringify(net.sign.mock.calls.filter(([, method]) => String(method).toUpperCase() !== 'GET'))).not.toContain(CANARY);
  });

  it('server omission or a later standard statement never re-enables plaintext after an encrypted signal', async () => {
    const store = storeFor(E1_ENCRYPTED);
    wireE1RequestGateToStore(store);
    await expectNothingLeft(() => api.createTowerPgChannelMessage(WS, CHANNEL, { body: CANARY }, { baseUrl: BASE }));
    store.currentWorkspace = { ...store.currentWorkspace, capabilities: LEGACY_CAPS, pgDescriptor: null };
    await expectNothingLeft(() => api.createTowerPgChannelMessage(WS, CHANNEL, { body: CANARY }, { baseUrl: BASE }));
    store.currentWorkspace = { ...store.currentWorkspace, capabilities: [] };
    await expectNothingLeft(() => api.createTowerPgChannelMessage(WS, CHANNEL, { body: CANARY }, { baseUrl: BASE }));
  });

  it('legacy document envelope without a PG storage context refuses before any upload', async () => {
    const store = storeFor(E1_ENCRYPTED);
    wireE1RequestGateToStore(store);
    const { docsManagerMixin } = await import('../src/docs-manager.js');
    const contentModel = { content: `# ${CANARY}`, content_format: 'markdown', content_blocks: [] };
    await expect(docsManagerMixin.prepareDocumentContentForEnvelope.call(store, { title: CANARY }, contentModel, [], null, {}))
      .rejects.toMatchObject({ preserveDraft: true });
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('structural bodies must be absent or a plain JSON object (no text, bytes, FormData or params)', async () => {
    const { assertE1RequestAllowed } = await import('../src/e1/request-gate.js');
    wireE1RequestGateToStore(storeFor(E1_ENCRYPTED));
    const leaseId = crypto.randomUUID();
    const urls = [
      ['POST', `${BASE}/api/v4/flightdeck-pg/workspaces/${WS}/edit-leases/${leaseId}/release`],
      ['POST', `${BASE}/api/v4/flightdeck-pg/workspaces/${WS}/edit-leases/${leaseId}/renew`],
      ['PUT', `${BASE}/api/v4/flightdeck-pg/workspaces/${WS}/resource-view-states/task/${crypto.randomUUID()}`],
    ];
    const form = new FormData();
    form.append('note', CANARY);
    for (const [method, url] of urls) {
      await assertE1RequestAllowed({ url, method, body: undefined, sessionNpub: me.npub });
      await assertE1RequestAllowed({ url, method, body: '{}', sessionNpub: me.npub });
      for (const body of [CANARY, JSON.stringify(CANARY), new TextEncoder().encode(CANARY), form, new URLSearchParams({ note: CANARY }), new Blob([CANARY])]) {
        await expect(assertE1RequestAllowed({ url, method, body, sessionNpub: me.npub })).rejects.toMatchObject({ preserveDraft: true });
      }
    }
  });

  it('reads stay available; structural allowlisted operations carry ids/enums only', async () => {
    wireE1RequestGateToStore(storeFor({}));
    await api.getTowerPgMessage(WS, crypto.randomUUID(), { baseUrl: BASE });
    await api.acquireTowerPgEditLease(WS, { entity_type: 'doc', entity_id: crypto.randomUUID(), ttl_seconds: 60 }, { baseUrl: BASE });
    await api.putTowerPgResourceViewState(WS, 'task', crypto.randomUUID(), 3, { baseUrl: BASE });
    expect(net.fetch).toHaveBeenCalledTimes(3);
    net.fetch.mockClear();
    net.sign.mockClear();
    await expectNothingLeft(() => api.acquireTowerPgEditLease(WS, { entity_type: 'doc', entity_id: 'x', note: CANARY }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.acquireTowerPgEditLease(WS, { entity_type: 'doc', entity_id: `has spaces ${CANARY}` }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.putTowerPgResourceViewState(WS, CANARY, crypto.randomUUID(), 3, { baseUrl: BASE }));
    // NStack blocks the clear task state route in encrypted workspaces, so it is not structural here.
    await expectNothingLeft(() => api.updateTowerPgTaskState(WS, crypto.randomUUID(), { state: 'done', row_version: 3 }, { baseUrl: BASE }));
  });
});

describe('encrypted workspaces: adding a member to a group carries identity fields only', () => {
  const GROUP = crypto.randomUUID();
  const member = () => makeSigner().npub;
  const add = (body, { workspaceId = WS, groupId = GROUP } = {}) => api.addTowerPgWorkspaceGroupMember(workspaceId, groupId, body, { baseUrl: BASE });

  it('the UI body (member npub) and the enrolment form (ensure_workspace_member + kind) are sent unchanged', async () => {
    wireE1RequestGateToStore(storeFor(E1_ENCRYPTED));
    const npub = member();
    await add({ member_npub: npub });
    await add({ member_npub: npub, ensure_workspace_member: true, kind: 'agent' });
    expect(net.fetch).toHaveBeenCalledTimes(2);
    expect(net.fetch.mock.calls.map(([url, init]) => [new URL(String(url)).pathname, init.method, JSON.parse(init.body)])).toEqual([
      [`/api/v4/flightdeck-pg/workspaces/${WS}/groups/${GROUP}/members`, 'POST', { member_npub: npub }],
      [`/api/v4/flightdeck-pg/workspaces/${WS}/groups/${GROUP}/members`, 'POST', { member_npub: npub, ensure_workspace_member: true, kind: 'agent' }],
    ]);
  });

  it('anything else is refused before signing or sending', async () => {
    wireE1RequestGateToStore(storeFor(E1_ENCRYPTED));
    const npub = member();
    for (const body of [
      { member_npub: npub, display_name: CANARY },
      { member_npub: npub, label: CANARY },
      { member_npub: npub, role: 'admin' },
      { member_npub: npub, kind: 'agent' },
      { member_npub: npub, ensure_workspace_member: 'yes' },
      { member_npub: npub, ensure_workspace_member: true, kind: 'owner' },
      { member_npub: CANARY },
      { actor_id: crypto.randomUUID() },
      {},
    ]) await expectNothingLeft(() => add(body));
    await expectNothingLeft(() => add({ member_npub: npub }, { groupId: CANARY }));
    await expectNothingLeft(() => api.removeTowerPgWorkspaceGroupMember(WS, GROUP, crypto.randomUUID(), { baseUrl: BASE }));
    await expectNothingLeft(() => api.createTowerPgWorkspaceGroup(WS, { name: CANARY, kind: 'custom' }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.addTowerPgWorkspaceChildGroup(WS, GROUP, { child_group_id: crypto.randomUUID() }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.createTowerPgChannelGrant(WS, CHANNEL, { group_id: GROUP, permission: 'write' }, { baseUrl: BASE }));
  });

  it('the rule follows the workspace the URL names: another known encrypted workspace gets the same check', async () => {
    const other = crypto.randomUUID();
    const store = storeFor({});
    store.knownWorkspaces = [{ workspaceId: other, workspaceKey: 'ws-key-2', directHttpsUrl: BASE, pgBackendMode: true, ...E1_ENCRYPTED }];
    wireE1RequestGateToStore(store);
    await expectNothingLeft(() => add({ member_npub: member(), display_name: CANARY }, { workspaceId: other }));
    await add({ member_npub: member() }, { workspaceId: other });
    expect(net.fetch).toHaveBeenCalledTimes(1);
    expect(new URL(String(net.fetch.mock.calls[0][0])).pathname).toBe(`/api/v4/flightdeck-pg/workspaces/${other}/groups/${GROUP}/members`);
  });
});

describe('standard workspaces keep every existing request path', () => {
  for (const [name, run] of ENTRYPOINTS.filter(([entry]) => !/upload|complete|legacy storage/.test(entry))) {
    it(`legacy-standard (capabilities without E1): ${name} is sent unchanged`, async () => {
      wireE1RequestGateToStore(storeFor({ capabilities: LEGACY_CAPS }));
      await run().catch(() => {});
      expect(net.fetch).toHaveBeenCalledTimes(1);
      expect(sentText()).toContain(CANARY);
    });
  }

  it('explicit E1-server standard statement and unconfigured non-workspace routes are unchanged', async () => {
    wireE1RequestGateToStore(storeFor({ capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], pgDescriptor: { e1: { mode: 'standard' } } }));
    await api.createTowerPgChannelMessage(WS, CHANNEL, { body: CANARY }, { baseUrl: BASE });
    await api.uploadStorageObject({ object_id: 'o-1', upload_url: 'https://s3.example/put/o-1' }, new TextEncoder().encode(CANARY), 'text/plain');
    expect(net.fetch).toHaveBeenCalledTimes(2);
    configureE1RequestGate(null);
    await api.registerWorkspaceKey({ workspace_owner_npub: me.npub, ws_key_npub: me.npub });
    expect(net.fetch).toHaveBeenCalledTimes(3);
  });
});

// Generic read helpers that can carry caller text in a path segment or query value.
const lowerCanary = CANARY.toLowerCase();
const READ_PROBES = Object.freeze([
  ['workroom search query', () => api.searchTowerPgWorkrooms(WS, { query: CANARY, baseUrl: BASE })],
  ['caller-supplied descriptor path', () => api.getTowerPgWorkspaceDescriptor(WS, { path: `/api/v4/flightdeck-pg/workspaces/${WS}/${lowerCanary}`, baseUrl: BASE })],
  ['text in a record id segment', () => api.getTowerPgMessage(WS, CANARY, { baseUrl: BASE })],
  ['text in a context path suffix', () => api.requestTowerPgContext(WS, SCOPE, `/${lowerCanary}`, { baseUrl: BASE })],
  ['text in an unknown query key', () => api.getTowerPgWorkspaceScopes(WS, { path: `/api/v4/flightdeck-pg/workspaces/${WS}/scopes?note=${encodeURIComponent(CANARY)}`, baseUrl: BASE })],
  ['text in a typed query key', () => api.getTowerPgWorkspaceScopes(WS, { path: `/api/v4/flightdeck-pg/workspaces/${WS}/scopes?limit=${encodeURIComponent(CANARY)}`, baseUrl: BASE })],
]);

describe('central E1 request gate: reads to encrypted or unknown workspaces carry only typed ids and route words', () => {
  for (const [state, setup] of [
    ['locally expected encrypted', async () => { await keys.markEncryptedExpected(me.pubkeyHex, WS, 'explicit_pin'); return storeFor({ capabilities: LEGACY_CAPS }); }],
    ['server advertises encrypted', async () => storeFor(E1_ENCRYPTED)],
    ['unknown (no capability statement)', async () => storeFor({})],
  ]) {
    for (const [name, run] of READ_PROBES) {
      it(`${state}: ${name} is refused before signing or transmission`, async () => {
        wireE1RequestGateToStore(await setup());
        await expect(run()).rejects.toMatchObject({ preserveDraft: true });
        expect(net.fetch).not.toHaveBeenCalled();
        expect(net.sign).not.toHaveBeenCalled();
        expect(sentText() + signedText()).not.toContain(CANARY);
      });
    }
  }

  it('typed discovery, sync and record reads still work in an unknown or encrypted workspace', async () => {
    wireE1RequestGateToStore(storeFor({}));
    net.fetch = vi.fn(async () => okResponse({ identity: { workspace_id: WS }, capabilities: [] }));
    await api.getTowerPgWorkspaceDescriptor(WS, { baseUrl: BASE });
    await api.getTowerPgMessage(WS, crypto.randomUUID(), { baseUrl: BASE });
    await api.getTowerPgE1Receipt(WS, crypto.randomUUID(), { baseUrl: BASE });
    await api.getTowerPgE1State(WS, { baseUrl: BASE, fromGeneration: 2 });
    expect(net.fetch).toHaveBeenCalledTimes(4);
  });

  it('an explicitly standard workspace keeps free-text reads (compatibility)', async () => {
    wireE1RequestGateToStore(storeFor({ capabilities: LEGACY_CAPS }));
    net.fetch = vi.fn(async () => okResponse({ workrooms: [] }));
    await api.searchTowerPgWorkrooms(WS, { query: 'plain text query', baseUrl: BASE });
    expect(net.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('qualified E1 routes are admitted only by content inspection', () => {
  let signer;
  let store;

  beforeEach(async () => {
    signer = { pubkeyHex: me.pubkeyHex, signEvent: async () => { throw new Error('replaced below'); } };
    const secret = generateSecretKey();
    const pubkeyHex = getPublicKey(secret);
    me = { pubkeyHex, npub: nip19.npubEncode(pubkeyHex) };
    setActiveSessionNpub(me.npub);
    signer = { pubkeyHex, signEvent: async (template) => finalizeEvent(template, secret) };
    await makeCustodyWithWorkspace(pubkeyHex, WS, { store: keys });
    store = storeFor({ capabilities: LEGACY_CAPS, workspaceOwnerNpub: me.npub });
    store.channels = [{ record_id: CHANNEL, scope_id: SCOPE }];
    wireE1RequestGateToStore(store);
  });

  async function messageBody(text = CANARY) {
    const identity = { workspaceId: WS, channelId: CHANNEL, baseUrl: BASE, appNpub: 'app', sessionNpub: me.npub };
    const command = await buildE1MessageCommand({ store, message: { record_id: crypto.randomUUID(), body: text }, identity, threadId: '', keyring: keys, signer });
    return e1MessageRequestBody(command);
  }

  it('refuses raw JSON text that is not the canonical form of the validated body (duplicate keys)', async () => {
    const { assertE1RequestAllowed } = await import('../src/e1/request-gate.js');
    const body = await messageBody();
    const url = `${BASE}/api/v4/flightdeck-pg/workspaces/${WS}/channels/${CHANNEL}/messages`;
    await expect(assertE1RequestAllowed({ url, method: 'POST', body: JSON.stringify(body), sessionNpub: me.npub })).resolves.toBeUndefined();
    // JSON.parse keeps the last duplicate, so a validator would see only the encrypted e1 while the text still carries plaintext.
    const smuggled = `{"e1":{"body":"${CANARY}"},${JSON.stringify(body).slice(1)}`;
    expect(JSON.parse(smuggled).e1).toEqual(body.e1);
    await expect(assertE1RequestAllowed({ url, method: 'POST', body: smuggled, sessionNpub: me.npub })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    const spaced = JSON.stringify(body, null, 1);
    await expect(assertE1RequestAllowed({ url, method: 'POST', body: spaced, sessionNpub: me.npub })).rejects.toMatchObject({ code: 'plaintext_write_rejected' });
  });

  it('refuses signed events carrying any key beyond the seven NIP-01 fields', async () => {
    const body = await messageBody();
    for (const extra of [{ note: CANARY }, { verified: true }]) {
      await expect(api.createTowerPgChannelMessage(WS, CHANNEL, { ...body, e1: { ...body.e1, m_event: { ...body.e1.m_event, ...extra } } }, { baseUrl: BASE }))
        .rejects.toMatchObject({ code: 'plaintext_write_rejected' });
    }
    expect(net.fetch).not.toHaveBeenCalled();
    expect(net.sign).not.toHaveBeenCalled();
  });

  it('an SDK-verified, route-bound, self-authored encrypted message passes; tampering is refused', async () => {
    const body = await messageBody();
    await api.createTowerPgChannelMessage(WS, CHANNEL, body, { baseUrl: BASE });
    expect(net.fetch).toHaveBeenCalledTimes(1);
    expect(sentText()).not.toContain(CANARY);
    net.fetch.mockClear();
    net.sign.mockClear();

    const other = await messageBody('another message');
    const otherAuthor = makeSigner();
    const foreignCommand = await sealE1Write({
      family: 'message', workspaceId: WS, recordUuid: crypto.randomUUID(), operation: 'create', channelUuid: CHANNEL, scopeUuid: SCOPE,
      threadMode: 'root', threadUuid: crypto.randomUUID(), payload: { body: 'x' }, keyring: keys, signer: otherAuthor,
    });
    const tampered = [
      ['clear plaintext field', { ...body, body: CANARY }],
      ['no e1 envelope', { create_thread: true }],
      ['container swapped for another valid container', { ...body, e1: { ...body.e1, container_b64url: other.e1.container_b64url } }],
      ['manifest signed by another account', { create_thread: true, e1: e1RequestEnvelope(foreignCommand) }],
      ['free text hidden in a routing field', { ...body, client_request_id: `x ${CANARY}` }],
      ['unknown e1 field', { ...body, e1: { ...body.e1, note: CANARY } }],
      // Not in the ENC-03 clear allowlist: idempotency and CAS live inside M.
      ['clear row_version', { ...body, row_version: 1 }],
      ['clear client_request_id', { ...body, client_request_id: crypto.randomUUID() }],
      ['non-integer policy fence', { ...body, expected_policy_generation: 'four' }],
    ];
    for (const [, candidate] of tampered) {
      await expectNothingLeft(() => api.createTowerPgChannelMessage(WS, CHANNEL, candidate, { baseUrl: BASE }));
    }
    // Route binding: the same valid body for another channel or workspace path.
    await expectNothingLeft(() => api.createTowerPgChannelMessage(WS, crypto.randomUUID(), body, { baseUrl: BASE }));
    // A different workspace this account expects to be encrypted rejects a manifest bound to WS.
    const otherWs = crypto.randomUUID();
    await keys.markEncryptedExpected(me.pubkeyHex, otherWs, 'explicit_pin');
    await expectNothingLeft(() => api.createTowerPgChannelMessage(otherWs, CHANNEL, body, { baseUrl: BASE }));
  });

  it('the live transport resend body (I plus its signed generation) passes the real gate unchanged', async () => {
    const { signE1Instruction } = await import('../src/e1/content.js');
    const { createTowerE1Transport } = await import('../src/e1/transport.js');
    const body = await messageBody();
    const resend = await signE1Instruction({ mEvent: body.e1.m_event, recipients: [['agent', makeSigner().pubkeyHex, 'explicit_mention', '']], signer, parentInstructionUuid: crypto.randomUUID(), currentPolicyGeneration: '1' });
    net.fetch = vi.fn(async () => okResponse({ instruction: { status: 'admitted' } }));
    const transport = createTowerE1Transport({ baseUrl: BASE, appNpub: 'app' }, api);
    await transport.submitInstructionResend(WS, { i_event: resend, expected_policy_generation: 1 });
    expect(JSON.parse(net.fetch.mock.calls[0][1].body)).toEqual({ i_event: resend, expected_policy_generation: 1 });
  });

  it('standalone instructions pass only as same-author, workspace-bound I events fenced at their own generation', async () => {
    const { signE1Instruction } = await import('../src/e1/content.js');
    const body = await messageBody();
    const recipients = [['agent', makeSigner().pubkeyHex, 'explicit_mention', '']];
    const resend = await signE1Instruction({ mEvent: body.e1.m_event, recipients, signer, parentInstructionUuid: crypto.randomUUID(), currentPolicyGeneration: '4' });
    // Tower's route requires expected_policy_generation; it must be exactly I[17] (here '4').
    await api.submitTowerPgE1Instruction(WS, { i_event: resend, expected_policy_generation: 4 }, { baseUrl: BASE });
    expect(net.fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(net.fetch.mock.calls[0][1].body)).toEqual({ i_event: resend, expected_policy_generation: 4 });
    net.fetch.mockClear();
    net.sign.mockClear();
    const initial = await signE1Instruction({ mEvent: body.e1.m_event, recipients, signer });
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: initial, expected_policy_generation: 4 }, { baseUrl: BASE }));
    // Ask again for a held-back instruction: Tower's deferred initial I (empty parent, I[17] == M.H[11]).
    await api.submitTowerPgE1Instruction(WS, { i_event: initial, expected_policy_generation: 1 }, { baseUrl: BASE });
    expect(JSON.parse(net.fetch.mock.calls[0][1].body)).toEqual({ i_event: initial, expected_policy_generation: 1 });
    net.fetch.mockClear();
    net.sign.mockClear();
    const otherAuthor = makeSigner();
    const foreign = await sealE1Write({
      family: 'message', workspaceId: WS, recordUuid: crypto.randomUUID(), operation: 'create', channelUuid: CHANNEL, scopeUuid: SCOPE,
      threadMode: 'root', threadUuid: crypto.randomUUID(), payload: { body: 'x' }, keyring: keys, signer: otherAuthor,
    });
    const otherAuthorInitial = await signE1Instruction({ mEvent: foreign.mEvent, recipients, signer: otherAuthor });
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: otherAuthorInitial, expected_policy_generation: 1 }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: resend }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: resend, expected_policy_generation: 3 }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: resend, expected_policy_generation: '4' }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: resend, expected_policy_generation: 4, expected_membership_revision: 1 }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: resend, expected_policy_generation: 4, note: CANARY }, { baseUrl: BASE }));
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(WS, { i_event: { ...resend, content: resend.content.replace('flightdeck', 'flightdesk') }, expected_policy_generation: 4 }, { baseUrl: BASE }));
    const otherWs = crypto.randomUUID();
    await keys.markEncryptedExpected(me.pubkeyHex, otherWs, 'explicit_pin');
    await expectNothingLeft(() => api.submitTowerPgE1Instruction(otherWs, { i_event: resend, expected_policy_generation: 4 }, { baseUrl: BASE }));
  });

  it('document bodies upload only as a registered, workspace-bound E1 container and bind to the manifest', async () => {
    const objectId = crypto.randomUUID();
    net.fetch.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/storage/prepare')) return okResponse({ object_id: objectId, upload_url: `https://s3.example/put/${objectId}` });
      if (path.endsWith('/docs')) return okResponse({ doc: { id: JSON.parse(init.body).e1.m_event.id } });
      return okResponse({});
    });
    const context = { workspaceId: WS, workspaceOwnerNpub: me.npub, baseUrl: BASE, appNpub: 'app' };
    const document = { record_id: crypto.randomUUID(), title: CANARY, e1_document_body: JSON.stringify({ format: 'document_content_v1', content_model: { content: CANARY } }) };
    await writeE1Document({
      context, channel: { record_id: CHANNEL, scope_id: SCOPE }, document, operation: 'create', mentions: [], metadata: {},
      keyring: keys, signer, requestOptions: { baseUrl: BASE },
    });
    expect(net.fetch.mock.calls.map(([url, init]) => `${init?.method || 'GET'} ${new URL(String(url)).pathname}`)).toEqual([
      `POST /api/v4/flightdeck-pg/workspaces/${WS}/storage/prepare`,
      `PUT /put/${objectId}`,
      `POST /api/v4/storage/${objectId}/complete`,
      `POST /api/v4/flightdeck-pg/workspaces/${WS}/channels/${CHANNEL}/docs`,
    ]);
    expect(sentText()).not.toContain(CANARY);

    net.fetch.mockClear();
    net.sign.mockClear();
    // Plaintext bytes, a wrong digest or an unregistered object never pass.
    await expectNothingLeft(() => api.uploadStorageObject({ object_id: objectId, upload_url: `https://s3.example/put/${objectId}` }, new TextEncoder().encode(CANARY), 'application/octet-stream'));
    await expectNothingLeft(() => api.completeStorageObject(objectId, { size_bytes: 1, sha256_hex: 'b'.repeat(64) }));
    await expectNothingLeft(() => api.uploadStorageObject({ object_id: 'unregistered', upload_url: 'https://s3.example/put/unregistered' }, new Uint8Array(40), 'application/octet-stream'));
    await expectNothingLeft(() => api.createTowerPgChannelDoc(WS, CHANNEL, { e1: { m_event: { id: 'x' }, storage_object_id: 'unregistered' } }, { baseUrl: BASE }));
  });
});

describe('mode discovery from real Tower descriptor responses (no mocked resolver)', () => {
  // Capabilities served by current production Tower (no E1 token): a positive legacy-standard statement.
  const CURRENT_TOWER_CAPABILITIES = [
    'pg_scopes', 'pg_context_tree', 'pg_channels', 'pg_channel_grants', 'pg_tasks', 'pg_chat', 'pg_files',
    'pg_audio_notes', 'pg_reactions', 'pg_resource_view_states', 'pg_resource_inbox_state', 'pg_daily_notes',
    'pg_personal_wapps', 'pg_wapp_activity', 'pg_invocations', 'pg_workrooms', 'pg_workspace_sync',
    'document_edit_session_v1', 'realtime_events',
  ];
  const ENC03_STANDARD = { mode: 'standard', policy_generation: 0, generation: 0, active_epoch: null, key_id: null, epoch_event_id: null, min_generation: 0, policy_event_id: null, membership_revision: 0 };

  function descriptorResponse(extra = {}) {
    return {
      type: 'wingman_workspace_locator', version: 1, tower_base_url: BASE, label: 'Team workspace',
      identity: { workspace_id: WS, workspace_owner_npub: me.npub, workspace_service_npub: me.npub, tower_service_npub: me.npub, app_npub: 'app' },
      capabilities: CURRENT_TOWER_CAPABILITIES, links: {}, ...extra,
    };
  }

  async function storeFromDescriptor(response) {
    const { normalizeWorkspaceEntry } = await import('../src/workspaces.js');
    const { pgWorkspaceEntryFromDescriptor } = await import('../src/pg-workspace-descriptor.js');
    net.fetch.mockImplementationOnce(async () => okResponse(response));
    const raw = await api.getTowerPgWorkspaceDescriptor(WS, { baseUrl: BASE });
    const entry = normalizeWorkspaceEntry(pgWorkspaceEntryFromDescriptor(raw, { sessionNpub: me.npub }));
    const store = {
      backendUrl: BASE, session: { npub: me.npub }, workspaceOwnerNpub: me.npub, selectedChannelId: CHANNEL,
      channels: [{ record_id: CHANNEL, scope_id: SCOPE, scope_l1_id: SCOPE, record_state: 'active' }],
      currentWorkspace: entry, knownWorkspaces: [entry],
      // Docs mixin helper used by the legacy envelope builder.
      _resolveDocGroupRef: (value) => value,
    };
    wireE1RequestGateToStore(store);
    net.fetch.mockClear();
    net.sign.mockClear();
    return store;
  }

  function respondByPath() {
    net.fetch.mockImplementation(async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith('/tasks')) return okResponse({ task: { id: crypto.randomUUID(), workspace_id: WS, channel_id: CHANNEL, title: JSON.parse(init.body).title, state: 'new', row_version: 1 } });
      if (path.endsWith('/storage/prepare')) return okResponse({ object_id: 'obj-1', upload_url: 'https://s3.example/put/obj-1' });
      return okResponse({});
    });
  }

  const adapter = () => import('../src/pg-write-adapter.js');

  it('current Tower (capabilities without workspace_e1_v1): plaintext task write and legacy document upload are unchanged', async () => {
    const store = await storeFromDescriptor(descriptorResponse());
    respondByPath();
    const { createTowerPgTaskFromLocal } = await adapter();
    const task = await createTowerPgTaskFromLocal(store, { record_id: crypto.randomUUID(), title: `Plan ${CANARY}`, scope_id: SCOPE, pg_channel_id: CHANNEL });
    expect(task.title).toBe(`Plan ${CANARY}`);
    const taskCall = net.fetch.mock.calls.find(([url]) => String(url).endsWith('/tasks'));
    expect(JSON.parse(taskCall[1].body)).toMatchObject({ title: `Plan ${CANARY}` });
    expect(net.sign).toHaveBeenCalled();

    const { docsManagerMixin } = await import('../src/docs-manager.js');
    await docsManagerMixin.prepareDocumentContentForEnvelope.call(store, { title: 'Doc' }, { content: `# ${CANARY}`, content_format: 'markdown', content_blocks: [] }, [], null, {});
    const sent = net.fetch.mock.calls.map(([url, init]) => `${init?.method || 'GET'} ${new URL(String(url)).pathname}`);
    expect(sent).toContain('POST /api/v4/storage/prepare');
    expect(sent).toContain('PUT /put/obj-1');
  });

  it('ENC-03 Tower stating e1.mode=standard keeps the plaintext path; an encrypted statement refuses and sticks', async () => {
    let store = await storeFromDescriptor(descriptorResponse({ capabilities: [...CURRENT_TOWER_CAPABILITIES, 'workspace_e1_v1'], e1: ENC03_STANDARD, encryption: ENC03_STANDARD }));
    respondByPath();
    const { createTowerPgTaskFromLocal } = await adapter();
    await createTowerPgTaskFromLocal(store, { record_id: crypto.randomUUID(), title: 'Standard', scope_id: SCOPE, pg_channel_id: CHANNEL });
    expect(net.fetch).toHaveBeenCalledTimes(1);

    store = await storeFromDescriptor(descriptorResponse({ capabilities: [...CURRENT_TOWER_CAPABILITIES, 'workspace_e1_v1'], e1: { ...ENC03_STANDARD, mode: 'encrypted_active', policy_generation: 1 } }));
    await expect(createTowerPgTaskFromLocal(store, { record_id: crypto.randomUUID(), title: CANARY, scope_id: SCOPE, pg_channel_id: CHANNEL }))
      .rejects.toMatchObject({ preserveDraft: true });
    store = await storeFromDescriptor(descriptorResponse());
    await expect(createTowerPgTaskFromLocal(store, { record_id: crypto.randomUUID(), title: CANARY, scope_id: SCOPE, pg_channel_id: CHANNEL }))
      .rejects.toMatchObject({ preserveDraft: true });
    expect(sentText()).not.toContain(CANARY);
  });

  it('workspace list summaries carry the e1 block (or its encryption alias) through normalisation and merge', async () => {
    const { mergeWorkspaceEntries, normalizeWorkspaceEntry } = await import('../src/workspaces.js');
    const { createTowerPgTaskFromLocal } = await adapter();
    // Shaped like loadRemoteWorkspaces' mapping of GET /workspaces summaries (no descriptor yet).
    const summaryStore = (summary) => {
      const [entry] = mergeWorkspaceEntries([], [normalizeWorkspaceEntry({
        ...summary, workspaceId: WS, workspaceOwnerNpub: me.npub, directHttpsUrl: BASE, pgSessionNpub: me.npub,
        capabilities: [...CURRENT_TOWER_CAPABILITIES, 'workspace_e1_v1'], pgBackendMode: true,
      })]);
      const store = {
        backendUrl: BASE, session: { npub: me.npub }, workspaceOwnerNpub: me.npub, selectedChannelId: CHANNEL,
        channels: [{ record_id: CHANNEL, scope_id: SCOPE, scope_l1_id: SCOPE, record_state: 'active' }],
        currentWorkspace: entry, knownWorkspaces: [entry],
      };
      wireE1RequestGateToStore(store);
      return store;
    };
    respondByPath();
    await createTowerPgTaskFromLocal(summaryStore({ e1: ENC03_STANDARD }), { record_id: crypto.randomUUID(), title: 'Standard', scope_id: SCOPE, pg_channel_id: CHANNEL });
    expect(net.fetch).toHaveBeenCalledTimes(1);
    net.fetch.mockClear();
    await expect(createTowerPgTaskFromLocal(summaryStore({ encryption: { ...ENC03_STANDARD, mode: 'encrypted_paused' } }), { record_id: crypto.randomUUID(), title: CANARY, scope_id: SCOPE, pg_channel_id: CHANNEL }))
      .rejects.toMatchObject({ preserveDraft: true });
    expect(net.fetch).not.toHaveBeenCalled();
  });

  it('a descriptor without any capability statement, or an E1 server without a mode, refuses before any request', async () => {
    const { createTowerPgTaskFromLocal } = await adapter();
    for (const response of [descriptorResponse({ capabilities: undefined }), descriptorResponse({ capabilities: [...CURRENT_TOWER_CAPABILITIES, 'workspace_e1_v1'] })]) {
      const store = await storeFromDescriptor(response);
      await expect(createTowerPgTaskFromLocal(store, { record_id: crypto.randomUUID(), title: CANARY, scope_id: SCOPE, pg_channel_id: CHANNEL }))
        .rejects.toMatchObject({ code: 'e1_state_unknown', preserveDraft: true });
      expect(net.fetch).not.toHaveBeenCalled();
      expect(net.sign).not.toHaveBeenCalled();
    }
  });
});
