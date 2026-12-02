import { liveQuery } from 'dexie';
import { getWorkspaceDb } from '../db.js';
import { genericInboxContext } from './inbox-store.js';
import { inboxCounter, joinInboxSource } from './inbox-commands.js';
import { freshFileSource } from './source-snapshot.js';
const subscriptions = new WeakMap();
const contextOrNull = store => { try { return genericInboxContext(store); } catch { return null; } };
export const genericInboxManagerMixin = {
  genericInboxRows: [],
  genericInboxSources: [],
  genericInboxState: null,
  genericInboxShowDismissed: false,
  genericInboxNotice: '',
  holdGenericInboxFileSources() {
    if (this.genericInboxState) this.genericInboxState = { ...this.genericInboxState, fileSourcesFresh: false };
  },
  disposeGenericInbox() {
    subscriptions.get(this)?.subscription?.unsubscribe();
    subscriptions.delete(this);
    this.genericInboxRows = [];
    this.genericInboxSources = [];
    this.genericInboxState = null;
  },
  activateGenericInbox() {
    const context = contextOrNull(this);
    if (subscriptions.get(this)?.key === context?.key) return;
    subscriptions.get(this)?.subscription?.unsubscribe();
    subscriptions.delete(this);
    this.genericInboxRows = [];
    this.genericInboxSources = [];
    this.genericInboxState = null;
    if (!context) return;
    const db = getWorkspaceDb();
    const entry = { key: context.key };
    subscriptions.set(this, entry);
    entry.subscription = liveQuery(async () => ({
      rows: await db.generic_inbox_rows.where('context').equals(context.key).toArray(),
      state: await db.generic_inbox_state.get(context.key),
      sources: await db.pg_resource_attention.toArray(),
    })).subscribe({ next: result => {
      if (subscriptions.get(this) !== entry || contextOrNull(this)?.key !== context.key) return;
      this.genericInboxRows = result.rows;
      this.genericInboxSources = result.sources;
      this.genericInboxState = result.state ?? null;
    }, error: () => { this.genericInboxNotice = 'Could not load saved inbox state.'; } });
    void this.requestTowerSyncFamily?.('generic-inbox').catch(() => {});
  },
  projectGenericInboxCards(cards) {
    if (!this.genericInboxState?.ready) return this.genericInboxState?.everGeneric ? [] : cards;
    const states = new Map(this.genericInboxRows.filter(entry => !entry.row.deleted_at).map(entry => [`${entry.row.resource_type}:${entry.row.resource_id}`, entry.row]));
    const sources = new Map(this.genericInboxSources.filter(row => row.attention_eligible).map(row => [row.record_id, row]));
    return cards.flatMap(card => {
      const resourceType = card.inboxKind === 'chat' ? 'thread' : card.inboxKind;
      const resourceId = resourceType === 'thread' ? card.id : resourceType === 'file' ? card.record_id : card.recordId;
      let source;
      if (resourceType === 'file') {
        const now = this.getAgentActivityNowMs?.() ?? Date.now();
        source = freshFileSource(this.genericInboxState, resourceId, contextOrNull(this), Date.now());
        if (!source) {
          const time = Date.parse(card.inboxActivityAt);
          return !this.genericInboxShowDismissed && Number.isFinite(time) && time >= now - 5 * 86400000 && time <= now ? [{ ...card, genericInbox: undefined }] : [];
        }
      }
      source ??= sources.get(`${resourceType}:${resourceId}`);
      if (!source || this.genericInboxSourceMatchesContext?.(source) === false) return [];
      const state = states.get(`${resourceType}:${resourceId}`);
      let joined;
      try { joined = joinInboxSource({ ...source, authorized: true, activity_at: card.inboxActivityAt }, state, { now: this.getAgentActivityNowMs?.() ?? Date.now() }); } catch { return []; }
      if (!joined || joined.inbox_dismissed !== this.genericInboxShowDismissed) return [];
      return [{ ...card, isUnread: joined.inbox_unread, genericInbox: { resourceType, resourceId, scopeId: source.scope_id, channelId: source.channel_id, activityVersion: inboxCounter(source.activity_version), observedInboxVersion: String(joined.inbox_version) } }];
    });
  },
  openGenericInboxCard(card, trigger = null) {
    if (card.inboxKind === 'chat') return this.openAutopilotOverviewThread(card);
    if (card.inboxKind === 'task') return this.openAutopilotOverviewTask(card);
    if (card.inboxKind === 'document') return this.openAutopilotOverviewDocument(card);
    if (card.inboxKind === 'file') {
      const preview = this.openFilePreview(card, trigger);
      const requestId = this.filePreviewRequestId;
      if (card.genericInbox) void Promise.resolve(preview).then(() => {
        if (this.filePreviewRequestId === requestId && this.chatImagePreviewModal?.open && !this.chatImagePreviewModal.loading && !this.chatImagePreviewModal.error) return this.runGenericInboxCommand(card, 'view');
      }).catch(() => {});
      return preview;
    }
  },
  async runGenericInboxCommand(card, intent) {
    const observed = card.genericInbox;
    if (!observed || !this.genericInboxState?.ready) return false;
    const context = genericInboxContext(this);
    if (observed.resourceType === 'file') {
      const now = this.getAgentActivityNowMs?.() ?? Date.now();
      const witness = freshFileSource(this.genericInboxState, observed.resourceId, context, Date.now());
      const visible = this.autopilotOverviewFiles?.find(row => row.record_id === observed.resourceId);
      const time = Date.parse(visible?.activityAt || visible?.updated_at || visible?.created_at || visible?.uploaded_at || '');
      if (!witness || !visible || this.genericInboxSourceMatchesContext?.(visible) === false || !Number.isFinite(time) || time < now - 5 * 86400000 || time > now) return false;
    }
    const service = this.getTowerSyncService();
    const mutationId = crypto.randomUUID();
    try {
      await service.materialize('workspace-bundle', { generic_inbox_operation: { action: 'queue', context, command: { ...observed, intent, mutationId } } }, { workspaceDbKey: this.workspaceDbKey, store: this.buildTowerPgMaterializationStoreSnapshot() });
      await this.requestTowerSyncFamily('generic-inbox');
      if (contextOrNull(this)?.key !== context.key) return false;
      const state = await getWorkspaceDb().generic_inbox_state.get(context.key);
      const pending = state?.pending.find(op => op.id === mutationId);
      this.genericInboxNotice = pending?.conflict ? state.error : pending ? 'Inbox change is waiting to synchronize.' : 'Inbox change saved.';
      return !pending;
    } catch {
      if (contextOrNull(this)?.key !== context.key) return false;
      this.genericInboxNotice = 'Inbox change is waiting to synchronize. Reconnect to retry.';
      return false;
    }
  },
  async markGenericInboxViewed(resourceType, resourceId, activityVersion) {
    if (!this.genericInboxState?.everGeneric) return null;
    if (!this.genericInboxState.ready) return false;
    const source = resourceType === 'file'
      ? freshFileSource(this.genericInboxState, resourceId, contextOrNull(this), Date.now())
      : this.genericInboxSources.find(row => row.record_id === `${resourceType}:${resourceId}` && row.attention_eligible);
    if (!source) return false;
    const state = this.genericInboxRows.find(entry => entry.row.resource_type === resourceType && entry.row.resource_id === resourceId)?.row;
    return this.runGenericInboxCommand({ genericInbox: { resourceType, resourceId, scopeId: source.scope_id, channelId: source.channel_id, activityVersion: inboxCounter(activityVersion ?? source.activity_version), observedInboxVersion: String(state?.inbox_version ?? 0) } }, 'view');
  },
};
