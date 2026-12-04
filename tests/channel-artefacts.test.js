import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { canvasContext, canvasPartition } from '../src/canvas/projection.js';
import { artefactType, ARTEFACT_TYPES } from '../src/artefact-registry.js';
import { openWorkspaceDb } from '../src/db.js';
import { queueThreadPin, readThreadPinProjection, threadPinContext } from '../src/thread-pin-store.js';
import { mapPgFileToLocalDocument } from '../src/pg-read-hydrator.js';

it('classifies legacy rich Files while keeping ordinary documents and excluding unrelated attachments', () => {
  expect(artefactType({ title: 'Notes' })).toBe('document');
  expect(artefactType({ pg_record_type: 'file', title: 'Plan.excalidraw' })).toBe('excalidraw');
  expect(artefactType({ pg_record_type: 'file', pg_file_metadata: { html_artifact: true } })).toBe('html');
  expect(artefactType({ pg_record_type: 'file', title: 'photo.png' })).toBe(null);
  expect(ARTEFACT_TYPES.map(type => type.id)).toEqual(['document', 'excalidraw', 'html', 'system-flow']);
});

it('retains type metadata and MIME on channel File materialization', () => {
  const row = mapPgFileToLocalDocument({ id: 'file', workspace_id: 'workspace', content_type: 'application/vnd.excalidraw+json', metadata: { kind: 'excalidraw_board' }, display_name: 'Renamed board', can_write: false });
  expect(artefactType(row)).toBe('excalidraw');
  expect(row.can_write).toBe(false);
});

it('persists a File pin through the existing CAS outbox and renders revocation neutrally', async () => {
  const db = openWorkspaceDb('channel-artefact-pin-test'); await db.open();
  await Promise.all(db.tables.map(table => table.clear()));
  const store = { session: { npub: 'alice' }, currentWorkspace: { workspaceId: 'workspace', directHttpsUrl: 'http://localhost:3100', pgMe: { actor: { actor_id: 'actor', npub: 'alice' } } } };
  const context = threadPinContext(store);
  await db.channels.put({ record_id: 'channel', title: 'Ideas' });
  await db.documents.put({ record_id: 'file', pg_record_type: 'file', pg_channel_id: 'channel', title: 'Shared board' });
  await queueThreadPin(db, context, { id: 'file', channelId: 'channel' }, true, 'file');
  expect((await db.thread_pin_outbox.toArray())[0]).toMatchObject({ resourceType: 'file', body: { expected_row_version: 0 } });
  expect((await readThreadPinProjection(db, context, 'test')).rows[0]).toMatchObject({ type: 'file', title: 'Shared board', unavailable: false });
  await db.documents.update('file', { pg_access_status: 'access-lost' });
  expect((await readThreadPinProjection(db, context, 'test')).rows[0].unavailable).toBe(true);
});

vi.mock('../src/api.js', async importOriginal => ({ ...await importOriginal(), getTowerPgChannel: vi.fn(), getTowerPgChannelFiles: vi.fn(), createTowerPgChannelFile: vi.fn(), getTowerPgFile: vi.fn(), getTowerPgFileVersions: vi.fn(), getTowerPgFileVersionObjectBytes: vi.fn(), prepareTowerPgStorageObject: vi.fn(), uploadStorageObject: vi.fn(), completeStorageObject: vi.fn(), createTowerPgFileVersion: vi.fn() }));
import * as api from '../src/api.js';
import { artefactsMixin } from '../src/artefacts.js';
const workspace = '20000000-0000-4000-8000-000000000071', file = '60000000-0000-4000-8000-000000000001', version = '60000000-0000-4000-8000-000000000002';
let store;
beforeEach(() => {
  vi.stubGlobal('document', { querySelector: () => null });
  vi.stubGlobal('window', { confirm: () => true });
  store = { ...artefactsMixin, $nextTick: () => {}, session: { npub: 'alice' }, currentViewerNpub: 'alice', currentWorkspaceKey: 'channel-artefact-pin-test', currentWorkspace: { workspaceId: workspace, directHttpsUrl: 'http://localhost:3100' } };
});
afterEach(async () => { await store.closeArtefact({ force: true }); vi.unstubAllGlobals(); vi.clearAllMocks(); });

