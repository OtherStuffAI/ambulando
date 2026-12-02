import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { nip19 } from 'nostr-tools';
import { importTowerTransports } from '../src/tower-transport.js';
import { createNip98AuthHeader } from '../src/auth/nostr.js';
import * as api from '../src/api.js';
import { installLegacyStandardWorkspaceGate } from './helpers/e1-standard-workspace.js';

// Pre-E1 API suite: workspaces resolve through the real E1 resolver and central
// gate from an explicit legacy-standard capability statement.
installLegacyStandardWorkspaceGate();

vi.mock('../src/auth/nostr.js', () => ({
  createNip98AuthHeader: vi.fn(async (url, method, body) => JSON.stringify({ url, method, body })),
  createNip98AuthHeaderForSecret: vi.fn(),
}));
vi.mock('../src/crypto/workspace-keys.js', () => ({
  getActiveWorkspaceKeySecretForAuth: () => null,
  getActiveWorkspaceKeyNpub: () => null,
}));
vi.mock('../src/crypto/group-keys.js', () => ({ getActiveSessionNpub: () => 'actor' }));
const logicalTower = 'https://tower.example';
const publicNpub = nip19.npubEncode('12'.repeat(32));
const endpoint = `http://${publicNpub}.fips:41080`;
let native;
beforeEach(() => {
  api.setBaseUrl(logicalTower);
  native = { version: 2, fetch: vi.fn(async () => Response.json({ ok: true })) };
  importTowerTransports([{ logicalTower, mode: 'fips', endpoint, transport: 'native', handle: native }]);
  vi.stubGlobal('window', { fipsTransport: native });
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected public request'); }));
  vi.clearAllMocks();
});
afterEach(() => { importTowerTransports([]); vi.unstubAllGlobals(); });

