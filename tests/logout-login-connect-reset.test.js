// Same browser, one Tower: B uses Connect, signs out; C signs in (no workspace: Connect prompt) and signs out; B returns.
// Connect's transient flow (step, host, rows, request diagnostics) belongs to the identity that used it (M1-32/M1-33).
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeWorkspaceDb } from '../src/db.js';

const BASE = 'http://127.0.0.1:3100';
const B = 'npub1returningmemberb';
const C = 'npub1otheridentityc';
const WORKSPACE_ID = '7347111f-f5de-4494-8f53-549dd4f686b5';
const { stores, tower } = vi.hoisted(() => ({ stores: new Map(), tower: { memberships: {}, holds: [], lists: [], hosted: { hold: null, config: null } } }));
vi.mock('../src/hosted-workspace-signup.js', async (original) => ({ ...(await original()),
  hostedSignupConfig: vi.fn(async () => {
    if (tower.hosted.hold) { const held = tower.hosted.hold; tower.hosted.hold = null; await held; }
    return tower.hosted.config;
  }),
}));
vi.mock('alpinejs', () => ({ default: { start: vi.fn(), nextTick: (callback) => callback?.(), store: vi.fn((name, value) => {
  if (value) stores.set(name, value);
  return stores.get(name);
}) } }));
vi.mock('../src/auth/nostr.js', async (original) => ({ ...(await original()),
  signLoginEvent: vi.fn(async (_method, npub) => ({ pubkey: npub })),
  getPubkeyFromEvent: (event) => event.pubkey,
  pubkeyToNpub: async (pubkey) => pubkey,
}));
// Tower answers for the identity that signs the request (the session at request time).
vi.mock('../src/api.js', async (original) => ({ ...(await original()),
  getTowerPgService: vi.fn(async () => ({ service: { service_npub: 'npub1towerservice', name: 'Test Tower' } })),
  listTowerPgWorkspaces: vi.fn(async ({ appNpub = '', limit = 50 } = {}) => {
    const signer = stores.get('chat')?.session?.npub || '';
    tower.lists.push({ signer, appNpub: Boolean(appNpub), limit });
    if (!appNpub && signer === B && tower.holds.length) await tower.holds.shift();
    const workspaces = (tower.memberships[signer] || []).map((id) => ({
      label: 'Encrypted workspace', tower_base_url: BASE,
      identity: { workspace_id: id, workspace_owner_npub: 'npub1owner', workspace_service_npub: 'npub1workspace', tower_service_npub: 'npub1towerservice', app_npub: 'flightdeck_pg' },
    }));
    return { workspaces, towerPgRequest: { method: 'GET', url: `${BASE}/api/v4/flightdeck-pg/workspaces?limit=${limit}`, appNpubSent: Boolean(appNpub), appNpub, signerNpub: signer, httpStatus: 200, responseShape: { workspacesCount: workspaces.length } } };
  }),
}));

let store;
beforeEach(async () => {
  tower.memberships = {}; tower.holds = []; tower.lists = []; tower.hosted = { hold: null, config: null };
  const { initApp } = await import('../src/app.js');
  initApp();
  store = stores.get('chat');
  for (const name of ['stopDrive', 'startSharedLiveQueries', 'stopWorkspaceLiveQueries', 'stopExtensionSignerWatch', 'clearDocCommentConnector',
    'revokeStorageImageObjectUrls', 'revokeWorkspaceAvatarPreviewObjectUrl', 'resolveChatProfile', 'rememberPeople',
    'discoverPgOnboardingAnnouncements', 'discoverPgWorkspaceSelfIndex', 'persistWorkspaceSettings', 'saveSettings', 'ensureWorkspaceSessionKey',
    'refreshWorkspaceSettings', 'syncWorkspaceProfileDraft', 'syncRoute', 'closeMentionPopover', 'refreshLegacyWorkspaceRecovery',
    'cancelEditSchedule', 'disconnectSSEStream', 'closeThread', 'closeTaskDetail', 'refreshUnreadFlags', 'ensureBackgroundSync',
    'initializeNStackConnection', 'addKnownHost', 'selectWorkspace', 'bootstrapSelectedWorkspace']) store[name] = vi.fn();
  store.refreshKnownHostsMetadata = vi.fn(async () => {});
  Object.assign(store, { session: null, backendUrl: BASE, knownWorkspaces: [], selectedWorkspaceKey: '', currentWorkspaceOwnerNpub: '' });
});
afterEach(() => { closeWorkspaceDb(); });

const signIn = (npub) => store.login('extension', npub);
const connectState = () => ({
  showConnectModal: store.showConnectModal, step: store.connectStep, host: store.connectHostUrl || '',
  rows: store.connectWorkspaces.length, diagnostic: Boolean(store.connectWorkspaceRequestDiagnostics),
});
// B, not yet a member listed for this app, joins through Connect (host -> step 2 chooser signed by B) and closes it.
async function bUsesConnectThenSignsOut() {
  await signIn(B);
  tower.memberships[B] = [];
  await store.connectToPgHost(BASE, 'Test Tower');
  expect(store.connectStep).toBe(2);
  tower.memberships[B] = [WORKSPACE_ID];
  await store.loadConnectWorkspaces();
  expect(store.connectWorkspaceRequestDiagnostics?.attempts?.[0]?.signerNpub).toBe(B);
  store.closeConnectModal();
  await store.logout();
}