async function openHtml(canWrite = true) {
  const bytes = new TextEncoder().encode('<h1>Shared</h1>');
  const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
  api.getTowerPgFile.mockResolvedValue({ file: { id: file, workspace_id: workspace, display_name: 'Shared', can_write: canWrite } });
  api.getTowerPgFileVersions.mockResolvedValue({ current_version_id: version, versions: [{ id: version, file_id: file, version_number: 1, content_type: 'text/html', size_bytes: bytes.length, sha256_hex: sha }] });
  api.getTowerPgFileVersionObjectBytes.mockResolvedValue({ bytes });
  await store.openArtefact({ record_id: file, pg_record_type: 'file', title: 'Shared.html' });
}
it('opens canonical HTML source with digest verification and prevents read-only saves', async () => {
  await openHtml(false);
  expect(store.artefact.source).toBe('<h1>Shared</h1>');
  store.artefact.dirty = true;
  await store.saveArtefactHtml();
  expect(api.createTowerPgFileVersion).not.toHaveBeenCalled();
});
it('retains HTML source and captured base after a stale save', async () => {
  await openHtml(); store.artefact.source = '<h1>My edit</h1>'; store.artefact.dirty = true;
  api.prepareTowerPgStorageObject.mockResolvedValue({ object_id: 'upload' });
  api.createTowerPgFileVersion.mockRejectedValue(Object.assign(new Error('stale'), { status: 409 }));
  await store.saveArtefactHtml();
  expect(api.createTowerPgFileVersion).toHaveBeenCalledWith(workspace, file, expect.objectContaining({ base_version_id: version }), expect.anything());
  expect(store.artefact).toMatchObject({ source: '<h1>My edit</h1>', dirty: true, base: version });
  expect(store.artefact.error).toContain('newer version');
});

it('creates an empty tracker under the current verified self channel with separate code/data Files', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => '<h1>Reviewed bundle</h1>' })));
  store.ensureTowerPgDmChannel = vi.fn(async () => ({ record_id: 'self-channel' }));
  api.getTowerPgChannel.mockResolvedValue({ channel: { id: 'self-channel', workspace_id: workspace, kind: 'dm', participant_npubs: ['alice'] } });
  api.prepareTowerPgStorageObject.mockResolvedValue({ object_id: 'private-upload', is_public: false });
  api.createTowerPgChannelFile.mockResolvedValueOnce({ file: { id: file } }).mockResolvedValueOnce({ file: { id: version, workspace_id: workspace, display_name: 'Daily tracker.html', content_type: 'text/html' } });
  store.openArtefact = vi.fn(async () => true);
  await store.createDailyTracker();
  expect(store.ensureTowerPgDmChannel).toHaveBeenCalledWith('alice');
  const uploaded = api.uploadStorageObject.mock.calls[0][1];
  expect(JSON.parse(new TextDecoder().decode(uploaded))).toEqual({ format: 'daily-tracker-v1', metrics: [], days: {} });
  expect(api.createTowerPgChannelFile.mock.calls[1][2].metadata.napplet.bindings.tracker.file_id).toBe(file);
  expect(api.createTowerPgChannelFile.mock.calls.every(call => call[1] === 'self-channel')).toBe(true);
  expect(store.openArtefact).toHaveBeenCalled();
});
it('does not upload tracker data when the self channel belongs to another viewer', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => '<h1>Reviewed bundle</h1>' })));
  store.ensureTowerPgDmChannel = vi.fn(async () => ({ record_id: 'self-channel' }));
  api.getTowerPgChannel.mockResolvedValue({ channel: { id: 'self-channel', workspace_id: workspace, kind: 'dm', participant_npubs: ['someone-else'] } });
  await store.createDailyTracker();
  expect(api.uploadStorageObject).not.toHaveBeenCalled();
  expect(store.error).toContain('verified private self');
});


