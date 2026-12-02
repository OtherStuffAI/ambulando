import { expect, it, vi } from 'vitest';
import commands from './fixtures/app-data/inbox-commands.v1.json';
import joins from './fixtures/app-data/inbox-joins.v1.json';
import { planInboxCommand, joinInboxSource } from '../src/app-data/inbox-commands.js';
vi.mock('../src/app-data/inbox-store.js', async original => ({ ...await original(), genericInboxContext: store => store.testContext }));
import { genericInboxManagerMixin } from '../src/app-data/inbox-manager.js';
const vector = commands.vectors.find(v => v.name === 'file-partition');
const id = vector.input.resourceId;
function harness() {
  const card = { file_record_id: id, file_row_version: vector.input.activityVersion, object_id: 'storage-object-is-not-file-identity', inboxKind: 'file', inboxActivityAt: new Date(joins.now).toISOString(), activityAt: new Date(joins.now).toISOString(), scope_id: vector.input.scopeId, channel_id: vector.input.channelId };
  const store = { ...genericInboxManagerMixin, testContext: { key: 'fixture-actor-workspace', generation: 1 }, genericInboxRows: [], genericInboxSources: [],
    genericInboxShowDismissed: false, getAgentActivityNowMs: () => joins.now, autopilotOverviewFiles: [card], genericInboxSourceMatchesContext: () => true };
  store.genericInboxState = { ready: true, everGeneric: true };
  const project = () => store.projectGenericInboxCards([card]);
  const command = intent => {
    const observed = project()[0].genericInbox;
    const existing = store.genericInboxRows[0]?.row ?? null;
    const plan = planInboxCommand({ ...observed, existing, intent, mutationId: 'golden.1' });
    if (intent === 'dismiss' && !existing) expect(plan).toEqual(vector.expected);
    store.genericInboxRows = [{ row: { ...existing, ...plan.data, id: plan.key, row_version: String(BigInt(existing?.row_version ?? '0') + 1n) } }];
  };
  return { store, card, project, command };
}
it('joins real file record identity through Home/Deck projection and frozen dismissal/Undo/unread/read commands', () => {
  const { store, card, project, command } = harness();
  expect(project()[0].genericInbox.resourceId).toBe(id);
  command('dismiss'); expect(project()).toEqual([]);
  store.genericInboxShowDismissed = true;
  expect(project()).toHaveLength(1);
  command('restore'); expect(project()).toEqual([]);
  store.genericInboxShowDismissed = false;
  command('unread'); expect(project()[0].isUnread).toBe(true);
  command('view'); expect(project()[0].isUnread).toBe(false);
  command('dismiss'); expect(project()).toEqual([]);
  card.file_row_version = String(BigInt(card.file_row_version) + 1n); // a new file revision resurfaces
  expect(project()).toHaveLength(1);
  expect(store.genericInboxSources).toEqual([]); // no file channel/global badge rows
});
it('replays the frozen native join vectors with file partition identity', () => {
  for (const v of joins.vectors) {
    const source = { ...v.source, resource_type: 'file' };
    const state = v.state ? { ...v.state, resource_type: 'file' } : v.state;
    const result = joinInboxSource(source, state, { scopeId: joins.scopeId, now: joins.now });
    if (v.expected === null) expect(result).toBeNull();
    else expect(result).toMatchObject(v.expected);
  }
});
it.each([false, true])('marks only a successfully opened preview read, preview failure=%s', async failed => {
  const { store, project } = harness();
  const card = project()[0];
  store.openFilePreview = vi.fn(async () => { store.chatImagePreviewModal = { open: true, loading: false, error: failed ? 'denied' : '' }; });
  store.runGenericInboxCommand = vi.fn();
  await store.openGenericInboxCard(card);
  await Promise.resolve();
  if (failed) expect(store.runGenericInboxCommand).not.toHaveBeenCalled();
  else expect(store.runGenericInboxCommand).toHaveBeenCalledWith(card, 'view');
});
it('keeps a comment-only change from resetting a dismissal because the File row_version is unchanged', () => {
  const { store, card, project, command } = harness();
  command('dismiss');
  card.activityAt = card.inboxActivityAt = new Date(joins.now).toISOString();
  expect(project()).toEqual([]);
  expect(store.genericInboxRows[0].row.inbox_dismissed_activity_version).toBe(String(card.file_row_version));
});
it('shows a card with no current File token without controls', () => {
  const { project, card } = harness();
  card.file_row_version = 0;
  expect(project()[0].genericInbox).toBeUndefined();
});
it.each(['actor', 'workspace', 'generation', 'scope', 'revocation'])('rejects a stale file command after %s', async reason => {
  const { store, project } = harness();
  const card = project()[0];
  if (reason === 'revocation') store.autopilotOverviewFiles = [];
  if (reason === 'actor' || reason === 'workspace') store.testContext = { ...store.testContext, key: store.testContext.key + reason };
  if (reason === 'generation') store.testContext = { ...store.testContext, generation: 2 };
  if (reason === 'scope') store.genericInboxSourceMatchesContext = () => false;
  store.getTowerSyncService = () => ({ materialize: vi.fn(async () => { throw new Error('stale command was queued'); }) });
  expect(await store.runGenericInboxCommand(card, 'dismiss')).toBe(false);
});

it('does not mark a decoded preview read after its workspace generation changes', async () => {
  const { store, project } = harness();
  let finish;
  store.openFilePreview = () => new Promise(resolve => { finish = resolve; });
  store.runGenericInboxCommand = vi.fn();
  const pending = store.openGenericInboxCard(project()[0]);
  store.testContext = { ...store.testContext, generation: 2 };
  store.chatImagePreviewModal = { open: true, loading: false, error: '' };
  finish(); await pending; await Promise.resolve();
  expect(store.runGenericInboxCommand).not.toHaveBeenCalled();
});
