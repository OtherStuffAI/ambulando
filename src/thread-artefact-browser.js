import { liveQuery } from 'dexie';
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
    this.threadArtefactBrowser = { boundary: control.boundary, rows: [], version: null, confirmedVersion: null, busy: false, error: '', formatError: '', cacheError: '', status: 'Reading cached attachments…' };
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
  async openThreadArtefactMember(member) {
    const control = controllers.get(this);
    if (!control || !active(this, control)) return;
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