async function discover(files = []) {
  store.isTowerPgMode = true;
  store.ensureTowerPgDmChannel = vi.fn(async () => ({ record_id: 'self' }));
  api.getTowerPgChannel.mockResolvedValue({ channel: { id: 'self', workspace_id: workspace, kind: 'dm', participant_npubs: ['alice'] } });
  api.getTowerPgChannelFiles.mockResolvedValue({ files });
  store.openArtefact = vi.fn(async () => true);
  await store.openDailyMetrics();
}
it('discovers a renamed existing tracker by metadata and reuses its File without provisioning', async () => {
  const existing = { id: file, workspace_id: workspace, display_name: 'Renamed.html', metadata: { napplet: { app_id: 'daily-tracker' } } };
  await discover([existing]);
  expect(store.openArtefact).toHaveBeenCalledWith(expect.objectContaining({ record_id: file }), { appMode: true });
  expect(api.createTowerPgChannelFile).not.toHaveBeenCalled();
  await store.openDailyMetrics();
  expect(store.openArtefact).toHaveBeenCalledTimes(2);
});
it('offers setup only for a successful empty list and rechecks before creating', async () => {
  await discover([]);
  expect(store.dailyMetrics.status).toBe('setup');
  store.createDailyTracker = vi.fn();
  api.getTowerPgChannelFiles.mockResolvedValue({ files: [{ id: file, metadata: { napplet: { app_id: 'daily-tracker' } } }] });
  await store.setupDailyMetrics();
  expect(store.createDailyTracker).not.toHaveBeenCalled();
  expect(store.openArtefact).toHaveBeenCalledTimes(1);
});
it('requires a chooser for multiple instances without silently picking or provisioning', async () => {
  await discover([file, version].map(id => ({ id, metadata: { napplet: { app_id: 'daily-tracker' } } })));
  expect(store.dailyMetrics.status).toBe('choose');
  expect(store.openArtefact).not.toHaveBeenCalled();
  await store.openDailyMetricsFile(store.dailyMetrics.candidates[1]);
  expect(store.openArtefact).toHaveBeenCalledWith(expect.objectContaining({ record_id: version }), { appMode: true });
});
it('fails closed for wrong viewer, denied discovery and incomplete lists', async () => {
  await discover([]);
  for (const payload of [{ files: Array.from({ length: 200 }, () => ({})) }, { files: [], has_more: true }, { files: [], partial: true }, {}]) {
    api.getTowerPgChannelFiles.mockResolvedValue(payload);
    await store.openDailyMetrics();
    expect(store.dailyMetrics.status).toBe('error');
  }
  api.getTowerPgChannelFiles.mockRejectedValue(Object.assign(Error('Denied'), { status: 403 }));
  await store.openDailyMetrics();
  expect(store.dailyMetrics.status).toBe('error');
  api.getTowerPgChannel.mockResolvedValue({ channel: { id: 'self', workspace_id: workspace, kind: 'dm', participant_npubs: ['other'] } });
  await store.openDailyMetrics();
  expect(store.dailyMetrics.status).toBe('error');
  expect(store.openArtefact).not.toHaveBeenCalled();
  expect(api.createTowerPgChannelFile).not.toHaveBeenCalled();
});
it('does not reopen setup when discovery finishes after close', async () => {
  await discover([]);
  let resolve;
  api.getTowerPgChannelFiles.mockImplementation(() => new Promise(done => { resolve = done; }));
  const pending = store.openDailyMetrics();
  await vi.waitFor(() => expect(resolve).toBeTypeOf('function'));
  store.closeDailyMetrics();
  resolve({ files: [] });
  await pending;
  expect(store.dailyMetrics.status).toBe('closed');
});

