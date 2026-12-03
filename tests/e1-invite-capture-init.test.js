// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

// A recipient opens `…/#e1-invite=<token>`. The composed app store's lifecycle init (the shell init wins
// over earlier store definitions) must capture the fragment before route sync can rewrite the URL. Route
// sync keeps only `#drive?` hashes, so an uncaptured invite is lost. Only Alpine and the network are stubbed;
// assertions use booleans and the public workspace UUID, never the token or its secret.
const net = vi.hoisted(() => ({ stores: new Map(), calls: [] }));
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

const { encodeE1InviteToken } = await import('../src/e1/governance.js');
const bytes = (n, seed) => Buffer.from(new Uint8Array(n).map((_, i) => (i * 7 + seed) & 255)).toString('base64url');
const WORKSPACE = '4ca4b943-fedb-4f89-aafc-a39e016a42cb';
const VALID = encodeE1InviteToken({
  tower_base_url: '', workspace_id: WORKSPACE, inviter_pubkey: 'a'.repeat(64), anchor_event_id: 'b'.repeat(64),
  epoch_manifest_digest: 'c'.repeat(64), key_commitment: bytes(32, 3), invite_secret_b64url: bytes(32, 5),
});
const PATH = '/?channelid=45805a2b-d81f-4871-a690-a37b1ddb0070';

async function bootWith(hash, { pilot }) {
  vi.stubEnv('VITE_E1_PILOT', pilot ? '1' : '0');
  net.calls = [];
  window.history.replaceState(null, '', `${PATH}${hash}`);
  const { initApp } = await import('../src/app.js');
  initApp();
  const store = net.stores.get('chat');
  const atRouteSync = {};
  const initRouteSync = store.initRouteSync;
  store.initRouteSync = function wrapped() {
    Object.assign(atRouteSync, { captured: Boolean(this.e1JoinToken), state: this.e1JoinState, fragment: window.location.hash.includes('e1-invite') });
    return initRouteSync.call(this);
  };
  await store.init();
  expect(store.routeSyncPaused).toBe(false);
  return { store, atRouteSync };
}

afterEach(() => {
  const store = net.stores.get('chat');
  if (store?.popstateHandler) {
    window.removeEventListener('popstate', store.popstateHandler);
    window.removeEventListener('hashchange', store.popstateHandler);
  }
  vi.unstubAllEnvs();
  window.history.replaceState(null, '', '/');
});

describe('E1 invite capture in the composed app init', () => {
  it('pilot on, valid fragment: captured before route sync, stripped, kept after a route write, never accepted automatically', { timeout: 30000 }, async () => {
    const { store, atRouteSync } = await bootWith(`#e1-invite=${VALID}`, { pilot: true });
    expect(atRouteSync).toEqual({ captured: true, state: 'ready', fragment: false });
    expect(store.e1JoinToken?.workspace_id).toBe(WORKSPACE);
    expect(store.e1JoinState).toBe('ready');
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(PATH);
    store.syncRoute(true);
    expect(store.e1JoinToken?.workspace_id).toBe(WORKSPACE);
    expect(net.calls.some((path) => path.includes('/encryption/'))).toBe(false);
  });

  it('pilot on, malformed fragment: invalid state, nothing held, fragment stripped', { timeout: 30000 }, async () => {
    const { store, atRouteSync } = await bootWith('#e1-invite=not-a-valid-token', { pilot: true });
    expect(atRouteSync).toEqual({ captured: false, state: 'invalid', fragment: false });
    expect(store.e1JoinToken).toBeNull();
    expect(store.e1JoinState).toBe('invalid');
    expect(window.location.hash).toBe('');
  });

  it('pilot on, no fragment: no invite state and the URL is unchanged by capture', { timeout: 30000 }, async () => {
    const { store, atRouteSync } = await bootWith('', { pilot: true });
    expect(atRouteSync).toEqual({ captured: false, state: '', fragment: false });
    expect(store.e1JoinToken).toBeNull();
    expect(store.e1JoinState).toBe('');
  });

  it('pilot off, valid fragment: nothing is captured and the fragment is left to the rest of the app', { timeout: 30000 }, async () => {
    const { store, atRouteSync } = await bootWith(`#e1-invite=${VALID}`, { pilot: false });
    expect(atRouteSync).toEqual({ captured: false, state: '', fragment: true });
    expect(store.e1JoinToken).toBeNull();
    expect(store.e1JoinState).toBe('');
  });

  it('an uncaptured fragment is erased by the first route write after init, so capture must run before route sync', { timeout: 30000 }, async () => {
    const { store } = await bootWith(`#e1-invite=${VALID}`, { pilot: false });
    expect(window.location.hash.includes('e1-invite')).toBe(true);
    store.syncRoute(true);
    expect(window.location.hash).toBe('');
    expect(store.e1JoinToken).toBeNull();
  });
});
