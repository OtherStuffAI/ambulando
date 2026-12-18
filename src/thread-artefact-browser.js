import { liveQuery } from 'dexie';
import { getTowerPgThread, updateTowerPgThread } from './api.js';
import { hydrateTowerPgThreadMetadata } from './pg-read-hydrator.js';
import Alpine from 'alpinejs';
import { getWorkspaceDb } from './db.js';
import { resolveTowerPgWorkspaceContext } from './pg-workspace-context.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const controllers = new WeakMap();
const focusVisits = new WeakMap();
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value, keys) => object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

// Same app-owned v1 contract as Android/Mac. Absent and initialized empty differ.
export function readThreadArtefactMembers(metadata) {
  if (!object(metadata) || !Object.hasOwn(metadata, 'ambulando_thread_artefacts')) return null;
  const value = metadata.ambulando_thread_artefacts;
  if (!keysAre(value, ['version', 'items']) || value.version !== 1 || !Array.isArray(value.items) || value.items.length > 32
    || value.items.some(item => !keysAre(item, ['kind', 'id']) || !['doc', 'file'].includes(item.kind) || typeof item.id !== 'string' || !UUID.test(item.id))) {
    throw new Error('This thread uses an unsupported attachment format. Update the app before browsing attachments.');
  }
  return [...new Map(value.items.map(item => {
    const member = { kind: item.kind, id: item.id.toLowerCase() };
    return [`${member.kind}:${member.id}`, member];
  })).values()];
}

// Remove one canonical identity, never replay a cached whole list or an uncertain write.
export async function removeThreadArtefactMembership(member, { read, write, assertCurrent }) {
  if (!member || !['doc', 'file'].includes(member.kind) || typeof member.id !== 'string' || !UUID.test(member.id)) throw new Error('Invalid attachment identity');
  member = { kind: member.kind, id: member.id.toLowerCase() };
  const contains = members => members?.some(item => item.kind === member.kind && item.id === member.id.toLowerCase());
  const membersOf = row => {
    if (row.metadata != null && !object(row.metadata)) throw new Error('Unsupported thread metadata');
    return readThreadArtefactMembers(row.metadata || {});
  };
  for (let attempt = 0; attempt < 4; attempt++) {
    assertCurrent();
    const base = await read();
    assertCurrent();
    const members = membersOf(base);
    if (members === null) throw new Error('Thread attachments are no longer initialized. Refresh before retrying.');
    if (!contains(members)) return base;
    if (base.can_write === false || base.archived_at || base.record_state === 'archived') throw new Error('This thread cannot be changed.');
    const metadata = { ...base.metadata, ambulando_thread_artefacts: { version: 1,
      items: members.filter(item => item.kind !== member.kind || item.id !== member.id.toLowerCase()) } };
    try {
      const saved = await write(base, metadata);
      assertCurrent();
      if (membersOf(saved) === null || contains(membersOf(saved))) throw new Error('Removal was not acknowledged.');
      return saved;
    } catch (error) {
      assertCurrent();
      if (error.status === 409) continue;
      if (error.status >= 400 && error.status < 500) throw error;
      const observed = await read();
      assertCurrent();
      const current = membersOf(observed);
      if (current !== null && !contains(current)) return observed;
      throw new Error('Removal could not be confirmed. Latest attachments were refreshed; retry explicitly if still wanted.', { cause: error });
    }
  }
  throw new Error('Attachments changed repeatedly. Refresh and retry.');
}

