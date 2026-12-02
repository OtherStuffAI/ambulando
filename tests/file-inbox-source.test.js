import { expect, it, vi } from 'vitest';
import commands from './fixtures/app-data/inbox-commands.v1.json';
import joins from './fixtures/app-data/inbox-joins.v1.json';
import { planInboxCommand, joinInboxSource } from '../src/app-data/inbox-commands.js';
const fixture = vi.hoisted(() => ({ selection: { alias: 'fixture', profileVersion: '99', profileChecksum: 'fixture' } }));
vi.mock('../src/app-data/source-snapshot.js', async original => {
  const actual = await original();
  return { ...actual, freshFileSource: (state, id, context, now) => actual.freshFileSource(state, id, context, now, [fixture.selection]) };
});
vi.mock('../src/app-data/inbox-store.js', async original => ({ ...await original(), genericInboxContext: store => store.testContext }));
import { genericInboxManagerMixin } from '../src/app-data/inbox-manager.js';
import { SOURCE_CAPTURE_SESSION } from '../src/app-data/source-snapshot.js';
const vector = commands.vectors.find(v => v.name === 'file-partition');
const id = vector.input.resourceId;
function harness() {
  const card = { record_id: id, object_id: 'storage-object-is-not-file-identity', inboxKind: 'file', inboxActivityAt: new Date(joins.now).toISOString(), activityAt: new Date(joins.now).toISOString(), scope_id: vector.input.scopeId, channel_id: vector.input.channelId };
  const store = { ...genericInboxManagerMixin, testContext: { key: 'fixture-actor-workspace', generation: 1 }, genericInboxRows: [], genericInboxSources: [],
    genericInboxShowDismissed: false, getAgentActivityNowMs: () => joins.now, autopilotOverviewFiles: [card], genericInboxSourceMatchesContext: () => true };
  store.genericInboxState = { ready: true, everGeneric: true, fileSourcesFresh: true, sourceSelection: fixture.selection, fileSources: {
    [id]: { resource_type: 'file', resource_id: id, contextKey: store.testContext.key, generation: 1, selection: fixture.selection, monotonicExpiresAt: performance.now() + 30000, captureSession: SOURCE_CAPTURE_SESSION, expiresAt: Date.now() + 30000,
      scope_id: card.scope_id, channel_id: card.channel_id, activity_version: vector.input.activityVersion },
  } };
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
  const { store, project, command } = harness();
  expect(project()[0].genericInbox.resourceId).toBe(id);
  command('dismiss'); expect(project()).toEqual([]);
  store.genericInboxShowDismissed = true;
  expect(project()).toHaveLength(1);
  command('restore'); expect(project()).toEqual([]);
  store.genericInboxShowDismissed = false;
  command('unread'); expect(project()[0].isUnread).toBe(true);
  command('view'); expect(project()[0].isUnread).toBe(false);
  command('dismiss'); expect(project()).toEqual([]);
  store.genericInboxState.fileSources[id].activity_version = '9007199254740994';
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
it.each(['expiry', 'revocation', 'actor', 'workspace', 'profile', 'generation', 'scope'])('holds file controls after %s and rejects stale enqueue', async reason => {
  const { store, project } = harness();
  const card = project()[0];
  if (reason === 'expiry') store.genericInboxState.fileSources[id].expiresAt = Date.now();
  if (reason === 'revocation') store.autopilotOverviewFiles = [];
  if (reason === 'actor' || reason === 'workspace') store.testContext.key += reason;
  if (reason === 'profile') store.genericInboxState.sourceSelection = null;
  if (reason === 'generation') store.testContext.generation++;
  if (reason === 'scope') store.genericInboxSourceMatchesContext = () => false;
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