it('routes Message activity through the pinned Tower endpoint with cancellation and no public fallback', async () => {
  const controller = new AbortController();
  await api.getTowerPgMessageActivity('workspace/encoded', '30d', { appNpub: 'app', signal: controller.signal });
  const [url, options] = native.fetch.mock.calls[0];
  expect(url).toBe(`${endpoint}/api/v4/flightdeck-pg/workspaces/workspace%2Fencoded/message-activity?range=30d`);
  expect(JSON.parse(options.headers.Authorization)).toMatchObject({ url, method: 'GET' });
  expect(options.headers['x-flightdeck-pg-app-npub']).toBe('app');
  controller.abort(); expect(options.signal.aborted).toBe(true);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('rejects invalid Message activity ranges and cancellation during signing before sending', async () => {
  await expect(api.getTowerPgMessageActivity('workspace', 'invalid')).rejects.toThrow('Invalid');
  expect(native.fetch).not.toHaveBeenCalled(); expect(createNip98AuthHeader).not.toHaveBeenCalled();
  const controller = new AbortController();
  let release;
  createNip98AuthHeader.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = api.getTowerPgMessageActivity('workspace', 'all', { signal: controller.signal });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  controller.abort(); release('signed');
  await expect(pending).rejects.toThrow(); expect(native.fetch).not.toHaveBeenCalled();
});

it('signs actual endpoint, method and payload for PG reads, sync and writes', async () => {
  await api.getTowerPgWorkspaceDescriptor('workspace', { appNpub: 'app' });
  await api.getTowerPgWorkspaceSync('workspace', { cursor: 'saved-cursor', appNpub: 'app' });
  await api.updateTowerPgWorkspace('workspace', { name: 'Edited' }, { appNpub: 'app' });
  expect(native.fetch).toHaveBeenCalledTimes(3);
  for (const [url, options] of native.fetch.mock.calls) {
    const auth = JSON.parse(options.headers.Authorization);
    expect(auth.url).toBe(url);
    expect(url.startsWith(endpoint + '/api/')).toBe(true);
    expect(auth.method).toBe(options.method);
    if (options.body) expect(auth.body).toEqual(JSON.parse(options.body));
  }
  expect(native.fetch.mock.calls[1][0]).toContain('cursor=saved-cursor');
  expect(globalThis.fetch).not.toHaveBeenCalled();
  expect(api.getBaseUrl()).toBe(logicalTower);
});

it('rejects foreign absolute links from a FIPS PG response before signing or fetching', async () => {
  await expect(api.getTowerPgWorkspaceDescriptor('workspace', { path: 'https://other.example/descriptor' })).rejects.toThrow('outside the paired Tower');
  expect(createNip98AuthHeader).not.toHaveBeenCalled();
  expect(native.fetch).not.toHaveBeenCalled();
});

it('keeps SDK checkout serialization/error behavior on native transport', async () => {
  await api.acquireRecordCheckout({ recordId: 'record', recordFamilyHash: 'family', identityContext: {
    workspaceServiceNpub: publicNpub, userNpub: publicNpub,
    workspaceUserKeyNpub: publicNpub, signerNpub: publicNpub,
  } });
  expect(native.fetch.mock.calls[0][0]).toBe(`${endpoint}/api/v4/records/record/checkout/acquire`);
  const options = native.fetch.mock.calls[0][1];
  expect(JSON.parse(options.body).record_family_hash).toBe('family');
  expect(JSON.parse(options.headers.Authorization).url).toBe(native.fetch.mock.calls[0][0]);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('uses signed Tower storage bytes in FIPS mode instead of public presigned uploads', async () => {
  await api.uploadStorageObject({ object_id: 'object', upload_url: 'https://bucket.example/public-presigned' }, Uint8Array.of(0, 255, 10));
  expect(native.fetch.mock.calls[0][0]).toBe(`${endpoint}/api/v4/storage/object`);
  expect(JSON.parse(native.fetch.mock.calls[0][1].body)).toEqual({ base64_data: 'AP8K' });
  native.fetch.mockImplementation(async () => new Response(Uint8Array.of(4, 5, 255)));
  expect(new Uint8Array(await (await api.downloadStorageObjectBlob('object')).arrayBuffer())).toEqual(Uint8Array.of(4, 5, 255));
  expect(native.fetch.mock.calls[1][0]).toBe(`${endpoint}/api/v4/storage/object/content`);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('keeps mesh workspace locators anchored to the logical Tower without rewriting user metadata', async () => {
  native.fetch.mockImplementation(async () => Response.json({
    tower_base_url: endpoint,
    identity: { workspace_id: 'workspace' },
    metadata: { text: endpoint },
    workspaces: [{ tower_base_url: endpoint, label: 'Existing workspace' }],
  }));
  const descriptor = await api.getTowerPgWorkspaceDescriptor('workspace');
  expect(descriptor.tower_base_url).toBe(logicalTower);
  expect(descriptor.identity.workspace_id).toBe('workspace');
  expect(descriptor.metadata.text).toBe(endpoint);
  expect((await api.listTowerPgWorkspaces()).workspaces[0].tower_base_url).toBe(logicalTower);
});

it('org data signs and sends one JSON object for records and permission CAS', async () => {
  for (const [path, body] of [
    ['types/people/records', { values: { name: 'Alex' } }],
    ['permissions', { actor_id: 'actor', permissions: ['org_data.read'], expected_permissions: [] }],
  ]) {
    await api.orgDataRequest('workspace', path, { method: 'POST', body });
    const [url, options] = native.fetch.mock.calls.at(-1);
    expect(JSON.parse(options.body)).toEqual(body);
    expect(JSON.parse(options.headers.Authorization)).toMatchObject({ url, method: 'POST', body });
  }
});

it('Canvas uses exact NIP-98 workspace routes and signed mutation payloads', async () => {
  const writes = [
    () => api.createTowerPgCanvas('workspace/id', { title: 'Roadmap' }, { appNpub: 'app' }),
    () => api.updateTowerPgCanvas('workspace/id', 'canvas/id', { viewport: { x: 1 } }, { appNpub: 'app' }),
    () => api.reorderTowerPgCanvases('workspace/id', { canvas_ids: ['one', 'two'] }, { appNpub: 'app' }),
    () => api.createTowerPgCanvasNaplet('workspace/id', 'canvas/id', { source: { type: 'document', id: 'doc' } }, { appNpub: 'app' }),
    () => api.updateTowerPgCanvasNaplet('workspace/id', 'canvas/id', 'naplet/id', { layout: { x: 2 } }, { appNpub: 'app' }),
  ];
  for (const run of writes) await run();
  await api.getTowerPgCanvasSnapshot('workspace/id', 'canvas/id', { appNpub: 'app' });
  expect(native.fetch.mock.calls.map(([url, options]) => [url.replace(endpoint, ''), options.method])).toEqual([
    ['/api/v4/flightdeck-pg/workspaces/workspace%2Fid/canvases', 'POST'],
    ['/api/v4/flightdeck-pg/workspaces/workspace%2Fid/canvases/canvas%2Fid', 'PATCH'],
    ['/api/v4/flightdeck-pg/workspaces/workspace%2Fid/canvases/order', 'PUT'],
    ['/api/v4/flightdeck-pg/workspaces/workspace%2Fid/canvases/canvas%2Fid/naplets', 'POST'],
    ['/api/v4/flightdeck-pg/workspaces/workspace%2Fid/canvases/canvas%2Fid/naplets/naplet%2Fid', 'PATCH'],
    ['/api/v4/flightdeck-pg/workspaces/workspace%2Fid/canvases/canvas%2Fid/snapshot', 'GET'],
  ]);
  for (const [url, options] of native.fetch.mock.calls) {
    expect(JSON.parse(options.headers.Authorization)).toMatchObject({ url, method: options.method });
    expect(options.headers['x-flightdeck-pg-app-npub']).toBe('app');
  }
});

it('routes inbox discovery1 and injected selected3 through the same signer with exact bytes', async () => {
  const root = '/api/v5/workspaces/workspace/apps/app';
  await api.executeInboxRequest({ method: 'GET', path: `${root}/capabilities`, body: null, headers: { 'x-nstack-app-data-manifest-version': '1' } });
  const body = '{"client_mutation_id":"frozen", "expected_row_version":"9007199254740997"}';
  await api.executeInboxRequest({ method: 'PATCH', path: `${root}/tables/resource_view_states/rows/id`, body, headers: { 'x-nstack-app-data-manifest-version': '3' } }, { readProfile: { readVersion: '3' } });
  expect(native.fetch.mock.calls[0][1].headers['x-nstack-app-data-manifest-version']).toBe('1');
  const sent = native.fetch.mock.calls[1][1];
  expect(sent.headers['x-nstack-app-data-manifest-version']).toBe('3');
  expect(sent.body).toBe(body);
  expect(JSON.parse(sent.headers.Authorization).body).toBe(body);
  await expect(api.executeInboxRequest({ method: 'POST', path: `${root}/sync`, body: '{}', headers: { 'x-nstack-app-data-manifest-version': '3' } })).rejects.toThrow('Invalid inbox request');
  expect(native.fetch).toHaveBeenCalledTimes(2);
});
it('rechecks inbox generation after signing and before the actual network send', async () => {
  let release, current = true;
  createNip98AuthHeader.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const pending = api.executeInboxRequest({ method: 'POST', path: '/api/v5/workspaces/w/apps/a/sync', body: '{}', headers: { 'x-nstack-app-data-manifest-version': '2' } }, { beforeRequest: () => { if (!current) throw new Error('generation changed'); } });
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  current = false; release('signed');
  await expect(pending).rejects.toThrow('generation changed');
  expect(native.fetch).not.toHaveBeenCalled();
});
it.each([401, 403, 404])('keeps typed file-reader HTTP%s classification available to the inbox owner', async status => {
  native.fetch.mockImplementationOnce(async () => Response.json({ code: 'denied' }, { status }));
  await expect(api.getTowerPgFile('workspace', 'file')).rejects.toMatchObject({ status, code: 'denied', method: 'GET' });
});