it('returning member B gets the workspace access gate, not a previous identity Connect flow', async () => {
  await bUsesConnectThenSignsOut();
  await signIn(C);                       // C: no workspace on this Tower -> Connect prompt for C
  expect(store.session.npub).toBe(C);
  expect(store.showConnectModal).toBe(true);
  const forC = connectState();
  await store.logout();
  await signIn(B);
  expect({ forC: { step: forC.step, host: forC.host, rows: forC.rows, diagnostic: forC.diagnostic },
    gate: store.showWorkspaceAccessGate, gateWorkspace: store.workspaceAccessGateSelectedId, connect: connectState(), backendUrl: store.backendUrl })
    .toEqual({ forC: { step: 1, host: '', rows: 0, diagnostic: false },
      gate: true, gateWorkspace: WORKSPACE_ID, connect: { showConnectModal: false, step: 1, host: '', rows: 0, diagnostic: false }, backendUrl: BASE });
});

it('a Connect list answered after sign-out never fills the next identity\'s chooser', async () => {
  await signIn(B);
  tower.memberships[B] = [WORKSPACE_ID];
  await store.connectToPgHost(BASE, 'Test Tower');
  let release;
  tower.holds.push(new Promise((resolve) => { release = resolve; }));
  const late = store.loadConnectWorkspaces();
  await vi.waitFor(() => expect(tower.holds).toHaveLength(0));
  await store.logout();
  await signIn(C);
  release();
  await late;
  expect({ session: store.session.npub, rows: store.connectWorkspaces.length, diagnostic: store.connectWorkspaceRequestDiagnostics?.attempts?.[0]?.signerNpub || null, busy: store.connectWorkspacesBusy })
    .toEqual({ session: C, rows: 0, diagnostic: null, busy: false });
});

it('B -> C -> B: an old B list answering after B returns neither fills rows nor ends the newer request', async () => {
  await signIn(B);
  tower.memberships[B] = [WORKSPACE_ID];
  await store.connectToPgHost(BASE, 'Test Tower');
  let releaseOld;
  tower.holds.push(new Promise((resolve) => { releaseOld = resolve; }));
  const old = store.loadConnectWorkspaces();
  await vi.waitFor(() => expect(tower.holds).toHaveLength(0));
  await store.logout();
  await signIn(C);
  await store.logout();
  await signIn(B);
  // Returning B opens Connect itself and starts a newer list (held).
  store.showWorkspaceAccessGate = false;
  store.openConnectModal({ explicit: true });
  let releaseNew;
  tower.holds.push(new Promise((resolve) => { releaseNew = resolve; }));
  store.connectHostUrl = BASE;
  const newer = store.loadConnectWorkspaces();
  await vi.waitFor(() => expect(tower.holds).toHaveLength(0));
  tower.memberships[B] = [];
  releaseOld();
  await old;
  expect({ rows: store.connectWorkspaces.length, diagnostic: store.connectWorkspaceRequestDiagnostics, busy: store.connectWorkspacesBusy })
    .toEqual({ rows: 0, diagnostic: null, busy: true });
  tower.memberships[B] = [WORKSPACE_ID];
  releaseNew();
  await newer;
  expect({ rows: store.connectWorkspaces.length, signer: store.connectWorkspaceRequestDiagnostics?.attempts?.[0]?.signerNpub, busy: store.connectWorkspacesBusy })
    .toEqual({ rows: 1, signer: B, busy: false });
});

it('a hosted signup config answered after sign-out is not restored for the next identity; uninterrupted it is applied', async () => {
  await signIn(B);
  tower.hosted.config = { tower_public_base_url: BASE, hosted: true };
  let release;
  tower.hosted.hold = new Promise((resolve) => { release = resolve; });
  const connecting = store.connectToPgHost(BASE, 'Test Tower');
  await vi.waitFor(() => expect(tower.hosted.hold).toBeNull());
  await store.logout();
  await signIn(C);
  release();
  await connecting;
  expect({ session: store.session.npub, hostedConfig: store.connectHostedConfig, host: store.connectHostUrl || '', step: store.connectStep, busy: store.connectHostBusy })
    .toEqual({ session: C, hostedConfig: null, host: '', step: 1, busy: false });
  // The same identity, uninterrupted: the matching hosted config is applied as before.
  await store.connectToPgHost(BASE, 'Test Tower');
  expect({ hostedConfig: store.connectHostedConfig, host: store.connectHostUrl, step: store.connectStep })
    .toEqual({ hostedConfig: { tower_public_base_url: BASE, hosted: true }, host: BASE, step: 2 });
});

it('the same identity keeps a Connect it is using: late discovery does not replace it', async () => {
  await signIn(B);
  tower.memberships[B] = [WORKSPACE_ID];
  store.openConnectModal({ explicit: true });
  await store.connectToPgHost(BASE, 'Test Tower');
  await store.loadRemoteWorkspaces();
  expect({ gate: store.showWorkspaceAccessGate, connect: connectState() })
    .toEqual({ gate: false, connect: { showConnectModal: true, step: 2, host: BASE, rows: 1, diagnostic: true } });
});