async function nappletFixture({ original = false } = {}) {
  await openWorkspaceDb('channel-artefact-pin-test').open();
  const { readFile } = await import('node:fs/promises');
  const { packageTrackerBundle } = await import('../src/napplets/tracker-bundle.js');
  const parts = await Promise.all(['index.html', 'style.css', 'model.js', 'app.js'].map(name => readFile(new URL(`../public/napplets/daily-tracker/v1/${name}`, import.meta.url), 'utf8')));
  let html = packageTrackerBundle({ html: parts[0], style: parts[1], model: parts[2], app: parts[3] });
  if (original) html = await readFile(new URL('./fixtures/daily-tracker-original.html', import.meta.url), 'utf8');
  let head = version;
  let target = '60000000-0000-4000-8000-000000000003', writable = true;
  const values = new Map();
  vi.stubGlobal('localStorage', { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) });
  api.getTowerPgFile.mockImplementation(async (_workspace, id) => ({ file: { id, workspace_id: workspace, channel_id: 'self', current_version_id: head, can_write: writable, display_name: 'Tracker', ...(id === file ? { metadata: { napplet: { version: 1, app_id: 'daily-tracker', bindings: { tracker: { file_id: target } } } } } : {}) } }));
  api.getTowerPgChannel.mockResolvedValue({ channel: { id: 'self', workspace_id: workspace, kind: 'dm', participant_npubs: ['alice'] } });
  api.getTowerPgFileVersions.mockImplementation(async () => {
    const bytes = new TextEncoder().encode(html), sha = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
    return { current_version_id: head, versions: [{ id: head, file_id: file, content_type: 'text/html', size_bytes: bytes.length, sha256_hex: sha }] };
  });
  api.getTowerPgFileVersionObjectBytes.mockImplementation(async () => ({ bytes: new TextEncoder().encode(html) }));
  const open = () => store.openArtefact({ record_id: file, pg_record_type: 'file', title: 'Tracker.html' }, { appMode: true });
  return { open, values, publish: bytes => { html = new TextDecoder().decode(bytes); head = '60000000-0000-4000-8000-000000000009'; return {version:{id:head}}; }, code: () => { html += '\n<!-- changed -->'; }, binding: () => { target = '60000000-0000-4000-8000-000000000004'; }, access: () => { writable = false; } };
}
it('does not run before explicit consent and checks authority on each remembered open', async () => {
  const f = await nappletFixture(); await f.open();
  expect(store.artefact.consent).toBe(true); expect(store.artefact.html).toBe(null); expect(store.artefactDataHost()).toBe(null); expect(f.values.size).toBe(0);
  await store.enableArtefactNapplet(); expect(store.artefactDataHost()).toBeTruthy(); expect(f.values.size).toBe(1);
  await store.closeArtefact(); api.getTowerPgChannel.mockClear(); await f.open();
  expect(store.artefact.consent).toBe(false); expect(store.artefactDataHost()).toBeTruthy(); expect(api.getTowerPgChannel).toHaveBeenCalledTimes(2);
});
it.each(['code', 'binding', 'access'])('requires renewed consent for changed %s', async change => {
  const f = await nappletFixture(); await f.open(); await store.enableArtefactNapplet(); await store.closeArtefact();
  f[change](); await f.open(); expect(store.artefact.consent).toBe(true); expect(store.artefactDataHost()).toBe(null);
});
it('cancel creates no receipt; live access failure after consent was displayed cannot save approval', async () => {
  const f = await nappletFixture(); await f.open(); await store.closeArtefact(); expect(f.values.size).toBe(0);
  await f.open(); api.getTowerPgChannel.mockRejectedValue(Object.assign(Error('denied'), { status: 403 })); await store.enableArtefactNapplet();
  expect(store.artefact.html).toBe(null); expect(store.artefactDataHost()).toBe(null); expect(f.values.size).toBe(0);
});
it('revoke respects pending writes and cancelled drafts, removes approval only after closing', async () => {
  const f = await nappletFixture(); await f.open(); await store.enableArtefactNapplet();
  const session = store.artefactSession(); session.nappletBusy = true; await store.forgetArtefactApproval(); expect(f.values.size).toBe(1);
  session.nappletBusy = false; session.nappletDirty = true; window.confirm = () => false;
  await store.forgetArtefactApproval(); expect(f.values.size).toBe(1); expect(store.artefactDataHost()).toBeTruthy();
  window.confirm = () => true; await store.forgetArtefactApproval(); expect(f.values.size).toBe(0);
  await f.open(); expect(store.artefact.consent).toBe(true);
});
it('denied storage allows only explicit session consent and explains persistence failure', async () => {
  const f = await nappletFixture(); vi.stubGlobal('localStorage', { getItem() { throw Error('denied'); }, setItem() { throw Error('quota'); } });
  await f.open(); expect(store.artefact.consent).toBe(true); await store.enableArtefactNapplet();
  expect(store.artefactDataHost()).toBeTruthy(); expect(store.artefact.approvalNotice).toContain('could not be saved');
  await store.closeArtefact(); await f.open(); expect(store.artefact.consent).toBe(true);
});

