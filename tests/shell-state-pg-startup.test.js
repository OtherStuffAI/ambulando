import { beforeEach, describe, expect, it, vi } from 'vitest';

const getSettings = vi.fn();
const openWorkspaceDb = vi.fn();
const setBaseUrl = vi.fn();
const tryAutoLoginFromStorage = vi.fn();
const pubkeyToNpub = vi.fn();
const setActiveSessionNpub = vi.fn();
const isTowerPgBackendMode = vi.fn(() => true);

vi.mock('../src/backend-mode.js', () => ({
  isTowerPgBackendMode,
}));

vi.mock('../src/version-check.js', () => ({
  getRunningBuildId: vi.fn(() => 'test-build'),
}));

vi.mock('../src/db.js', () => ({
  getSettings,
  hasWorkspaceDb: vi.fn(() => false),
  openWorkspaceDb,
  closeWorkspaceDb: vi.fn(),
}));

vi.mock('../src/api.js', () => ({
  registerWorkspaceKey: vi.fn().mockResolvedValue(undefined),
  setBaseUrl,
}));

vi.mock('../src/auth/nostr.js', () => ({
  signLoginEvent: vi.fn(),
  getPubkeyFromEvent: vi.fn(),
  pubkeyToNpub,
  tryAutoLoginFromStorage,
  clearAutoLogin: vi.fn(),
  setAutoLogin: vi.fn(),
  hasExtensionSigner: vi.fn(() => true),
  waitForExtensionSigner: vi.fn().mockResolvedValue(true),
}));

vi.mock('../src/crypto/group-keys.js', () => ({
  setActiveSessionNpub,
  clearCryptoContext: vi.fn(),
}));

vi.mock('../src/crypto/workspace-keys.js', () => ({
  bootstrapWorkspaceSessionKey: vi.fn().mockResolvedValue(null),
  clearActiveWorkspaceKey: vi.fn(),
  getActiveWorkspaceKey: vi.fn(() => null),
  getActiveWorkspaceKeyNpub: vi.fn(() => ''),
  markCachedWorkspaceKeyRegistered: vi.fn().mockResolvedValue(undefined),
  markWorkspaceKeyRegistered: vi.fn(),
}));

vi.mock('../src/workspace-manager.js', () => ({
  guessDefaultBackendUrl: vi.fn(() => 'https://default.example'),
}));

function installWindow() {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = {
    location: { href: 'https://flightdeck.example/flight-deck' },
    history: { replaceState: vi.fn(), pushState: vi.fn(), state: null },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  globalThis.document = {
    title: '',
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  };
  return () => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  };
}

function attachStartupStubs(shell) {
  shell.startExtensionSignerWatch = vi.fn();
  shell.initCommandPaletteShortcuts = vi.fn();
  shell.initDocCommentConnector = vi.fn();
  shell.startSharedLiveQueries = vi.fn();
  shell.activateCachedWorkspace = vi.fn().mockResolvedValue(true);
  shell.loadTowerTransportSettings = vi.fn();
  shell.resolveChatProfile = vi.fn();
  shell.rememberPeople = vi.fn().mockResolvedValue(undefined);
  shell.filterKnownWorkspacesForActiveSession = vi.fn();
  shell.discoverPgOnboardingAnnouncements = vi.fn().mockResolvedValue(undefined);
  shell.discoverPgWorkspaceSelfIndex = vi.fn().mockResolvedValue(undefined);
  shell.updateWorkspaceBootstrapPrompt = vi.fn();
  shell.openConnectModal = vi.fn();
  shell.hydrateKnownWorkspaceProfiles = vi.fn().mockResolvedValue(undefined);
  shell.loadRemoteWorkspaces = vi.fn().mockResolvedValue([]);
  shell.prepareWorkspaceAccessGate = vi.fn(() => false);
  shell.tryRecoverWorkspace = vi.fn().mockResolvedValue(undefined);
  shell.ensureBackgroundSync = vi.fn();
}