function boundary(store) {
  const c = resolveTowerPgWorkspaceContext(store);
  return JSON.stringify([c.workspaceId, c.workspaceOwnerNpub, c.baseUrl, c.appNpub, c.sessionNpub, c.generation,
    store.currentWorkspaceKey, store.activeThreadId, store.deckThreadTowerId, store.activeChannelId,
    store.navSection, store.threadHistoryGeneration, store.deckThreadComposerOpen]);
}
function active(store, control) {
  return controllers.get(store) === control && getWorkspaceDb() === control.db && boundary(store) === control.boundary;
}
async function readList(control) {
  const row = await control.db.chat_messages.get(control.threadId);
  const canonical = await control.db.pg_record_rows.bulkGet([`thread:${control.threadId}`, `channel:${control.channelId}`]);
  if (canonical.some(record => record?.operation === 'delete' || record?.row?.deleted_at) || !row || row.pg_record_type !== 'thread' || row.pg_workspace_id !== control.workspaceId || row.channel_id !== control.channelId
    || row.record_state === 'deleted' || row.pg_access_status === 'stale' || row.can_read === false || row.readable === false) {
    return { rows: [], version: null, cacheError: 'No readable thread attachment list is cached. Refresh to try again.' };
  }
  let members;
  try { members = readThreadArtefactMembers(row.pg_metadata) || []; }
  catch (error) { return { rows: [], version: row.version, cacheError: '', formatError: error.message }; }
  const sources = await control.db.documents.bulkGet(members.map(item => item.id));
  return { version: row.version, rows: members.map((item, index) => {
    const source = sources[index];
    const readable = source && (source.pg_workspace_id || source.workspace_id) === control.workspaceId
      && source.record_state !== 'deleted' && source.can_read !== false && source.readable !== false && source.pg_access_status !== 'stale';
    return { ...item, key: `${item.kind}:${item.id}`, title: readable ? (source.title || (item.kind === 'doc' ? 'Document' : 'File') + ' ' + (index + 1)) : (item.kind === 'doc' ? 'Document' : 'File') + ' ' + (index + 1) };
  }), cacheError: '' };
}

