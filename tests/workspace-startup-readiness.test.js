// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  beginWorkspaceStartup,
  isWorkspaceStartupPending,
  ownsWorkspaceStartup,
  resetWorkspaceStartup,
  settleWorkspaceStartup,
} from '../src/workspace-startup-readiness.js';

// The composed app store's effective init (the shell init) re-selects the restored workspace after a
// deferred remote workspace list. That re-selection bumps the selection generation, so a manual full sync
// begun before it is aborted by the workspace-current guard. Only Alpine, the network and the workspace
// selection/list/bootstrap steps are stubbed; the deferred remote list is held open by the test.
const net = vi.hoisted(() => ({ stores: new Map(), calls: [], signLogin: null }));
vi.mock('alpinejs', () => ({ default: { start: vi.fn(), store: vi.fn((name, value) => {
  if (value) net.stores.set(name, value);
  return net.stores.get(name);
}) } }));
vi.mock('../src/tower-transport.js', async original => ({ ...(await original()),
  towerFetch: async (url) => {
    net.calls.push(new URL(String(url)).pathname);
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  },
  getTowerTransport: () => ({ mode: 'public' }),
}));
// Interactive login signs through the signer; without one set by a test it fails as in a browser with none.
vi.mock('../src/auth/nostr.js', async original => ({ ...(await original()),
  signLoginEvent: async () => {
    if (!net.signLogin) throw new Error('No NIP-07 browser extension found.');
    return net.signLogin();
  },
  getPubkeyFromEvent: (event) => event.pubkey,
}));