async function flushStartupTail() {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('shell PG startup restore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isTowerPgBackendMode.mockReturnValue(true);
    tryAutoLoginFromStorage.mockResolvedValue({ pubkey: 'user-pubkey', method: 'extension' });
    pubkeyToNpub.mockResolvedValue('npub1user');
  });

  it('waits for auto-login before selecting and bootstrapping a saved PG workspace', async () => {
    const restoreGlobals = installWindow();
    try {
      const { createShellState } = await import('../src/shell-state.js');
      const workspace = {
        workspaceKey: 'pg:npub1user::tower:npub1tower::workspace:npub1workspace::app:flightdeck_pg::id:workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        workspaceServiceNpub: 'npub1workspace',
        towerServiceNpub: 'npub1tower',
        workspaceId: 'workspace-1',
        appNpub: 'flightdeck_pg',
        pgSessionNpub: 'npub1user',
        pgBackendMode: true,
        directHttpsUrl: 'https://tower.example',
      };
      getSettings.mockResolvedValue({
        backendUrl: 'https://tower.example',
        currentWorkspaceKey: workspace.workspaceKey,
        currentWorkspaceOwnerNpub: workspace.workspaceOwnerNpub,
        knownWorkspaces: [workspace],
      });
      const shell = createShellState();
      attachStartupStubs(shell);
      const selectSessions = [];
      const bootstrapSessions = [];
      shell.selectWorkspace = vi.fn(async function selectWorkspace() {
        selectSessions.push(this.session?.npub || '');
      });
      shell.bootstrapSelectedWorkspace = vi.fn(async function bootstrapSelectedWorkspace() {
        bootstrapSessions.push(this.session?.npub || '');
      });

      await shell.init();
      await flushStartupTail();

      expect(tryAutoLoginFromStorage).toHaveBeenCalled();
      expect(openWorkspaceDb).not.toHaveBeenCalled();
      expect(shell.activateCachedWorkspace).not.toHaveBeenCalled();
      expect(selectSessions).toEqual(['npub1user', 'npub1user']);
      expect(bootstrapSessions).toEqual(['npub1user', 'npub1user']);
      expect(selectSessions).not.toContain('');
      expect(setActiveSessionNpub).toHaveBeenCalledWith('npub1user');
    } finally {
      restoreGlobals();
    }
  });

  it('does not select a saved PG workspace when refresh has no restored signer session', async () => {
    const restoreGlobals = installWindow();
    try {
      const { createShellState } = await import('../src/shell-state.js');
      const workspace = {
        workspaceKey: 'pg:npub1user::tower:npub1tower::workspace:npub1workspace::app:flightdeck_pg::id:workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        workspaceServiceNpub: 'npub1workspace',
        towerServiceNpub: 'npub1tower',
        workspaceId: 'workspace-1',
        appNpub: 'flightdeck_pg',
        pgSessionNpub: 'npub1user',
        pgBackendMode: true,
        directHttpsUrl: 'https://tower.example',
      };
      getSettings.mockResolvedValue({
        backendUrl: 'https://tower.example',
        currentWorkspaceKey: workspace.workspaceKey,
        currentWorkspaceOwnerNpub: workspace.workspaceOwnerNpub,
        knownWorkspaces: [workspace],
      });
      tryAutoLoginFromStorage.mockResolvedValue(null);
      const shell = createShellState();
      attachStartupStubs(shell);
      shell.selectWorkspace = vi.fn();
      shell.bootstrapSelectedWorkspace = vi.fn();

      await shell.init();
      await flushStartupTail();

      expect(shell.selectWorkspace).not.toHaveBeenCalled();
      expect(shell.bootstrapSelectedWorkspace).not.toHaveBeenCalled();
      expect(openWorkspaceDb).not.toHaveBeenCalled();
      expect(shell.activateCachedWorkspace).not.toHaveBeenCalled();
    } finally {
      restoreGlobals();
    }
  });

  it('keeps the retained cache detached while authentication is pending', async () => {
    const restoreGlobals = installWindow();
    try {
      const { createShellState } = await import('../src/shell-state.js');
      const workspace = {
        workspaceKey: 'pg:npub1user::tower:npub1tower::workspace:npub1workspace::app:flightdeck_pg::id:workspace-1',
        workspaceOwnerNpub: 'npub1owner',
        workspaceServiceNpub: 'npub1workspace',
        towerServiceNpub: 'npub1tower',
        workspaceId: 'workspace-1',
        appNpub: 'flightdeck_pg',
        pgSessionNpub: 'npub1user',
        pgBackendMode: true,
        directHttpsUrl: 'https://tower.example',
      };
      getSettings.mockResolvedValue({
        backendUrl: 'https://tower.example',
        currentWorkspaceKey: workspace.workspaceKey,
        currentWorkspaceOwnerNpub: workspace.workspaceOwnerNpub,
        knownWorkspaces: [workspace],
      });
      let finishAuthentication;
      tryAutoLoginFromStorage.mockReturnValue(new Promise(resolve => { finishAuthentication = resolve; }));
      const shell = createShellState();
      attachStartupStubs(shell);
      shell.scopes = [];
      shell.channels = [];
      shell.startWorkspaceLiveQueries = vi.fn();
      shell.activateCachedWorkspace = vi.fn(async function activateCache() {
        this.scopes = [{ record_id: 'cached-scope' }];
        this.channels = [{ record_id: 'cached-channel' }];
        this.startWorkspaceLiveQueries();
        return true;
      });
      shell.selectWorkspace = vi.fn();
      shell.bootstrapSelectedWorkspace = vi.fn();

      const initializing = shell.init();
      await vi.waitFor(() => expect(tryAutoLoginFromStorage).toHaveBeenCalled());
      expect(shell.activateCachedWorkspace).not.toHaveBeenCalled();
      expect(openWorkspaceDb).not.toHaveBeenCalled();
      expect(shell.scopes).toEqual([]);
      expect(shell.channels).toEqual([]);
      expect(shell.startWorkspaceLiveQueries).not.toHaveBeenCalled();
      expect(shell.session).toBeNull();

      finishAuthentication(null);
      await initializing;
      await flushStartupTail();
      expect(shell.scopes).toHaveLength(0);
      expect(shell.channels).toHaveLength(0);
    } finally {
      restoreGlobals();
    }
  });
});