it('updates only an explicit recognized tracker, keeps File/binding and requires new consent once', async () => {
  const f = await nappletFixture({original:true}); await f.open(); await store.enableArtefactNapplet();
  expect(store.artefact.updateAvailable).toBe(true);
  const parts = await Promise.all(['index.html','style.css','model.js','app.js'].map(n => import('node:fs/promises').then(fs=>fs.readFile(new URL(`../public/napplets/daily-tracker/v1/${n}`,import.meta.url),'utf8'))));
  vi.stubGlobal('fetch', vi.fn(async url => ({ok:true,text:async()=>parts[['index.html','style.css','model.js','app.js'].findIndex(n=>url.includes(n))]})));
  api.prepareTowerPgStorageObject.mockResolvedValue({object_id:'code-upload',is_public:false});
  let uploaded;api.uploadStorageObject.mockImplementation(async (_p,b)=>{uploaded=b;});
  api.createTowerPgFileVersion.mockImplementation(async (_w,id,body)=>{expect(id).toBe(file);expect(body.base_version_id).toBe(version);return f.publish(uploaded);});
  const session=store.artefactSession();session.nappletBusy=true;await store.updateDailyMetricsApp();expect(api.createTowerPgFileVersion).not.toHaveBeenCalled();
  session.nappletBusy=false;session.nappletDirty=true;window.confirm=()=>false;
  await store.updateDailyMetricsApp();expect(store.artefactDataHost()).toBeTruthy();expect(api.createTowerPgFileVersion).not.toHaveBeenCalled();
  window.confirm=()=>true;await store.updateDailyMetricsApp();
  expect(api.createTowerPgFileVersion).toHaveBeenCalledOnce();expect(api.createTowerPgChannelFile).not.toHaveBeenCalled();
  expect(store.artefact.id).toBe(file);expect(store.artefact.updateAvailable).toBe(false);expect(store.artefact.consent).toBe(true);expect(store.artefactDataHost()).toBe(null);
  await store.enableArtefactNapplet();await store.closeArtefact();await f.open();expect(store.artefact.consent).toBe(false);expect(store.artefactDataHost()).toBeTruthy();
});
it('does not offer replacement for custom code and blocks close/source/history during app update',async()=>{
 const f=await nappletFixture();f.code();await f.open();expect(store.artefact.updateAvailable).toBe(false);await store.updateDailyMetricsApp();expect(api.createTowerPgFileVersion).not.toHaveBeenCalled();
 store.artefact.updating=true;expect(await store.closeArtefact()).toBe(false);store.toggleArtefactSource();expect(store.artefact.editing).toBe(false);await store.viewArtefactVersion(version);expect(store.artefact.consent).toBe(true);
});

it('does not offer a built-in update when top-level code authority explicitly denies writes',async()=>{
 const f=await nappletFixture({original:true}),getFile=api.getTowerPgFile.getMockImplementation();
 api.getTowerPgFile.mockImplementation(async(...args)=>({...await getFile(...args),...(args[1]===file?{can_write:false}:{})}));
 await f.open();expect(store.artefact.updateAvailable).toBe(false);await store.updateDailyMetricsApp();expect(api.createTowerPgFileVersion).not.toHaveBeenCalled();
});

