import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nip19 } from 'nostr-tools';

// Connect create/select registration verification against a local disposable
// Tower: the real nstack-agent-discovery and tower-transport run, and only the
// network (global fetch), signer and descriptor/me reads are stubbed.
vi.mock('../src/auth/nostr.js', () => ({ createNip98AuthHeader: vi.fn(async () => 'Nostr fixture') }));
vi.mock('../src/backend-mode.js', () => ({ isTowerPgBackendMode: vi.fn(() => true) }));
vi.mock('../src/hosted-workspace-signup.js', () => ({ hostedSignupConfig: vi.fn(), hostedSignupIntent: vi.fn(), submitHostedSignup: vi.fn() }));
vi.mock('../src/api.js', () => ({
  setBaseUrl: vi.fn(), createTowerPgAdminWorkspace: vi.fn(), createTowerPgWorkspaceScope: vi.fn(), createTowerPgScopeChannel: vi.fn(),
  createWorkspace: vi.fn(), getWorkspaces: vi.fn(), getTowerPgService: vi.fn(), listTowerPgWorkspaces: vi.fn(),
  getTowerPgWorkspaceDescriptor: vi.fn(), getTowerPgWorkspaceMe: vi.fn(),
}));

const tower = nip19.npubEncode('31'.repeat(32));
const workspaceService = nip19.npubEncode('32'.repeat(32));
const owner = nip19.npubEncode('33'.repeat(32));
const app = nip19.npubEncode('34'.repeat(32));
const workspaceId = '8f6b2c1e-4d3a-4b5c-9e7f-0a1b2c3d4e5f';
const identity = { tower_service_npub: tower, workspace_service_npub: workspaceService, workspace_owner_npub: owner, workspace_id: workspaceId, app_npub: app };
const descriptorFor = (base) => ({ type: 'wingman_workspace_locator', version: 1, tower_base_url: base, identity, label: 'Pilot', capabilities: ['pg_scopes'], links: {} });
const registration = () => new Response(JSON.stringify({ identity, registration: { installed: true, enabled: true, app_npub: app } }), { headers: { 'Content-Type': 'application/json' } });

async function setup(base) {
  const api = await import('../src/api.js');
  api.getTowerPgWorkspaceDescriptor.mockResolvedValue(descriptorFor(base));
  api.getTowerPgWorkspaceMe.mockResolvedValue({ npub: owner, workspace_id: workspaceId });
  const { connectSettingsManagerMixin } = await import('../src/connect-settings-manager.js');
  const store = { session: { npub: owner }, connectHostUrl: base, backendUrl: '', connectWorkspacesError: null, connectWorkspacesBusy: false };
  Object.defineProperties(store, Object.getOwnPropertyDescriptors(connectSettingsManagerMixin));
  store.rememberVerifiedPgWorkspace = vi.fn(async () => ({ workspaceKey: 'pilot-key' }));
  store.selectWorkspace = vi.fn(async () => {});
  return { api, store };
}

describe('pilot-only loopback Tower registration verification', () => {
  let fetch;
  beforeEach(() => { vi.resetModules(); fetch = vi.fn(async () => registration()); vi.stubGlobal('fetch', fetch); });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('pilot build: Select verifies through the real registry fetch on http://127.0.0.1', async () => {
    vi.stubEnv('VITE_E1_PILOT', '1');
    const { store } = await setup('http://127.0.0.1:47918');
    await expect(store.connectSelectPgWorkspace({ workspaceId, appNpub: app })).resolves.toEqual({ workspaceKey: 'pilot-key' });
    expect(store.connectWorkspacesError).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(`http://127.0.0.1:47918/api/v4/flightdeck-pg/workspaces/${workspaceId}/app-registration`);
    expect(init).toMatchObject({ credentials: 'omit', redirect: 'error', headers: { Authorization: 'Nostr fixture' } });
    expect(store.selectWorkspace).toHaveBeenCalledWith('pilot-key', { pgVerified: true });
  });

  it.each(['http://localhost:47918', 'http://[::1]:47918'])('pilot build: Create (descriptor connect) verifies on %s', async (base) => {
    vi.stubEnv('VITE_E1_PILOT', '1');
    const { store } = await setup(base);
    await store.connectWithPgDescriptor(JSON.stringify(descriptorFor(base)));
    expect(fetch.mock.calls[0][0]).toBe(`${base}/api/v4/flightdeck-pg/workspaces/${workspaceId}/app-registration`);
    expect(store.selectWorkspace).toHaveBeenCalled();
  });

  it('production build keeps HTTPS-only validation for loopback http', async () => {
    vi.stubEnv('VITE_E1_PILOT', '');
    const { store } = await setup('http://127.0.0.1:47918');
    expect(await store.connectSelectPgWorkspace({ workspaceId, appNpub: app })).toBeUndefined();
    expect(store.connectWorkspacesError).toMatch(/Enter a root HTTPS nStack address/);
    expect(fetch).not.toHaveBeenCalled();
    expect(store.selectWorkspace).not.toHaveBeenCalled();
  });

  it('production and pilot builds still verify https Towers', async () => {
    for (const flag of ['', '1']) {
      vi.resetModules(); fetch.mockClear(); vi.stubEnv('VITE_E1_PILOT', flag);
      const { store } = await setup('https://tower.example');
      await store.connectSelectPgWorkspace({ workspaceId, appNpub: app });
      expect(fetch.mock.calls[0][0]).toBe(`https://tower.example/api/v4/flightdeck-pg/workspaces/${workspaceId}/app-registration`);
    }
  });
});

