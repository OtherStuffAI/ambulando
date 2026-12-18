// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWorkspaceDb, deleteWorkspaceDb, getWorkspaceDb, openWorkspaceDb } from '../src/db.js';
import { threadArtefactBrowserMixin, readThreadArtefactMembers } from '../src/thread-artefact-browser.js';
import { TowerSyncService } from '../src/tower-sync-service.js';
import { hydrateTowerPgThreadMetadata } from '../src/pg-read-hydrator.js';
vi.mock('alpinejs', () => ({ default: { nextTick: callback => queueMicrotask(callback) } }));
const doc = 'aaaaaaaa-0000-4000-8000-000000000001';
const file = 'bbbbbbbb-0000-4000-8000-000000000002';
const membership = items => ({ ambulando_thread_artefacts: { version: 1, items } });
const ref = (kind = 'doc', id = doc) => ({ kind, id });
const key = 'thread-artefact-browser-test';
const remote = (items = [ref()], version = 2) => ({ id: 'thread', workspace_id: 'ws', channel_id: 'channel', row_version: version, metadata: membership(items) });
const local = (items = [ref()], version = 1) => ({ record_id: 'thread', pg_thread_id: 'thread', pg_record_type: 'thread', pg_workspace_id: 'ws', channel_id: 'channel', version, sync_status: 'synced', record_state: 'active', pg_metadata: membership(items) });
function store() {
  const s = Object.defineProperties({}, Object.getOwnPropertyDescriptors(threadArtefactBrowserMixin));
  Object.assign(s, { currentWorkspaceKey: key, currentWorkspace: { workspaceId: 'ws', workspaceOwnerNpub: 'owner', directHttpsUrl: 'http://localhost:3100', appNpub: 'app' }, session: { npub: 'actor' },
    activeThreadId: 'thread', activeChannelId: 'channel', isTowerPgMode: true, getActiveThreadRecord: () => local(), handleMentionNavigate: vi.fn(async () => false) });
  s.requestTowerSyncFamily = vi.fn(async (_family, id, options) => hydrateTowerPgThreadMetadata(s, options.threadId, { ...options, getTowerPgThread: async () => ({ thread: remote() }) }));
  return s;
}
let subjects;
beforeEach(async () => { vi.stubGlobal('requestAnimationFrame', callback => callback()); await openWorkspaceDb(key).open(); subjects = []; await getWorkspaceDb().chat_messages.put(local()); });
afterEach(async () => { for (const s of subjects) s.closeThreadArtefactBrowser(false); await deleteWorkspaceDb(key); vi.unstubAllGlobals(); });
function subject() { const s = store(); subjects.push(s); return s; }
const ready = async s => vi.waitFor(() => expect(s.threadArtefactBrowser?.busy).toBe(false));
describe('shared attachment contract', () => {
  it('distinguishes absence/empty and normalizes/deduplicates the native identities', () => {
    expect(readThreadArtefactMembers({})).toBeNull(); expect(readThreadArtefactMembers(membership([]))).toEqual([]);
    expect(readThreadArtefactMembers(membership([ref('doc', doc.toUpperCase()), ref(), ref('file', file)]))).toEqual([ref(), ref('file', file)]);
  });
  it.each([null, [], {}, { version: 2, items: [] }, { version: 1, items: [], future: true }, { version: 1, items: [ref('task')] },
    { version: 1, items: [ref('doc', 'wrong')] }, { version: 1, items: [{ ...ref(), revision: 5 }] }, { version: 1, items: Array(33).fill(ref()) }])('rejects unsupported membership %j', value => {
    expect(() => readThreadArtefactMembers({ ambulando_thread_artefacts: value })).toThrow(/unsupported/);
  });
});
describe('persisted list and canonical refresh', () => {
  it('shows cached rows before the network and adopts independent-store removals without touching drafts', async () => {
    const s = subject(); let complete;
    s.requestTowerSyncFamily = vi.fn(() => new Promise(resolve => { complete = resolve; }));
    s.threadInput = 'keep my composer'; s.toggleThreadArtefactBrowser();
    await vi.waitFor(() => expect(s.threadArtefactBrowser.rows).toHaveLength(1));
    expect(s.threadArtefactBrowser.busy).toBe(true);
    const second = createWorkspaceDb(key); await second.open();
    try { await second.chat_messages.put(local([], 3)); } finally { second.close(); }
    await vi.waitFor(() => expect(s.threadArtefactBrowser.rows).toEqual([]));
    complete({ version: 2 }); await ready(s);
    expect(s.threadArtefactBrowser.status).toMatch(/Newer cached/); expect(s.threadInput).toBe('keep my composer');
  });
  it('reads canonical metadata only, keeps transcript coverage, and records detach holds', async () => {
    const s = subject(); await getWorkspaceDb().chat_messages.put({ ...local(), pg_effective_message_ids: ['reply'] });
    const read = vi.fn(async () => ({ thread: remote([], 2) }));
    const result = await hydrateTowerPgThreadMetadata(s, 'thread', { channelId: 'channel', getTowerPgThread: read });
    expect(result.version).toBe(2); expect(read).toHaveBeenCalledOnce();
    expect((await getWorkspaceDb().chat_messages.get('thread')).pg_effective_message_ids).toEqual(['reply']);
    expect((await getWorkspaceDb().sync_state.get(`doc-publication-hold:v1:ws:${doc}`)).value.threadId).toBe('thread');
  });
  it('drops effective transcript coverage when branch lineage changes', async () => {
    const s = subject(); await getWorkspaceDb().chat_messages.put({ ...local(), pg_effective_message_ids: ['reply'] });
    await hydrateTowerPgThreadMetadata(s, 'thread', { channelId: 'channel', getTowerPgThread: async () => ({ thread: { ...remote(), branch_point_message_id: 'branch' } }) });
    expect((await getWorkspaceDb().chat_messages.get('thread')).pg_effective_message_ids).toBeUndefined();
  });
  it('reopening does not coalesce onto an old closed browser request', async () => {
    const s = subject(); const reads = [];
    const service = new TowerSyncService({ workspaceKey: key, families: { 'thread-metadata': {
      load: (_visitKey, options) => hydrateTowerPgThreadMetadata(s, options.threadId, { ...options,
        getTowerPgThread: () => new Promise(resolve => reads.push(resolve)) }),
    } } });
    s.requestTowerSyncFamily = (family, id, options) => service.ensureLoaded(family, id, options);
    s.toggleThreadArtefactBrowser(); await vi.waitFor(() => expect(reads).toHaveLength(1));
    s.closeThreadArtefactBrowser(false); s.toggleThreadArtefactBrowser(); await vi.waitFor(() => expect(reads).toHaveLength(2));
    reads[1]({ thread: remote([], 3) }); await ready(s);
    reads[0]({ thread: remote([ref()], 2) }); await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.threadArtefactBrowser.status).toBe('Thread attachments refreshed');
    expect(s.threadArtefactBrowser.rows).toEqual([]); expect((await getWorkspaceDb().chat_messages.get('thread')).version).toBe(3);
    service.dispose();
  });
  it('hides a canonical deletion without treating refresh denial as success', async () => {
    const s = subject(); s.requestTowerSyncFamily = vi.fn(async () => { throw new Error('403 denied'); }); s.toggleThreadArtefactBrowser(); await ready(s);
    await getWorkspaceDb().pg_record_rows.put({ key: 'thread:thread', family: 'thread', record_id: 'thread', operation: 'delete' });
    await vi.waitFor(() => expect(s.threadArtefactBrowser.cacheError).toMatch(/No readable/));
    expect(s.threadArtefactBrowser.rows).toEqual([]); expect(s.threadArtefactBrowser.error).toMatch(/403 denied/);
  });
  it('does not replace newer persisted membership with a stale read', async () => {
    const s = subject(); await getWorkspaceDb().chat_messages.put(local([], 5));
    await hydrateTowerPgThreadMetadata(s, 'thread', { channelId: 'channel', getTowerPgThread: async () => ({ thread: remote() }) });
    expect((await getWorkspaceDb().chat_messages.get('thread')).version).toBe(5);
  });
  it.each(['id', 'workspace_id', 'channel_id'])('rejects mismatched remote %s before persistence', async field => {
    const s = subject(); await expect(hydrateTowerPgThreadMetadata(s, 'thread', { channelId: 'channel', getTowerPgThread: async () => ({ thread: { ...remote(), [field]: 'foreign' } }) })).rejects.toThrow(/unavailable/);
    expect((await getWorkspaceDb().chat_messages.get('thread')).version).toBe(1);
  });
  it.each(['activeThreadId', 'currentWorkspaceKey', 'session', 'navSection'])('ignores late refresh after %s changes', async field => {
    const s = subject(); let complete;
    s.requestTowerSyncFamily = vi.fn((_f, id, options) => hydrateTowerPgThreadMetadata(s, options.threadId, { ...options, getTowerPgThread: () => new Promise(resolve => { complete = resolve; }) }));
    s.toggleThreadArtefactBrowser(); await vi.waitFor(() => expect(complete).toBeTypeOf('function'));
    s[field] = field === 'session' ? { npub: 'other' } : 'other'; s.syncThreadArtefactBrowserContext();
    complete({ thread: remote([], 2) }); await new Promise(resolve => setTimeout(resolve, 20));
    expect(s.threadArtefactBrowser).toBeNull(); expect((await getWorkspaceDb().chat_messages.get('thread')).version).toBe(1);
  });
  it('keeps cache and a truthful error on denied refresh; unknown formats recover through live observation', async () => {
    const s = subject(); s.requestTowerSyncFamily = vi.fn(async () => { throw new Error('403 denied'); }); s.toggleThreadArtefactBrowser(); await ready(s);
    await vi.waitFor(() => expect(s.threadArtefactBrowser.rows).toHaveLength(1)); expect(s.threadArtefactBrowser.error).toMatch(/403 denied/);
    await getWorkspaceDb().chat_messages.put({ ...local(), pg_metadata: { ambulando_thread_artefacts: { version: 2, items: [] } } });
    await vi.waitFor(() => expect(s.threadArtefactBrowser.formatError).toMatch(/unsupported/)); expect(s.threadArtefactBrowser.rows).toEqual([]);
    await getWorkspaceDb().chat_messages.put(local());
    await vi.waitFor(() => expect(s.threadArtefactBrowser.rows).toHaveLength(1)); expect(s.threadArtefactBrowser.formatError).toBe('');
  });
  it('never opens a removed cached member; uses the guarded native reference route for present members', async () => {
    const s = subject(); s.toggleThreadArtefactBrowser(); await ready(s);
    const member = s.threadArtefactBrowser.rows[0]; await s.openThreadArtefactMember(member);
    expect(s.handleMentionNavigate).toHaveBeenCalledWith('doc', doc);
    await getWorkspaceDb().chat_messages.put(local([], 3)); s.handleMentionNavigate.mockClear(); await s.openThreadArtefactMember(member);
    expect(s.handleMentionNavigate).not.toHaveBeenCalled(); expect(s.threadArtefactBrowser.error).toMatch(/no longer/);
  });
});