export const threadArtefactBrowserMixin = {
  threadArtefactBrowser: null,
  get threadArtefactBrowserVisible() {
    return Boolean(this.threadArtefactBrowser && this.threadArtefactBrowser.boundary === boundary(this));
  },
  syncThreadArtefactBrowserContext() {
    if (this.threadArtefactBrowser && !this.threadArtefactBrowserVisible) this.closeThreadArtefactBrowser(false);
  },
  closeThreadArtefactBrowser(focus = true) {
    const control = controllers.get(this);
    const restore = focus && control && active(this, control);
    control?.subscription?.unsubscribe();
    controllers.delete(this);
    this.threadArtefactBrowser = null;
    const visit = {};
    focusVisits.set(this, visit);
    if (restore) (this.$nextTick || Alpine.nextTick)(() => {
      if (focusVisits.get(this) === visit && !controllers.has(this)
        && getWorkspaceDb() === control.db && boundary(this) === control.boundary) {
        document.querySelector('[data-thread-artefacts-toggle]')?.focus();
      }
    });
  },
  toggleThreadArtefactBrowser() {
    if (this.threadArtefactBrowserVisible) { this.closeThreadArtefactBrowser(); return; }
    this.closeThreadArtefactBrowser(false);
    const parent = this.getActiveThreadRecord?.();
    const threadId = this.deckThreadTowerId || parent?.pg_thread_id || (parent?.pg_record_type === 'thread' ? parent.record_id : '');
    const channelId = parent?.channel_id || this.activeChannelId;
    const context = resolveTowerPgWorkspaceContext(this);
    if (!this.isTowerPgMode || !threadId || !channelId || !context.workspaceId || this.deckThreadComposerOpen) return;
    const control = { db: getWorkspaceDb(), boundary: boundary(this), threadId, channelId, workspaceId: context.workspaceId, request: 0, visitId: crypto.randomUUID() };
    controllers.set(this, control);
    this.threadArtefactBrowser = { boundary: control.boundary, rows: [], version: null, confirmedVersion: null, busy: false, removing: false, error: '', formatError: '', cacheError: '', status: 'Reading cached attachments…' };
    control.subscription = liveQuery(() => readList(control)).subscribe({
      next: list => {
        if (!active(this, control)) return;
        Object.assign(this.threadArtefactBrowser, { formatError: '' }, list);
        if (!this.threadArtefactBrowser.busy && this.threadArtefactBrowser.confirmedVersion !== list.version) this.threadArtefactBrowser.status = 'Cached attachments · refresh to confirm';
      },
      error: error => {
        if (!active(this, control)) return;
        Object.assign(this.threadArtefactBrowser, { rows: [], formatError: error.message });
      },
    });
    // x-show reveals on the next animation frame, after Alpine's effect flush.
    (this.$nextTick || Alpine.nextTick)(() => requestAnimationFrame(() => {
      if (active(this, control)) document.getElementById('thread-artefacts-heading')?.focus();
    }));
    void this.refreshThreadArtefactBrowser();
  },
  async refreshThreadArtefactBrowser() {
    const control = controllers.get(this);
    if (!control || !active(this, control) || this.threadArtefactBrowser.busy) return;
    const request = ++control.request;
    const current = () => active(this, control) && request === control.request;
    Object.assign(this.threadArtefactBrowser, { busy: true, error: '', status: 'Cached attachments · refreshing…' });
    try {
      if (globalThis.navigator?.onLine === false) throw new Error('Offline. Cached attachments have not been confirmed.');
      const result = await this.requestTowerSyncFamily('thread-metadata', `${control.threadId}:${control.visitId}`, { threadId: control.threadId, channelId: control.channelId, force: true, isCurrent: current });
      if (!current()) return;
      if (!result || result.deferred) throw new Error('Refresh was deferred. Cached attachments have not been confirmed.');
      const list = await readList(control);
      if (!current()) return;
      Object.assign(this.threadArtefactBrowser, { formatError: '' }, list, { confirmedVersion: result.version,
        status: list.formatError || list.cacheError ? 'Attachment list unavailable' : list.version === result.version ? 'Thread attachments refreshed' : 'Newer cached attachments · refresh to confirm' });
    } catch (error) {
      if (current()) Object.assign(this.threadArtefactBrowser, { error: `Could not refresh attachments: ${error.message}`, status: 'Cached attachments · not confirmed' });
    } finally {
      if (current()) this.threadArtefactBrowser.busy = false;
    }
  },
  async removeThreadArtefactMember(member) {
    const control = controllers.get(this);
    if (!control || !active(this, control) || this.threadArtefactBrowser.busy || this.internalLinkOpening) return;
    const assertCurrent = () => {
      if (!active(this, control)) throw new Error('Thread attachment visit changed');
      if (globalThis.navigator?.onLine === false) throw new Error('Offline. Removal requires a connection; nothing is queued.');
    };
    const context = resolveTowerPgWorkspaceContext(this);
    const options = { baseUrl: context.baseUrl, appNpub: context.appNpub, beforeRequest: assertCurrent };
    const hydrate = async request => {
      assertCurrent();
      let canonical;
      await hydrateTowerPgThreadMetadata(this, control.threadId, { channelId: control.channelId,
        isCurrent: () => active(this, control), getTowerPgThread: async () => {
          assertCurrent();
          const result = await request();
          assertCurrent();
          canonical = result?.thread || result;
          return result;
        } });
      assertCurrent();
      const accepted = await readList(control);
      assertCurrent();
      if (accepted.cacheError || accepted.version !== canonical.row_version) throw new Error('Canonical attachments were not accepted locally. Refresh before retrying.');
      return canonical;
    };
    Object.assign(this.threadArtefactBrowser, { busy: true, removing: true, error: '', status: 'Removing attachment from thread…' });
    try {
      const saved = await removeThreadArtefactMembership(member, {
        assertCurrent,
        read: () => hydrate(() => getTowerPgThread(context.workspaceId, control.threadId, options)),
        write: (base, metadata) => hydrate(async () => {
          const result = await updateTowerPgThread(context.workspaceId, control.threadId, { row_version: base.row_version, metadata }, options);
          if (!Number.isSafeInteger(result?.thread?.row_version) || result.thread.row_version <= base.row_version) throw new Error('Invalid removal acknowledgement');
          return result;
        }),
      });
      const list = await readList(control);
      assertCurrent();
      Object.assign(this.threadArtefactBrowser, { formatError: '' }, list, { confirmedVersion: saved.row_version,
        status: list.version === saved.row_version && !list.cacheError && !list.formatError ? 'Removed from thread · source preserved' : 'Attachments changed again · refresh to confirm' });
      (this.$nextTick || Alpine.nextTick)(() => {
        if (active(this, control)) document.getElementById('thread-artefacts-heading')?.focus();
      });
    } catch (error) {
      if (active(this, control)) Object.assign(this.threadArtefactBrowser, { error: error.message, status: 'Removal not confirmed · refresh or retry' });
    } finally {
      if (active(this, control)) Object.assign(this.threadArtefactBrowser, { busy: false, removing: false });
    }
  },
  async openThreadArtefactMember(member) {
    const control = controllers.get(this);
    if (!control || !active(this, control) || this.threadArtefactBrowser.removing) return;
    try {
      const list = await readList(control);
      if (!active(this, control)) return;
      if (!list.rows.some(row => row.key === member.key)) throw new Error('This attachment is no longer in the cached thread list. Refresh before opening.');
      const opened = await this.handleMentionNavigate(member.kind, member.id);
      if (opened) this.closeThreadArtefactBrowser(false);
      else if (active(this, control)) this.threadArtefactBrowser.error = this.internalLinkOpenError || 'This attachment could not be opened.';
    } catch (error) {
      if (active(this, control)) this.threadArtefactBrowser.error = error.message;
    }
  },
};