describe('local artefact recovery before saved content', () => {
  async function seedHtmlDraft(source, base) {
    const db = openWorkspaceDb('channel-artefact-pin-test'); await db.open();
    const partition = canvasPartition(canvasContext(store));
    await db.sync_state.put({ key: `artefact-html-draft:${partition}:${file}`, source, base });
    return { db, key: `artefact-html-draft:${partition}:${file}` };
  }

  async function heldHtmlOpen({ canWrite = true } = {}) {
    const bytes = new TextEncoder().encode('<h1>Saved head</h1>');
    const sha = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
    api.getTowerPgFile.mockResolvedValue({ file: { id: file, workspace_id: workspace, display_name: 'Shared', can_write: canWrite } });
    const head = '60000000-0000-4000-8000-000000000003';
    api.getTowerPgFileVersions.mockResolvedValue({ current_version_id: head, versions: [
      { id: head, file_id: file, version_number: 2, content_type: 'text/html', size_bytes: bytes.length, sha256_hex: sha },
      { id: version, file_id: file, version_number: 1, content_type: 'text/html', size_bytes: bytes.length, sha256_hex: sha },
    ] });
    let release; let fail;
    api.getTowerPgFileVersionObjectBytes.mockReturnValue(new Promise((resolve, reject) => { release = () => resolve({ bytes }); fail = reject; }));
    const opening = store.openArtefact({ record_id: file, pg_record_type: 'file', title: 'Shared.html' });
    await vi.waitFor(() => expect(api.getTowerPgFileVersionObjectBytes).toHaveBeenCalled());
    return { opening, release: () => release(), fail: error => fail(error), head };
  }

  it('shows an authorized HTML draft as source text while saved content is held, keeps its original base and is never clobbered', async () => {
    await seedHtmlDraft('<h1>My unsaved draft</h1>', version);
    const { opening, release, head } = await heldHtmlOpen();
    await vi.waitFor(() => expect(store.artefact.source).toBe('<h1>My unsaved draft</h1>'));
    expect(store.artefact).toMatchObject({ editing: true, dirty: true, recovery: true, base: version, html: null });
    // Typing continues during the held read.
    store.artefact.source = '<h1>My unsaved draft, continued</h1>';
    release();
    await opening;
    expect(store.artefact.source).toBe('<h1>My unsaved draft, continued</h1>');
    expect(store.artefact).toMatchObject({ editing: true, dirty: true, base: version, viewing: '' });
    expect(store.artefact.html.version_id).toBe(head);
    api.prepareTowerPgStorageObject.mockResolvedValue({ object_id: 'upload' });
    api.createTowerPgFileVersion.mockRejectedValue(Object.assign(new Error('stale'), { status: 409 }));
    await store.saveArtefactHtml();
    expect(api.createTowerPgFileVersion).toHaveBeenCalledWith(workspace, file, expect.objectContaining({ base_version_id: version }), expect.anything());
  });

  it('keeps the recovered source visible when saved content fails transiently and purges it on definitive denial', async () => {
    const { db, key } = await seedHtmlDraft('<h1>Keep me</h1>', version);
    const first = await heldHtmlOpen();
    first.fail(new TypeError('Failed to fetch'));
    await first.opening;
    expect(store.artefact).toMatchObject({ source: '<h1>Keep me</h1>', editing: true, dirty: true });
    expect(store.artefact.error).toBe('Failed to fetch');
    expect(await db.sync_state.get(key)).toBeTruthy();
    await store.closeArtefact({ force: true, preserve: false });
    api.getTowerPgFileVersionObjectBytes.mockClear();
    const second = await heldHtmlOpen();
    second.fail(Object.assign(new Error('Forbidden'), { status: 403 }));
    await second.opening;
    expect(await db.sync_state.get(key)).toBeUndefined();
  });

  it('does not restore an HTML draft for a read-only reader and does not delete it', async () => {
    const { db, key } = await seedHtmlDraft('<h1>Orphan</h1>', version);
    const { opening, release } = await heldHtmlOpen({ canWrite: false });
    release();
    await opening;
    expect(store.artefact).toMatchObject({ source: '<h1>Saved head</h1>', dirty: false, recovery: false });
    expect(await db.sync_state.get(key)).toBeTruthy();
  });
});

it('opens a board artefact with one versions read, reusing this open\'s authorized list', async () => {
  const boardVersion = '60000000-0000-4000-8000-000000000004';
  api.getTowerPgFile.mockResolvedValue({ file: { id: file, workspace_id: workspace, display_name: 'Plan.excalidraw', can_write: true } });
  api.getTowerPgFileVersions.mockResolvedValue({ file_id: file, current_version_id: boardVersion, versions: [
    { id: boardVersion, file_id: file, version_number: 3, content_type: 'application/vnd.excalidraw+json', size_bytes: 10, sha256_hex: 'a'.repeat(64), created_at: '2026-12-04T00:00:00.000Z' },
  ] });
  api.getTowerPgFileVersionObjectBytes.mockReturnValue(new Promise(() => {}));
  void store.openArtefact({ record_id: file, pg_record_type: 'file', title: 'Plan.excalidraw' });
  await vi.waitFor(() => expect(store.artefact.board.versions?.length).toBe(1));
  expect(store.artefact.board).toMatchObject({ latest_version_id: boardVersion, latest_version_number: 3 });
  expect(api.getTowerPgFileVersions).toHaveBeenCalledTimes(1);
});