describe('attachment list focus visits', () => {
  it('uses the runtime fallback for heading and return focus', async () => {
    const heading = { focus: vi.fn() }; const toggle = { focus: vi.fn() };
    vi.stubGlobal('document', { getElementById: () => heading, querySelector: () => toggle });
    try {
      const s = subject(); s.toggleThreadArtefactBrowser(); await ready(s);
      expect(heading.focus).toHaveBeenCalledOnce();
      s.closeThreadArtefactBrowser(); await Promise.resolve();
      expect(toggle.focus).toHaveBeenCalledOnce();
    } finally { vi.unstubAllGlobals(); }
  });
  it('rechecks the visit after the reveal frame is scheduled', async () => {
    const heading = { focus: vi.fn() }; const frames = [];
    vi.stubGlobal('document', { getElementById: () => heading });
    vi.stubGlobal('requestAnimationFrame', callback => frames.push(callback));
    const s = subject(); s.toggleThreadArtefactBrowser(); await ready(s);
    expect(frames).toHaveLength(1); expect(heading.focus).not.toHaveBeenCalled();
    s.activeThreadId = 'another-thread'; frames[0]();
    expect(heading.focus).not.toHaveBeenCalled();
  });
  it.each(['navigate', 'reopen', 'dispose'])('does not steal focus after %s before the scheduled callback', async action => {
    const heading = { focus: vi.fn() }; const toggle = { focus: vi.fn() };
    vi.stubGlobal('document', { getElementById: () => heading, querySelector: () => toggle });
    try {
      const callbacks = []; const s = subject(); s.$nextTick = callback => callbacks.push(callback);
      s.toggleThreadArtefactBrowser(); s.closeThreadArtefactBrowser();
      if (action === 'navigate') s.activeThreadId = 'another-thread';
      if (action === 'reopen') s.toggleThreadArtefactBrowser();
      if (action === 'dispose') s.closeThreadArtefactBrowser(false);
      callbacks.splice(0, 2).forEach(callback => callback());
      expect(heading.focus).not.toHaveBeenCalled(); expect(toggle.focus).not.toHaveBeenCalled();
      if (action === 'reopen') { callbacks[0](); expect(heading.focus).toHaveBeenCalledOnce(); }
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('shared removal hydration', () => {
  it('accepts canonical removal through the detached hold transaction and preserves source/draft/frozen message', async () => {
    const api = await import('../src/api.js');
    const { upsertDocumentDraft, getDocumentDraft } = await import('../src/db.js');
    const { readPublicationHold } = await import('../src/docs/publication-holds.js');
    const s=subject(); s.threadInput='unsent';
    await getWorkspaceDb().documents.put({record_id:doc,pg_workspace_id:'ws',title:'source'});
    await upsertDocumentDraft({workspace_id:'ws',document_id:doc,content:'dirty source',draft_status:'dirty'});
    await getWorkspaceDb().chat_messages.put({record_id:'pending',pg_create_command:{body:'frozen',metadata:{original:true}}});
    s.toggleThreadArtefactBrowser(); await ready(s);
    const read=vi.spyOn(api,'getTowerPgThread').mockResolvedValue({thread:remote([ref()],2)});
    const write=vi.spyOn(api,'updateTowerPgThread').mockImplementation(async(_w,_t,body)=>({thread:{...remote([],3),metadata:body.metadata}}));
    try {
      await s.removeThreadArtefactMember({kind:'doc',id:doc});
      expect(write.mock.calls[0][2].row_version).toBe(2);
      expect(s.threadArtefactBrowser.rows).toEqual([]); expect(s.threadArtefactBrowser.status).toMatch(/Removed from thread/);
      expect((await readPublicationHold(getWorkspaceDb(),'ws',doc))?.generation).toBeTruthy();
      expect((await getDocumentDraft('ws',doc)).content).toBe('dirty source');
      expect(await getWorkspaceDb().documents.get(doc)).toBeTruthy(); expect(s.threadInput).toBe('unsent');
      expect((await getWorkspaceDb().chat_messages.get('pending')).pg_create_command).toEqual({body:'frozen',metadata:{original:true}});
    } finally {read.mockRestore();write.mockRestore();}
  });
  it.each(['activeThreadId','session','currentWorkspaceKey'])('does not send a mutation after %s changes during canonical read', async field => {
    const api=await import('../src/api.js');const s=subject();s.toggleThreadArtefactBrowser();await ready(s);
    let release;const read=vi.spyOn(api,'getTowerPgThread').mockImplementation(()=>new Promise(resolve=>{release=resolve;}));
    const write=vi.spyOn(api,'updateTowerPgThread');
    try {
      const pending=s.removeThreadArtefactMember({kind:'doc',id:doc});await vi.waitFor(()=>expect(release).toBeTypeOf('function'));
      s[field]=field==='session'?{npub:'other'}:'other'; release({thread:remote([],3)});await pending;
      expect(write).not.toHaveBeenCalled();expect((await getWorkspaceDb().chat_messages.get('thread')).version).toBe(2);
    } finally {read.mockRestore();write.mockRestore();}
  });
});

it('refuses to mutate when a newer canonical cache prevents acceptance of the read', async () => {
  const api=await import('../src/api.js');const s=subject();s.toggleThreadArtefactBrowser();await ready(s);
  await getWorkspaceDb().chat_messages.put(local([ref()],9));
  const read=vi.spyOn(api,'getTowerPgThread').mockResolvedValue({thread:remote([ref()],3)});
  const write=vi.spyOn(api,'updateTowerPgThread');
  try {await s.removeThreadArtefactMember({kind:'doc',id:doc});expect(write).not.toHaveBeenCalled();expect(s.threadArtefactBrowser.error).toMatch(/not accepted locally/);expect((await getWorkspaceDb().chat_messages.get('thread')).version).toBe(9);}
  finally{read.mockRestore();write.mockRestore();}
});