const NPUB = 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5';
// A PG workspace's key is derived from its identity during normalization.
const WORKSPACE = {
  workspaceId: '4ca4b943-fedb-4f89-aafc-a39e016a42cb', workspaceOwnerNpub: NPUB, towerServiceNpub: NPUB, workspaceServiceNpub: NPUB, pgBackendMode: true, pgSessionNpub: NPUB,
};

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flush() {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

async function bootComposed({ restoredSession = true } = {}) {
  vi.stubEnv('VITE_E1_PILOT', '1');
  net.calls = [];
  const { initApp } = await import('../src/app.js');
  initApp();
  const store = net.stores.get('chat');
  // Only the init's remote list is held open; any later call (an interactive login) resolves at once.
  const remoteList = deferred();
  let remoteListCalls = 0;
  const selections = [];
  Object.assign(store, {
    maybeAutoLogin: vi.fn(async function autoLogin() {
      if (!restoredSession) return;
      this.session = { npub: NPUB, pubkey: 'a'.repeat(64), method: 'extension' };
      this.mergeKnownWorkspaces([{ ...WORKSPACE }]);
      this.selectedWorkspaceKey = this.knownWorkspaces[0].workspaceKey;
    }),
    selectWorkspace: vi.fn(async function select(key) {
      this._workspaceSelectionGeneration = (this._workspaceSelectionGeneration || 0) + 1;
      this.selectedWorkspaceKey = key;
      this.localWorkspaceCoreLoadedForKey = key;
      selections.push(this._workspaceSelectionGeneration);
    }),
    bootstrapSelectedWorkspace: vi.fn(async () => {}),
    hydrateKnownWorkspaceProfiles: vi.fn(async () => {}),
    loadRemoteWorkspaces: vi.fn(() => (remoteListCalls++ === 0 ? remoteList.promise : Promise.resolve())),
    discoverPgOnboardingAnnouncements: vi.fn(async () => {}),
    discoverPgWorkspaceSelfIndex: vi.fn(async () => {}),
    persistWorkspaceSettings: vi.fn(async () => {}),
    resumeNewUserOnboarding: vi.fn(async () => false),
    prepareWorkspaceAccessGate: vi.fn(() => false),
    openConnectModal: vi.fn(),
    ensureBackgroundSync: vi.fn(),
    syncNow: vi.fn(async () => {}),
  });
  await store.init();
  return { store, remoteList, selections };
}

afterEach(() => {
  const store = net.stores.get('chat');
  if (store?.popstateHandler) {
    window.removeEventListener('popstate', store.popstateHandler);
    window.removeEventListener('hashchange', store.popstateHandler);
  }
  vi.unstubAllEnvs();
  net.signLogin = null;
  window.history.replaceState(null, '', '/');
});

/** Calls that select, gate, bootstrap or start background sync, plus the selection generation. */
function workspaceMutations(store) {
  return {
    select: store.selectWorkspace.mock.calls.length,
    bootstrap: store.bootstrapSelectedWorkspace.mock.calls.length,
    gate: store.prepareWorkspaceAccessGate.mock.calls.length,
    connect: store.openConnectModal.mock.calls.length,
    backgroundSync: store.ensureBackgroundSync.mock.calls.length,
    generation: store._workspaceSelectionGeneration || 0,
  };
}

describe('startup workspace readiness in the composed app init', () => {
  it('stays pending through the deferred remote list and re-selection, then settles bound to the selected context', { timeout: 30000 }, async () => {
    const { store, remoteList, selections } = await bootComposed();
    expect(store.workspaceStartup.state).toBe('pending');
    expect(store.isWorkspaceStartupPending()).toBe(true);
    expect(store.knownWorkspaces[0].workspaceKey).toBeTruthy();
    // The synchronous restore has selected once; the deferred re-selection has not run yet.
    const beforeDeferred = selections.length;

    remoteList.resolve();
    await flush();
    expect(selections).toHaveLength(beforeDeferred + 1);
    expect(selections.at(-1)).toBeGreaterThan(selections[beforeDeferred - 1] ?? 0);
    expect(store.workspaceStartup).toMatchObject({
      state: 'settled',
      outcome: 'workspace-loaded',
      phase: 'init',
      sessionNpub: NPUB,
      workspaceKey: store.knownWorkspaces[0].workspaceKey,
      workspaceId: WORKSPACE.workspaceId,
      generation: selections.at(-1),
    });
    expect(store.isWorkspaceStartupPending()).toBe(false);
  });

  it('Check access before startup settles makes no request and starts no sync; after it settles it runs once', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed();
    const e1Run = vi.spyOn(store, 'e1Run').mockResolvedValue({ state: 'current' });

    expect(await store.syncE1Access()).toBeNull();
    expect(e1Run).not.toHaveBeenCalled();
    expect(store.syncNow).not.toHaveBeenCalled();
    expect(store.e1PanelBusy).toBe(false);
    expect(store.e1PanelError).toMatch(/still loading/);
    expect(net.calls.some((path) => path.includes('/encryption/'))).toBe(false);

    remoteList.resolve();
    await flush();
    await store.syncE1Access();
    expect(e1Run).toHaveBeenCalledTimes(1);
    expect(e1Run.mock.calls[0][0]).toBe('Check access');
  });

  it('a failed deferred refresh settles terminally as failed, never as a loaded workspace', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed();
    remoteList.reject(new Error('offline'));
    await flush();
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'failed' });
    expect(store.isWorkspaceStartupPending()).toBe(false);
  });

  it('the access gate settles startup as access-gate', { timeout: 30000 }, async () => {
    const { store, remoteList, selections } = await bootComposed();
    store.prepareWorkspaceAccessGate = vi.fn(function gate() { this.showWorkspaceAccessGate = true; return true; });
    const beforeDeferred = selections.length;
    remoteList.resolve();
    await flush();
    expect(selections).toHaveLength(beforeDeferred);
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'access-gate' });
  });

  it('a startup completion that finishes after logout cannot mark the signed-out context ready', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed();
    const { detachLoggedOutWorkspace } = await import('../src/shell-state.js');
    detachLoggedOutWorkspace(store);
    expect(store.workspaceStartup.state).toBe('idle');
    remoteList.resolve();
    await flush();
    expect(store.workspaceStartup.state).toBe('idle');
  });

  it('a login that starts while startup is pending owns readiness; the stale startup completion is ignored', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed();
    // No signer exists in this environment, so the login fails after it has taken over readiness.
    await store.login('extension');
    expect(store.loginError).toBeTruthy();
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'failed', phase: 'login' });
    const loginToken = store.workspaceStartup.token;
    remoteList.resolve();
    await flush();
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'failed', phase: 'login', token: loginToken });
  });
});

describe('a superseded startup chain never mutates the newer context', () => {
  it('after a login settles, the old init releasing its remote list neither re-selects, bootstraps, bumps the generation nor changes readiness', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed();
    const { nip19 } = await import('nostr-tools');
    const pubkey = nip19.decode(NPUB).data;
    net.signLogin = async () => ({ pubkey, kind: 27235, tags: [], content: '', created_at: 1, id: 'f'.repeat(64), sig: 'e'.repeat(128) });

    await store.login('extension');
    expect(store.loginError).toBeNull();
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'workspace-loaded', phase: 'login' });
    const ready = { ...store.workspaceStartup };
    const before = workspaceMutations(store);
    expect(ready.generation).toBe(before.generation);

    remoteList.resolve();
    await flush();
    expect(workspaceMutations(store)).toEqual(before);
    expect(store.workspaceStartup).toEqual(ready);

    const e1Run = vi.spyOn(store, 'e1Run').mockResolvedValue({ state: 'current' });
    await store.syncE1Access();
    expect(e1Run).toHaveBeenCalledTimes(1);
  });

  it('after logout, the old init releasing its remote list makes no selection, gate, bootstrap or background sync', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed();
    await store.logout();
    expect(store.workspaceStartup.state).toBe('idle');
    const before = workspaceMutations(store);

    remoteList.resolve();
    await flush();
    expect(workspaceMutations(store)).toEqual(before);
    expect(store.workspaceStartup.state).toBe('idle');
  });
});

