import 'fake-indexeddb/auto';
import { afterEach, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  createTowerPgCanvas: vi.fn(),
  createTowerPgCanvasElement: vi.fn(),
  createTowerPgCanvasNaplet: vi.fn(),
  deleteTowerPgCanvasElement: vi.fn(),
  deleteTowerPgCanvasNaplet: vi.fn(),
  getTowerPgCanvases: vi.fn(),
  getTowerPgCanvasNapletHtml: vi.fn(),
  getTowerPgCanvasSnapshot: vi.fn(),
  getTowerPgFile: vi.fn(),
  reorderTowerPgCanvases: vi.fn(),
  updateTowerPgCanvas: vi.fn(),
  updateTowerPgCanvasElement: vi.fn(),
  updateTowerPgCanvasNaplet: vi.fn(),
}));

vi.mock('../src/api.js', async (importOriginal) => ({ ...(await importOriginal()), ...api }));

import { getWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { canvasManagerMixin } from '../src/canvas/manager.js';

const identity = { workspace_id: 'workspace', app_npub: 'app', tower_service_npub: 'tower', workspace_service_npub: 'service' };
const listPayload = (canvases) => ({
  workspace_id: 'workspace',
  identity,
  complete: true,
  canvases: canvases.map((title, index) => ({
    id: `canvas-${index + 1}`, title, position: index + 1, row_version: 1, can_manage: true,
    visibility: { mode: 'workspace' }, viewport: { x: 0, y: 0, scale: 1 },
  })),
});

afterEach(async () => {
  vi.clearAllMocks();
  try { await getWorkspaceDb().delete(); } catch {}
});

async function listStore() {
  const dbKey = `canvas-list-${crypto.randomUUID()}`;
  const db = openWorkspaceDb(dbKey);
  await db.open();
  const store = Object.assign(Object.create(canvasManagerMixin), {
    currentWorkspace: {
      workspaceId: 'workspace', workspaceOwnerNpub: 'owner', directHttpsUrl: 'https://tower.example', appNpub: 'app',
      towerServiceNpub: 'tower', workspaceServiceNpub: 'service', pgBackendMode: true,
    },
    currentWorkspaceKey: dbKey,
    currentViewerNpub: 'reader',
    currentPgActorId: 'actor',
    session: { npub: 'reader' },
    canvasRows: [],
    canvasError: '',
    canvasLoading: false,
  });
  api.getTowerPgCanvases.mockResolvedValueOnce(listPayload(['Planning', 'Roadmap']));
  store.syncCanvasContext(store.canvasPartition);
  await vi.waitFor(() => expect(store.canvasRows.map(row => row.title)).toEqual(['Planning', 'Roadmap']));
  await vi.waitFor(() => expect(store.canvasLoading).toBe(false));
  return { store, db };
}

it.each([
  ['TypeError', new TypeError('Failed to fetch')],
  ['503', Object.assign(new Error('Service unavailable'), { status: 503 })],
])('keeps downloaded canvas links on a transient refresh failure (%s) and shows the error beside them', async (_label, error) => {
  const { store, db } = await listStore();
  api.getTowerPgCanvases.mockRejectedValueOnce(error);
  await store.refreshCanvases();
  expect(store.canvasRows.map(row => row.title)).toEqual(['Planning', 'Roadmap']);
  expect(store.canvasError).toContain('Could not refresh Canvas');
  expect(await db.canvas_definitions.count()).toBe(2);
  api.getTowerPgCanvases.mockResolvedValueOnce(listPayload(['Planning', 'Roadmap', 'New']));
  await store.refreshCanvases();
  await vi.waitFor(() => expect(store.canvasRows.map(row => row.title)).toEqual(['Planning', 'Roadmap', 'New']));
  expect(store.canvasError).toBe('');
  store.stopCanvases();
});

it('withdraws the list and its downloaded definitions on a definitive 403', async () => {
  const { store, db } = await listStore();
  api.getTowerPgCanvases.mockRejectedValueOnce(Object.assign(new Error('Forbidden'), { status: 403 }));
  await store.refreshCanvases();
  expect(store.canvasRows).toEqual([]);
  expect(await db.canvas_definitions.count()).toBe(0);
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(store.canvasRows).toEqual([]);
  store.stopCanvases();
});

it('removes entries after an authoritative empty list and keeps the 404 capability response', async () => {
  const { store, db } = await listStore();
  api.getTowerPgCanvases.mockResolvedValueOnce(listPayload([]));
  await store.refreshCanvases();
  await vi.waitFor(() => expect(store.canvasRows).toEqual([]));
  expect(await db.canvas_definitions.count()).toBe(0);
  api.getTowerPgCanvases.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
  await store.refreshCanvases();
  expect(store.canvasError).toBe('Canvas is not available on this NStack.');
  store.stopCanvases();
});
