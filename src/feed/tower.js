import { inboundFeedReaderRow } from '../translators/feed-reader.js';
import { resolvePgReaderActorId } from '../pg-reader-identity.js';
import { towerPgFeedRequest, getTowerPgWorkspaceMe } from '../api.js';
import { getWorkspaceDb } from '../db.js';
import { resolveTowerPgWorkspaceContext } from '../pg-read-hydrator.js';
import { feedContextKey, feedRowKey, putFeedRows } from './store.js';
import { E1_WORKSPACE_STATES, resolveWorkspaceE1State } from '../e1/workspace-mode.js';

export const FEEDS_UNAVAILABLE_ENCRYPTED = 'Feeds are not available in encrypted workspaces yet.';

/**
 * Feeds are an unqualified family for encrypted workspaces. They load only in a
 * positively standard workspace; encrypted or unresolved state sends no feed
 * request at all (fail closed, no plaintext path).
 */
export async function feedReaderState(store) {
  const c = resolveTowerPgWorkspaceContext(store);
  if (!c.workspaceId) return E1_WORKSPACE_STATES.STANDARD;
  const resolved = await resolveWorkspaceE1State(c).catch(() => ({ state: E1_WORKSPACE_STATES.UNKNOWN }));
  return resolved.state;
}
export async function feedReaderAllowed(store) {
  return (await feedReaderState(store)) === E1_WORKSPACE_STATES.STANDARD;
}
export function readerContext(store) {
  const c = resolveTowerPgWorkspaceContext(store);
  return { ...c, readerActorId: resolvePgReaderActorId(store) };
}
const IDENTITIES = new WeakMap();
export async function ensureFeedReaderIdentity(store, { readMe = getTowerPgWorkspaceMe } = {}) {
  const c = readerContext(store);
  if (c.readerActorId) return c;
  if (!c.workspaceId || !c.sessionNpub || (c.workspace.pgSessionNpub && c.workspace.pgSessionNpub !== c.sessionNpub)) throw new Error('reader_identity_pending');
  const key = JSON.stringify([c.baseUrl, c.workspaceId, c.sessionNpub, c.generation]);
  if (IDENTITIES.get(store)?.key === key) return IDENTITIES.get(store).promise;
  const promise = (async () => {
    const me = await readMe(c.workspaceId, { ...c });
    const n = readerContext(store);
    if (JSON.stringify([n.baseUrl, n.workspaceId, n.sessionNpub, n.generation]) !== key) throw new Error('feed_disposed');
    const workspace = { ...store.currentWorkspace, pgMe: me, pgSessionNpub: c.sessionNpub };
    if (!resolvePgReaderActorId({ session: store.session, currentWorkspace: workspace })) throw new Error('reader_identity_pending');
    // currentWorkspace is a computed getter over knownWorkspaces in Alpine.
    Object.assign(store.currentWorkspace, { pgMe: me, pgSessionNpub: c.sessionNpub });
    return readerContext(store);
  })();
  IDENTITIES.set(store, { key, promise });
  try { return await promise; } finally { if (IDENTITIES.get(store)?.promise === promise) IDENTITIES.delete(store); }
}
const validateReaderRow = inboundFeedReaderRow;
export async function hydrateFeedReader(store, { request = towerPgFeedRequest, db = getWorkspaceDb(), replay = true, allowed = feedReaderAllowed } = {}) {
  const before = readerContext(store), beforeKey = JSON.stringify([before.baseUrl, before.workspaceId, before.sessionNpub, before.generation]);
  // A quiet no-op (never a sync failure) where feeds are unavailable.
  if (!(await allowed(store))) return { subscriptions: 0, unavailable: 'encrypted_workspace' };
  const after = readerContext(store);
  if (JSON.stringify([after.baseUrl, after.workspaceId, after.sessionNpub, after.generation]) !== beforeKey) throw new Error('feed_disposed');
  const c = await ensureFeedReaderIdentity(store), context = feedContextKey(c), generation = c.generation;
  if (!c.readerActorId) throw new Error('reader_identity_pending');
  const current = () => { if (feedContextKey(readerContext(store)) !== context || readerContext(store).generation !== generation) throw new Error('feed_disposed'); };
  const readPages = async (suffix, field, state = false) => {
    const seen = new Set(), rows = []; let cursor;
    do {
      current(); const page = await request(c.workspaceId, suffix, { ...c, cursor }); current();
      if (!Array.isArray(page[field]) || !(page.next_cursor === null || typeof page.next_cursor === 'string') || page[field].length > 200) throw new Error('invalid_reader_page');
      for (const row of page[field]) rows.push(validateReaderRow(row, c, state));
      cursor = page.next_cursor;
      if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new Error('reader_pagination_bound'); if (cursor) seen.add(cursor);
    } while (cursor);
    return rows;
  };
  const subs = await readPages('', 'subscriptions');
  await putFeedRows(db, 'feed_subscriptions', context, subs, current);
  for (const sub of subs) await putFeedRows(db, 'feed_item_states', context, await readPages(`/${encodeURIComponent(sub.id)}/item-states`, 'item_states', true), current);
  if (replay && typeof store.commandTowerWorkspace === 'function') {
    const intents = await db.feed_commands.where('context').equals(context).toArray();
    for (const intent of intents) {
      current(); const sub = subs.find(s => s.id === intent.subscription_id);
      if (!sub || sub.status !== 'active') { await db.feed_commands.delete(intent.mutation_id); continue; }
      try { await store.commandTowerWorkspace('feed-state.patch', intent.input, { clientMutationId: intent.input.body.mutation_id }); } catch { /* Pending original-partition intent remains visible. */ }
    }
  }
  return { subscriptions: subs.length };
}
export function prepareFeedCommand(store, name, input, { request = towerPgFeedRequest, db = getWorkspaceDb() } = {}) {
  const c = readerContext(store), context = feedContextKey(c), generation = c.generation;
  const current = () => { if (feedContextKey(readerContext(store)) !== context || readerContext(store).generation !== generation) throw new Error('feed_disposed'); };
  if (!c.readerActorId) throw new Error('reader_identity_pending');
  const queueId = input.queueId || input.body.mutation_id;
  let body = structuredClone(input.body), suffix = input.subscriptionId ? `/${encodeURIComponent(input.subscriptionId)}` : '';
  const state = name === 'feed-state.patch';
  if (state) suffix += '/item-states';
  const method = state ? 'PUT' : name === 'feed-subscription.create' ? 'POST' : 'PATCH';
  return { entityKey: state ? feedRowKey(context, input.subscriptionId, body.item_id) : `feed-subscription:${input.subscriptionId || JSON.stringify(body.source)}`,
    optimistic: state ? async () => { current(); await db.feed_commands.put({ mutation_id: queueId, context, subscription_id: input.subscriptionId, input: { ...structuredClone(input), queueId } }); } : undefined,
    execute: async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        current();
        try { return await request(c.workspaceId, suffix, { ...c, method, body }); }
        catch (e) {
          if (!state || e.status !== 409 || e.code !== 'state_conflict' || attempt === 2) throw e;
          await hydrateFeedReader(store, { request, db, replay: false }); current();
          const sub = await db.feed_subscriptions.get(feedRowKey(context, input.subscriptionId));
          if (sub?.status !== 'active') throw new Error('subscription_unsubscribed');
          const latest = await db.feed_item_states.get(feedRowKey(context, input.subscriptionId, body.item_id));
          body = { ...body, expected_row_version: latest?.row_version || 0, mutation_id: crypto.randomUUID() };
          await db.feed_commands.put({ mutation_id: queueId, context, subscription_id: input.subscriptionId, input: { ...structuredClone(input), body: structuredClone(body), queueId } });
        }
      }
      throw new Error('state_conflict');
    },
    reconcile: async result => { current(); const row = validateReaderRow(state ? result.item_state : result.subscription, c, state); await putFeedRows(db, state ? 'feed_item_states' : 'feed_subscriptions', context, [row], current); if (state) await db.feed_commands.delete(queueId); return result; },
    fail: state ? async e => {
      current();
      if ([400, 401, 403, 404, 409].includes(e.status) || ['subscription_unsubscribed', 'state_conflict'].includes(e.message)) await db.feed_commands.delete(queueId);
    } : undefined,
  };
}