it('keeps PG actor auth and never registers through the legacy workspace directory', async () => {
  const { createShellState } = await import('../src/shell-state.js');
  const { bootstrapWorkspaceSessionKey, clearActiveWorkspaceKey } = await import('../src/crypto/workspace-keys.js');
  const { registerWorkspaceKey } = await import('../src/api.js');
  const shell = createShellState();
  shell.currentWorkspace = { workspaceServiceNpub: 'npub1pgservice', workspaceId: 'pg-workspace' };
  shell.session = { npub: 'npub1actor' };
  shell.backendUrl = 'https://tower.example';
  await shell.ensureWorkspaceSessionKey();
  await shell.ensureWorkspaceSessionKey();
  expect(clearActiveWorkspaceKey).toHaveBeenCalledTimes(2);
  expect(bootstrapWorkspaceSessionKey).not.toHaveBeenCalled();
  expect(registerWorkspaceKey).not.toHaveBeenCalled();
});

it('retains registered legacy delegation bootstrap', async () => {
  const { createShellState } = await import('../src/shell-state.js');
  const { bootstrapWorkspaceSessionKey } = await import('../src/crypto/workspace-keys.js');
  const { registerWorkspaceKey } = await import('../src/api.js');
  isTowerPgBackendMode.mockReturnValue(false);
  try {
    const shell = createShellState();
    shell.workspaceOwnerNpub = 'npub1legacy';
    shell.session = { npub: 'npub1actor' };
    shell.backendUrl = 'https://tower.example';
    bootstrapWorkspaceSessionKey.mockImplementationOnce(async ({ onRegister }) => onRegister({}, { npub: 'npub1delegated' }));
    await shell.ensureWorkspaceSessionKey();
    expect(registerWorkspaceKey).toHaveBeenCalledWith({ workspace_owner_npub: 'npub1legacy', ws_key_npub: 'npub1delegated' });
  } finally { isTowerPgBackendMode.mockReturnValue(true); }
});