describe('nstackPilotLoopbackOrigin and the registration opt-in', () => {
  const pilot = { VITE_E1_PILOT: '1' };
  beforeEach(() => vi.resetModules());

  it('accepts only strict root http loopback origins in pilot builds', async () => {
    const { nstackPilotLoopbackOrigin } = await import('../src/nstack-agent-discovery.js');
    for (const value of ['http://127.0.0.1:47918', 'http://127.0.0.1:47918/', 'http://localhost:3000', 'http://[::1]:8080', 'http://127.0.0.1']) {
      expect(nstackPilotLoopbackOrigin(value, { env: pilot })).toBe(new URL(value).origin);
    }
    for (const value of [
      'http://tower.example', 'http://10.0.0.5:47918', 'http://127.0.0.2:47918', 'http://localhost.example:47918', 'http://0.0.0.0:47918',
      'https://127.0.0.1:47918', 'http://127.0.0.1:47918/api', 'http://127.0.0.1:47918/api/', 'http://u:p@127.0.0.1:47918', 'http://u@127.0.0.1:47918',
      'http://127.0.0.1:47918/?x=1', 'http://127.0.0.1:47918?', 'http://127.0.0.1:47918/#f', 'http://127.0.0.1:47918#', 'http://127.0.0.1:47918//',
      'http://LOCALHOST:47918', 'http://2130706433:47918', 'ws://127.0.0.1:47918', '', null,
    ]) expect(nstackPilotLoopbackOrigin(value, { env: pilot }), String(value)).toBeNull();
    // Surrounding whitespace is trimmed exactly as the HTTPS rule does.
    expect(nstackPilotLoopbackOrigin(' http://127.0.0.1:47918 ', { env: pilot })).toBe('http://127.0.0.1:47918');
    expect(nstackPilotLoopbackOrigin('http://127.0.0.1:47918', { env: {} })).toBeNull();
    expect(nstackPilotLoopbackOrigin('http://127.0.0.1:47918', { env: { VITE_E1_PILOT: 'true' } })).toBeNull();
  });

  it('registration uses loopback http only with both the opt-in and the pilot flag', async () => {
    const { requireRegisteredAmbulandoApp, nstackHttpsOrigin } = await import('../src/nstack-agent-discovery.js');
    const base = { appNpub: app, workspaceId, towerNpub: tower, authHeader: async () => 'Nostr fixture' };
    const fetchImpl = vi.fn(async () => registration());
    await expect(requireRegisteredAmbulandoApp('http://127.0.0.1:47918', owner, { ...base, fetchImpl, env: pilot, pilotLoopbackHttp: true })).resolves.toMatchObject({ app_npub: app });
    for (const [origin, extra] of [
      ['http://127.0.0.1:47918', { env: pilot }],
      ['http://127.0.0.1:47918', { env: pilot, pilotLoopbackHttp: 'yes' }],
      ['http://127.0.0.1:47918', { env: {}, pilotLoopbackHttp: true }],
      ['http://tower.example', { env: pilot, pilotLoopbackHttp: true }],
      ['http://127.0.0.1:47918/api', { env: pilot, pilotLoopbackHttp: true }],
      ['http://u:p@127.0.0.1:47918', { env: pilot, pilotLoopbackHttp: true }],
      ['http://127.0.0.1:47918/?x=1', { env: pilot, pilotLoopbackHttp: true }],
      ['http://127.0.0.1:47918/#f', { env: pilot, pilotLoopbackHttp: true }],
    ]) {
      await expect(requireRegisteredAmbulandoApp(origin, owner, { ...base, fetchImpl, ...extra }), origin).rejects.toMatchObject({ code: 'endpoint_invalid' });
    }
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Discovery and Agent Space keep the unchanged HTTPS rule.
    expect(() => nstackHttpsOrigin('http://127.0.0.1:47918')).toThrow(/root HTTPS/);
  });
});