describe('a superseded interactive login stops before selection', () => {
  it('logout while a login awaits its remote list: the old login neither restores the session, selects, bootstraps nor starts background sync', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed({ restoredSession: false });
    remoteList.resolve();
    await flush();
    const loginList = deferred();
    store.loadRemoteWorkspaces = vi.fn(() => loginList.promise);
    store.mergeKnownWorkspaces([{ ...WORKSPACE }]);
    const { nip19 } = await import('nostr-tools');
    const pubkey = nip19.decode(NPUB).data;
    net.signLogin = async () => ({ pubkey, kind: 27235, tags: [], content: '', created_at: 1, id: 'f'.repeat(64), sig: 'e'.repeat(128) });

    const login = store.login('extension');
    await vi.waitFor(() => expect(store.loadRemoteWorkspaces).toHaveBeenCalledTimes(1));
    await store.logout();
    const before = workspaceMutations(store);
    loginList.resolve();
    await login;
    expect(workspaceMutations(store)).toEqual(before);
    expect(store.session).toBeNull();
    expect(store.workspaceStartup.state).toBe('idle');
  });
});

describe('the startup record is a snapshot; later selection is not startup', () => {
  it('fresh login with no workspace, then Connect selects one: Check access runs, the record still describes the login', { timeout: 30000 }, async () => {
    const { store, remoteList } = await bootComposed({ restoredSession: false });
    remoteList.resolve();
    await flush();
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'signed-out', phase: 'init' });

    const { nip19 } = await import('nostr-tools');
    const pubkey = nip19.decode(NPUB).data;
    net.signLogin = async () => ({ pubkey, kind: 27235, tags: [], content: '', created_at: 1, id: 'f'.repeat(64), sig: 'e'.repeat(128) });
    await store.login('extension');
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'no-workspace', phase: 'login', workspaceId: '' });
    const loginRecord = { ...store.workspaceStartup };

    // Connect: an explicit post-startup selection, not a new startup phase.
    store.mergeKnownWorkspaces([{ ...WORKSPACE }]);
    await store.selectWorkspace(store.knownWorkspaces[0].workspaceKey);
    expect(store.currentWorkspace?.workspaceId).toBe(WORKSPACE.workspaceId);
    expect(store.workspaceStartup).toEqual(loginRecord);
    expect(store.isWorkspaceStartupPending()).toBe(false);

    const e1Run = vi.spyOn(store, 'e1Run').mockResolvedValue({ state: 'current' });
    await store.syncE1Access();
    expect(e1Run).toHaveBeenCalledTimes(1);
  });
});

describe('workspace startup readiness fences', () => {
  it('settles only the current pending phase, once', () => {
    const store = { session: { npub: NPUB } };
    const first = beginWorkspaceStartup(store, 'init');
    const second = beginWorkspaceStartup(store, 'login');
    expect(settleWorkspaceStartup(store, first, 'workspace-loaded')).toBe(false);
    expect(isWorkspaceStartupPending(store)).toBe(true);
    expect(settleWorkspaceStartup(store, second, 'no-workspace')).toBe(true);
    expect(settleWorkspaceStartup(store, second, 'failed')).toBe(false);
    expect(store.workspaceStartup).toMatchObject({ state: 'settled', outcome: 'no-workspace', phase: 'login' });
  });

  it('reset invalidates the pending phase', () => {
    const store = {};
    const token = beginWorkspaceStartup(store, 'init');
    resetWorkspaceStartup(store);
    expect(settleWorkspaceStartup(store, token)).toBe(false);
    expect(ownsWorkspaceStartup(store, token)).toBe(false);
    expect(store.workspaceStartup.state).toBe('idle');
  });

  it('outcome distinguishes signed-out, no workspace and an unloaded selection', () => {
    const settle = (fields) => {
      const store = { ...fields };
      settleWorkspaceStartup(store, beginWorkspaceStartup(store, 'init'));
      return store.workspaceStartup.outcome;
    };
    expect(settle({})).toBe('signed-out');
    expect(settle({ session: { npub: NPUB } })).toBe('no-workspace');
    expect(settle({ session: { npub: NPUB }, selectedWorkspaceKey: 'k', currentWorkspaceKey: 'k', localWorkspaceCoreLoadedForKey: '' })).toBe('workspace-unavailable');
  });
});