describe('shell PG restore never picks the first of several workspaces', () => {
  const entry = (n, { owner = 'npub1owner', session = 'npub1user' } = {}) => ({
    workspaceKey: `pg:${session}::tower:npub1tower::workspace:npub1ws${n}::app:flightdeck_pg::id:workspace-${n}`,
    workspaceOwnerNpub: owner,
    workspaceServiceNpub: `npub1ws${n}`,
    towerServiceNpub: 'npub1tower',
    workspaceId: `workspace-${n}`,
    appNpub: 'flightdeck_pg',
    pgSessionNpub: session,
    pgBackendMode: true,
    directHttpsUrl: 'https://tower.example',
  });

  beforeEach(() => {
    vi.clearAllMocks();
    isTowerPgBackendMode.mockReturnValue(true);
    tryAutoLoginFromStorage.mockResolvedValue({ pubkey: 'user-pubkey', method: 'extension' });
    pubkeyToNpub.mockResolvedValue('npub1user');
  });

  async function start(settings) {
    const restoreGlobals = installWindow();
    try {
      const { createShellState } = await import('../src/shell-state.js');
      getSettings.mockResolvedValue({ backendUrl: 'https://tower.example', ...settings });
      const shell = createShellState();
      attachStartupStubs(shell);
      shell.prepareWorkspaceAccessGate = vi.fn(function prepare() {
        if (this.selectedWorkspaceKey || this.knownWorkspaces.length < 2) return false;
        this.showWorkspaceAccessGate = true;
        return true;
      });
      shell.selectWorkspace = vi.fn(async function selectWorkspace(key) { this.selectedWorkspaceKey = key; });
      shell.bootstrapSelectedWorkspace = vi.fn();
      await shell.init();
      await flushStartupTail();
      return shell;
    } finally {
      restoreGlobals();
    }
  }

  it('several workspaces with only an owner remembered: no selection, the access gate decides, Connect is not forced', async () => {
    const shell = await start({ currentWorkspaceKey: '', currentWorkspaceOwnerNpub: 'npub1owner', knownWorkspaces: [entry(1), entry(2), entry(3)] });
    expect(shell.selectWorkspace).not.toHaveBeenCalled();
    expect(shell.bootstrapSelectedWorkspace).not.toHaveBeenCalled();
    expect(shell.selectedWorkspaceKey).toBe('');
    expect(shell.prepareWorkspaceAccessGate).toHaveBeenCalled();
    expect(shell.showWorkspaceAccessGate).toBe(true);
    expect(shell.openConnectModal).not.toHaveBeenCalled();
  });

  it('reload before a choice (or after the escape, which persists no key) shows the gate again, never the first workspace', async () => {
    const list = [entry(1), entry(2)];
    const shell = await start({ currentWorkspaceKey: '', currentWorkspaceOwnerNpub: '', knownWorkspaces: list });
    expect(shell.selectWorkspace).not.toHaveBeenCalled();
    expect(shell.showWorkspaceAccessGate).toBe(true);
    expect(shell.selectedWorkspaceKey).toBe('');
  });

  it('an exact remembered key among several is restored exactly', async () => {
    const list = [entry(1), entry(2), entry(3)];
    const shell = await start({ currentWorkspaceKey: list[2].workspaceKey, currentWorkspaceOwnerNpub: 'npub1owner', knownWorkspaces: list });
    expect(shell.selectWorkspace).toHaveBeenCalled();
    expect(shell.selectWorkspace.mock.calls.every(([key]) => key === list[2].workspaceKey)).toBe(true);
    expect(shell.showWorkspaceAccessGate).toBe(false);
  });

  it('a single known workspace is still restored', async () => {
    const shell = await start({ currentWorkspaceKey: '', currentWorkspaceOwnerNpub: '', knownWorkspaces: [entry(5)] });
    expect(shell.selectWorkspace).toHaveBeenCalledWith(entry(5).workspaceKey, { refresh: false });
    expect(shell.showWorkspaceAccessGate).toBe(false);
  });

  it('another signer\'s cached workspaces never count: this signer\'s only workspace is restored', async () => {
    const own = entry(9);
    const shell = await start({ currentWorkspaceKey: '', currentWorkspaceOwnerNpub: '', knownWorkspaces: [entry(1, { session: 'npub1other' }), entry(2, { session: 'npub1other' }), own] });
    expect(shell.selectWorkspace).toHaveBeenCalled();
    expect(shell.selectWorkspace.mock.calls.every(([key]) => key === own.workspaceKey)).toBe(true);
  });
});
