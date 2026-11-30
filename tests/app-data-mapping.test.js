import { describe, expect, it } from 'vitest';
import {
  CODECS, MappingError, NEW_ROW_KEYS, batchRequest, capabilitiesRequest, commands, derivedRowId, manifestArtefact, mutationRequest, normalizeFeedSource,
  parseBatchResponse, parseCapabilitiesResponse, parseMutationResponse, parseQueryPage, parseSyncPage, parseSyncResponse, planRequest, queryRequest,
  readRequest, routeFromCapabilities, sourceKeyDigest, syncRequest, toGeneric, toTyped,
} from '../src/app-data/index.js';

const WS = '2e5caefd-dd65-45d2-b747-ee874e8e5fc9';
const ACTOR = 'a942733d-a8b4-44d2-b18f-6a1ef8c1f4d9';
const APP = 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5';
// Held families are not in the release manifest; `candidate` is the rehearsal switch that lets
// the request builders address them so the codecs and FK/batch rules stay covered.
const releaseCtx = { workspaceId: WS, appNpub: APP };
const ctx = { ...releaseCtx, candidate: true };
const U = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// What NStack returns for a stored row: server-derived system fields, string versions.
const stored = (data, key, version = '1') => ({
  id: key, workspace_id: WS, row_version: version, created_at: '2026-11-01T10:00:00.123456+00:00', created_by_actor_id: ACTOR,
  updated_at: '2026-11-02T10:00:00.654321+00:00', updated_by_actor_id: ACTOR, deleted_at: null, container_id: null, ...data,
});

// Typed rows exactly as record-delta delivers them (to_jsonb of the Tower table row).
const typedRows = {
  personal_pin: [
    { id: U(1), workspace_id: WS, actor_id: ACTOR, thread_id: U(10), resource_type: 'thread', resource_id: U(10), channel_id: U(20), scope_id: U(30),
      root_record_id: U(11), pinned: true, pinned_at: '2026-10-01T00:00:00+00:00', order_position: 2, row_version: 3, updated_at: '2026-11-02T10:00:00.654321+00:00' },
    { id: U(2), workspace_id: WS, actor_id: ACTOR, thread_id: null, resource_type: 'channel', resource_id: U(21), channel_id: U(21), scope_id: U(30),
      root_record_id: U(21), pinned: false, pinned_at: null, order_position: null, row_version: 5, updated_at: '2026-11-02T10:00:00.654321+00:00' },
    { id: U(3), workspace_id: WS, actor_id: ACTOR, thread_id: null, resource_type: 'task', resource_id: U(40), channel_id: null, scope_id: null,
      root_record_id: null, pinned: true, pinned_at: '2026-10-05T00:00:00+00:00', order_position: 0, row_version: 1, updated_at: '2026-11-02T10:00:00.654321+00:00' },
  ],
  resource_view_state: [
    { workspace_id: WS, viewer_actor_id: ACTOR, resource_type: 'task', resource_id: U(40), scope_id: U(30), channel_id: U(21), viewed_activity_version: 17,
      row_version: 4, created_at: '2026-11-01T10:00:00.123456+00:00', updated_at: '2026-11-02T10:00:00.654321+00:00' },
  ],
  scope_order: [
    { id: ACTOR, workspace_id: WS, actor_id: ACTOR, scope_ids: [U(31), U(30)], row_version: 2, updated_at: '2026-11-02T10:00:00.654321+00:00' },
    { id: ACTOR, workspace_id: WS, actor_id: ACTOR, scope_ids: [], row_version: 1, updated_at: '2026-11-02T10:00:00.654321+00:00' },
  ],
  feed_subscription: [
    { id: U(50), schema_version: 1, workspace_id: WS, reader_actor_id: ACTOR, source: { kind: 'public', url: 'https://example.invalid/feed.json', format: 'jsonfeed-1.1' },
      source_key: ['public', 'https://example.invalid/feed.json'], title: 'Example', status: 'active', row_version: 2, created_at: '2026-11-01T10:00:00.123456+00:00', updated_at: '2026-11-02T10:00:00.654321+00:00' },
    { id: U(51), schema_version: 1, workspace_id: WS, reader_actor_id: ACTOR,
      source: { kind: 'wapp', autopilot_connection_id: U(60), installation_id: U(61), feed_id: 'daily', endpoint: '/feed/daily', format: 'jsonfeed-1.1' },
      source_key: ['wapp', U(60), U(61), 'daily'], title: null, status: 'unsubscribed', row_version: 3, created_at: '2026-11-01T10:00:00.123456+00:00', updated_at: '2026-11-02T10:00:00.654321+00:00' },
  ],
  feed_item_state: [
    { id: U(70), schema_version: 1, workspace_id: WS, reader_actor_id: ACTOR, subscription_id: U(50), item_id: 'urn:item:é-1', read: true, dismissed: false, saved: true,
      row_version: 6, updated_at: '2026-11-02T10:00:00.654321+00:00' },
  ],
};

// Typed -> generic (copy/outbound) -> stored row -> typed (inbound) must be identity.
function simulateRoundTrip(family, typed) {
  const { key, data } = toGeneric(family, typed);
  const row = stored(data, key, String(typed.row_version));
  const back = toTyped(family, row);
  // Time columns are server-derived; align the ones typed carries for comparison.
  return { key, data, back: { ...back, ...(typed.created_at ? { created_at: typed.created_at } : {}), updated_at: typed.updated_at } };
}

describe('typed <-> generic parity per family', () => {
  for (const [family, rows] of Object.entries(typedRows)) {
    it(`${family} round-trips every typed shape without loss`, () => {
      for (const typed of rows) {
        const { back } = simulateRoundTrip(family, typed);
        const expected = { ...typed };
        // Typed scope_order id is the actor id; view state has no id of its own.
        expect(back).toMatchObject(expected);
        expect(Object.keys(back).sort()).toEqual(Object.keys(expected).sort());
      }
    });
  }

  it('preserves typed ids where typed rows had one and derives stable ones otherwise', () => {
    expect(toGeneric('personal_pin', typedRows.personal_pin[0]).key).toBe(U(1));
    expect(toGeneric('feed_subscription', typedRows.feed_subscription[0]).key).toBe(U(50));
    const view = toGeneric('resource_view_state', typedRows.resource_view_state[0]).key;
    expect(view).toBe(NEW_ROW_KEYS.resource_view_state({ resourceType: 'task', resourceId: U(40) }));
    expect(view).toBe(derivedRowId('resource_view_state', 'task', U(40)));
    expect(view).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(derivedRowId('scope_order')).toBe(toGeneric('scope_order', typedRows.scope_order[0]).key);
  });

  it('exposes only declared columns and never writes system fields', () => {
    for (const [family, rows] of Object.entries(typedRows)) {
      const { data } = toGeneric(family, rows[0]);
      for (const system of ['workspace_id', 'row_version', 'created_at', 'updated_at', 'created_by_actor_id', 'updated_by_actor_id', 'deleted_at', 'container_id', 'id']) expect(data).not.toHaveProperty(system);
    }
  });

  it('keeps bigint watermarks exact beyond 2^53 as decimal text', () => {
    const view = { ...typedRows.resource_view_state[0], viewed_activity_version: '9223372036854775806' };
    const { data } = toGeneric('resource_view_state', view);
    expect(data.viewed_activity_version).toBe('9223372036854775806');
    const typed = toTyped('resource_view_state', stored(data, U(1)));
    expect(typed.viewed_activity_version).toBe('9223372036854775806');
    expect(() => toGeneric('resource_view_state', { ...view, viewed_activity_version: 2 ** 60 })).toThrow(MappingError);
  });

  it('refuses row versions the typed projection cannot hold exactly', () => {
    expect(() => toTyped('personal_pin', stored({ resource_type: 'channel', resource_id: U(1), thread_id: null, pinned: true }, U(1), '9007199254740993'))).toThrow(/bad_row_version/);
    expect(() => toTyped('personal_pin', stored({ resource_type: 'channel', resource_id: U(1), thread_id: null, pinned: true }, U(1), '0'))).toThrow(/bad_row_version/);
  });

  it('refuses a tombstone as a typed row', () => {
    expect(() => toTyped('feed_item_state', { ...stored({}, U(1)), deleted_at: '2026-11-03T00:00:00+00:00' })).toThrow(/tombstone/);
  });
});

describe('personal pin invariants', () => {
  it('upgrades legacy thread-only rows and enforces thread_id = resource_id', () => {
    const legacy = { id: U(9), thread_id: U(10), pinned: true, pinned_at: '2026-10-01T00:00:00+00:00', channel_id: U(20), root_record_id: U(11) };
    const { data } = toGeneric('personal_pin', legacy);
    expect(data).toMatchObject({ resource_type: 'thread', resource_id: U(10), thread_id: U(10) });
    expect(() => toGeneric('personal_pin', { ...legacy, resource_type: 'thread', resource_id: U(12) })).toThrow(/pin_thread_invariant/);
    expect(() => toTyped('personal_pin', stored({ resource_type: 'task', resource_id: U(1), thread_id: U(1), pinned: true }, U(1)))).toThrow(/pin_thread_invariant/);
    expect(() => toGeneric('personal_pin', { id: U(9), resource_type: 'file', resource_id: U(1), pinned: true })).toThrow(/bad_pin_type/);
  });
});

describe('feed families', () => {
  it('normalises sources like Tower and binds source_key to the normalised source', () => {
    expect(normalizeFeedSource({ kind: 'public', url: 'https://Example.invalid/a#frag', format: 'rss' })).toEqual({ kind: 'public', url: 'https://example.invalid/a', format: 'rss' });
    expect(() => normalizeFeedSource({ kind: 'public', url: 'https://u:p@example.invalid/', format: 'rss' })).toThrow(/bad_feed_source/);
    expect(() => normalizeFeedSource({ kind: 'wapp', autopilot_connection_id: U(60), installation_id: U(61), feed_id: 'list', endpoint: '/feed/list', format: 'jsonfeed-1.1' })).toThrow(/bad_feed_source/);
    const source = typedRows.feed_subscription[0].source;
    const { data } = toGeneric('feed_subscription', typedRows.feed_subscription[0]);
    expect(data.source_key).toBe(sourceKeyDigest(source));
    expect(() => toTyped('feed_subscription', stored({ ...data, source_key: '0'.repeat(64) }, U(50)))).toThrow(/source_key_mismatch/);
  });

  it('rejects item ids over 2048 UTF-8 bytes (typed octet bound, btree tuple limit)', () => {
    const base = typedRows.feed_item_state[0];
    expect(() => toGeneric('feed_item_state', { ...base, item_id: 'é'.repeat(1025) })).toThrow(/bad_item_id/);
    expect(toGeneric('feed_item_state', { ...base, item_id: 'é'.repeat(1024) }).data.item_id).toHaveLength(1024);
  });
});

describe('transport requests', () => {
  const insertPin = { family: 'personal_pin', op: 'insert', key: U(1), mutationId: 'mut-1', data: toGeneric('personal_pin', typedRows.personal_pin[0]).data };

  it('builds creates, CAS updates and tombstone deletes on the v5 routes', () => {
    const create = mutationRequest(ctx, insertPin);
    expect(create).toMatchObject({ method: 'POST', path: `/api/v5/workspaces/${WS}/apps/${APP}/tables/personal_pins/rows/${U(1)}` });
    expect(create.body).toEqual({ client_mutation_id: 'mut-1', expected_row_version: '0', data: insertPin.data });
    const update = mutationRequest(ctx, { family: 'personal_pin', op: 'update', key: U(1), mutationId: 'mut-2', expectedRowVersion: 3, data: { pinned: false } });
    expect(update).toMatchObject({ method: 'PATCH', body: { client_mutation_id: 'mut-2', expected_row_version: '3', data: { pinned: false } } });
    const del = mutationRequest(ctx, { family: 'feed_item_state', op: 'delete', key: U(70), mutationId: 'mut-3', expectedRowVersion: '6' });
    expect(del).toMatchObject({ method: 'DELETE', body: { client_mutation_id: 'mut-3', expected_row_version: '6' } });
    expect(del.body).not.toHaveProperty('data');
  });

  it('rejects malformed requests before they leave the device', () => {
    expect(() => mutationRequest(ctx, { ...insertPin, mutationId: 'has space' })).toThrow(/bad_mutation_id/);
    expect(() => mutationRequest(ctx, { ...insertPin, data: { ...insertPin.data, extra: 1 } })).toThrow(/unknown_column/);
    expect(() => mutationRequest(ctx, { ...insertPin, data: { ...insertPin.data, resource_type: 'file' } })).toThrow(/bad_text/);
    expect(() => mutationRequest(ctx, { family: 'personal_pin', op: 'update', key: U(1), mutationId: 'm', expectedRowVersion: 0, data: { pinned: true } })).toThrow(/expected_version_required/);
    expect(() => mutationRequest(ctx, { family: 'personal_pin', op: 'update', key: U(1), mutationId: 'm', expectedRowVersion: 1, data: { resource_id: U(2) } })).toThrow(/immutable_column/);
    expect(() => mutationRequest(ctx, { ...insertPin, containerId: U(5) })).toThrow(/container_forbidden/);
    expect(() => mutationRequest({ workspaceId: 'x', appNpub: APP, candidate: true }, insertPin)).toThrow(/bad_context/);
    expect(() => mutationRequest(ctx, { ...insertPin, family: 'task' })).toThrow(/family_not_generic/);
    expect(() => mutationRequest(ctx, { ...insertPin, family: 'nope' })).toThrow(/unknown_family/);
  });

  it('mirrors the engine index rule for queries and appends the actor tie-break', () => {
    expect(queryRequest(ctx, 'personal_pin', { where: [{ column: 'resource_type', op: 'eq', value: 'task' }, { column: 'resource_id', op: 'eq', value: U(40) }], limit: 5 }).body)
      .toMatchObject({ limit: 5, order: [{ column: 'id', direction: 'asc' }] });
    expect(queryRequest(ctx, 'feed_item_state', { where: [{ column: 'subscription_id', op: 'eq', value: U(50) }] }).path).toMatch(/tables\/feed_item_states\/query$/);
    expect(() => queryRequest(ctx, 'personal_pin', { where: [{ column: 'order_position', op: 'eq', value: 1 }] })).toThrow(/index_required/);
    expect(() => queryRequest(ctx, 'personal_pin', { order: [{ column: 'order_position', direction: 'asc' }] })).toThrow(/bad_order/);
    expect(() => queryRequest(ctx, 'scope_order', { limit: 500 })).toThrow(/bad_query/);
    expect(syncRequest(ctx, { cursor: 'c', limit: 50 })).toEqual({ method: 'POST', path: `/api/v5/workspaces/${WS}/apps/${APP}/sync`, body: { cursor: 'c', limit: 50 } });
  });
});

describe('transport responses', () => {
  const pin = stored({ resource_type: 'task', resource_id: U(40), thread_id: null, channel_id: null, scope_id: null, root_record_id: null, pinned: true, pinned_at: null, order_position: null }, U(3), '2');

  it('parses committed, replayed, unavailable and conflict acknowledgements', () => {
    expect(parseMutationResponse('personal_pin', 200, { status: 'committed', client_mutation_id: 'm', replayed: false, row: pin }))
      .toMatchObject({ kind: 'committed', replayed: false, tombstone: false, typed: { id: U(3), row_version: 2, actor_id: ACTOR } });
    expect(parseMutationResponse('personal_pin', 200, { status: 'committed', client_mutation_id: 'm', replayed: true, unavailable: true }))
      .toEqual({ kind: 'committed_unavailable', replayed: true, mutationId: 'm' });
    const conflict = parseMutationResponse('personal_pin', 409, { conflict: true, row_version: '4', row: { ...pin, row_version: '4' } });
    expect(conflict).toMatchObject({ kind: 'conflict', currentRowVersion: '4', current: { typed: { row_version: 4 } } });
    expect(parseMutationResponse('personal_pin', 409, { conflict: true, row_version: '0', row: null })).toMatchObject({ kind: 'conflict', currentRowVersion: '0', current: null });
  });

  it('classifies failures without leaking existence', () => {
    expect(parseMutationResponse('personal_pin', 404, { code: 'unavailable' })).toEqual({ kind: 'error', retryable: false, code: 'unavailable' });
    expect(parseMutationResponse('personal_pin', 422, { code: 'constraint_violation' })).toEqual({ kind: 'constraint_violation', code: 'constraint_violation' });
    expect(parseMutationResponse('personal_pin', 503, { code: 'app_data_unavailable' })).toMatchObject({ retryable: true });
    expect(parseMutationResponse('personal_pin', 402, { code: 'hosting_exhausted' })).toMatchObject({ retryable: false });
  });

  it('turns snapshot and delta pages into typed upserts and deletes and reports resets', () => {
    const view = stored({ resource_type: 'task', resource_id: U(40), scope_id: U(30), channel_id: U(21), viewed_activity_version: '17' }, U(8), '4');
    const page = parseSyncPage({ phase: 'snapshot', has_more: true, cursor: 'next', rows: [
      { logical_table: 'resource_view_states', id: `${ACTOR}/${U(8)}`, row: view, canonical_key: {}, acl_context: {} },
      { logical_table: 'personal_pins', id: `${ACTOR}/${U(3)}`, operation: 'delete', row: { ...pin, deleted_at: '2026-11-03T00:00:00+00:00' }, position: '9' },
      { logical_table: 'tasks', id: 'x', row: { id: 'x' } },
    ] });
    expect(page).toMatchObject({ kind: 'page', phase: 'snapshot', hasMore: true, cursor: 'next', unknown: ['tasks'] });
    expect(page.upserts).toEqual([expect.objectContaining({ family: 'resource_view_state', id: U(8), owner: ACTOR, typed: expect.objectContaining({ viewed_activity_version: 17 }) })]);
    expect(page.deletes).toEqual([{ family: 'personal_pin', id: U(3), owner: ACTOR }]);
    expect(parseSyncPage({ access_changed: { access_revision: '7' }, reset_required: true, rows: [], cursor: null })).toEqual({ kind: 'reset', accessRevision: '7' });
    expect(parseQueryPage('personal_pin', { rows: [pin, { ...pin, id: U(4), deleted_at: '2026-11-03T00:00:00+00:00' }], has_more: false, after: null }))
      .toMatchObject({ upserts: [{ id: U(3) }], deletes: [{ id: U(4) }], hasMore: false });
  });
});

describe('app command semantics', () => {
  const { planPin, planPinOrder, planViewAdvance, planScopeOrder, planFeedSubscribe, planFeedUnsubscribe, planFeedItemState } = commands;
  const pinned = (n, type, id, position, at) => ({ id: U(n), resource_type: type, resource_id: id, pinned: true, pinned_at: at, order_position: position, row_version: n, channel_id: null, scope_id: null, root_record_id: null });

  it('creates a pin on the deterministic actor key and carries the thread invariant', () => {
    const plan = planPin({ resourceType: 'thread', resourceId: U(10), pinned: true, pinnedAt: '2026-11-01T00:00:00Z', channelId: U(20), mutationId: 'm1' });
    expect(plan).toMatchObject({ op: 'insert', family: 'personal_pin', key: NEW_ROW_KEYS.personal_pin({ resourceType: 'thread', resourceId: U(10) }), expectedRowVersion: 0 });
    expect(plan.data).toMatchObject({ thread_id: U(10), order_position: null, pinned: true });
    expect(planRequest(ctx, plan).method).toBe('POST');
    expect(planPin({ resourceType: 'task', resourceId: U(40), pinned: true, mutationId: 'm' }).data.thread_id).toBeNull();
  });

  it('import is insert-if-absent: an existing pin or tombstone wins and nothing is sent', () => {
    const tombstone = { ...pinned(2, 'thread', U(10), null, null), pinned: false };
    expect(planPin({ existing: tombstone, resourceType: 'thread', resourceId: U(10), pinned: true, importOnly: true, mutationId: 'm' })).toEqual({ op: 'noop', reason: 'import_existing_wins' });
    const fresh = planPin({ resourceType: 'thread', resourceId: U(10), pinned: true, importOnly: true, pinnedAt: '2026-09-01T00:00:00Z', mutationId: 'm' });
    expect(fresh).toMatchObject({ op: 'insert', onConflict: 'existing_wins' });
    expect(planRequest(ctx, { op: 'noop' })).toBeNull();
  });

  it('unpin keeps the row (CAS update) and an explicit repin restarts at the top', () => {
    const existing = pinned(3, 'task', U(40), 4, '2026-10-01T00:00:00Z');
    const unpin = planPin({ existing, resourceType: 'task', resourceId: U(40), pinned: false, mutationId: 'm' });
    expect(unpin).toMatchObject({ op: 'update', key: U(3), expectedRowVersion: 3, data: { pinned: false } });
    expect(planPin({ existing, resourceType: 'task', resourceId: U(40), pinned: true, mutationId: 'm' })).toEqual({ op: 'noop', reason: 'already_pinned' });
    const repin = planPin({ existing: { ...existing, pinned: false }, resourceType: 'task', resourceId: U(40), pinned: true, pinnedAt: '2026-11-05T00:00:00Z', mutationId: 'm' });
    expect(repin.data).toMatchObject({ pinned: true, order_position: null, pinned_at: '2026-11-05T00:00:00Z' });
    expect(planRequest(ctx, repin).body.expected_row_version).toBe('3');
  });

  it('orders pins as typed does and patches only rows whose position changes', () => {
    const a = pinned(1, 'thread', U(10), null, '2026-10-03T00:00:00Z');
    const b = pinned(2, 'task', U(40), null, '2026-10-02T00:00:00Z');
    const c = pinned(3, 'channel', U(21), 0, '2026-10-01T00:00:00Z');
    expect(commands.orderPins([c, b, a]).map(p => p.id)).toEqual([a.id, b.id, c.id]);
    const plans = planPinOrder({ pins: [a, b, c], move: `channel:${U(21)}`, before: `thread:${U(10)}`, mutationId: 'o' });
    expect(plans.map(p => [p.key, p.data.order_position, p.expectedRowVersion])).toEqual([[U(1), 1, 1], [U(2), 2, 2]]);
    expect(new Set(plans.map(p => p.mutationId)).size).toBe(plans.length);
    expect(() => planPinOrder({ pins: [a], move: `task:${U(99)}`, mutationId: 'o' })).toThrow(/pin_order_target_missing/);
    expect(() => planPinOrder({ pins: [a, b], move: `thread:${U(10)}`, before: `thread:${U(10)}`, mutationId: 'o' })).toThrow(/invalid_pin_order/);
  });

  it('only ever advances the viewed watermark', () => {
    const existing = { id: U(8), row_version: 4, viewed_activity_version: 17 };
    expect(planViewAdvance({ existing, resourceType: 'task', resourceId: U(40), scopeId: U(30), channelId: U(21), activityVersion: 17, mutationId: 'm' })).toEqual({ op: 'noop', reason: 'watermark_not_behind' });
    expect(planViewAdvance({ existing, resourceType: 'task', resourceId: U(40), scopeId: U(30), channelId: U(21), activityVersion: 3, mutationId: 'm' }).op).toBe('noop');
    const advance = planViewAdvance({ existing, resourceType: 'task', resourceId: U(40), scopeId: U(30), channelId: U(21), activityVersion: '9223372036854775806', mutationId: 'm' });
    expect(planRequest(ctx, advance).body).toMatchObject({ expected_row_version: '4', data: { viewed_activity_version: '9223372036854775806' } });
    const first = planViewAdvance({ resourceType: 'task', resourceId: U(40), scopeId: U(30), channelId: U(21), activityVersion: 5, mutationId: 'm' });
    expect(planRequest(ctx, first).method).toBe('POST');
  });

  it('orders scopes with one row per actor', () => {
    const first = planScopeOrder({ scopeIds: [U(31), U(30)], mutationId: 'm' });
    expect(first).toMatchObject({ op: 'insert', key: derivedRowId('scope_order') });
    expect(planRequest(ctx, first).body.data.scope_ids).toEqual([U(31), U(30)]);
    expect(() => planScopeOrder({ scopeIds: [U(30), U(30)], mutationId: 'm' })).toThrow(/bad_scope_order/);
    expect(planScopeOrder({ existing: { id: derivedRowId('scope_order'), row_version: 2 }, scopeIds: [], mutationId: 'm' })).toMatchObject({ op: 'update', expectedRowVersion: 2, data: { scope_ids: [] } });
  });

  it('subscribes idempotently and unsubscribes without deleting', () => {
    const source = { kind: 'public', url: 'https://example.invalid/feed.json#x', format: 'jsonfeed-1.1' };
    const create = planFeedSubscribe({ source, title: 'T', mutationId: 'm' });
    expect(create).toMatchObject({ op: 'insert', data: { status: 'active', source: { url: 'https://example.invalid/feed.json' } } });
    expect(planRequest(ctx, create).body.data.source_key).toBe(sourceKeyDigest(normalizeFeedSource(source)));
    const existing = { id: create.key, status: 'active', title: 'T', row_version: 2 };
    expect(planFeedSubscribe({ existing, source, title: 'T', mutationId: 'm' })).toEqual({ op: 'noop', reason: 'already_subscribed' });
    const unsub = planFeedUnsubscribe({ existing, mutationId: 'm' });
    expect(unsub).toMatchObject({ op: 'update', data: { status: 'unsubscribed' } });
    expect(planFeedSubscribe({ existing: { ...existing, status: 'unsubscribed' }, source, title: 'T', mutationId: 'm' }).data).toEqual({ status: 'active', title: 'T' });
    expect(planFeedUnsubscribe({ existing: { ...existing, status: 'unsubscribed' }, mutationId: 'm' }).op).toBe('noop');
  });

  it('writes only changed item flags and validates them', () => {
    const insert = planFeedItemState({ subscriptionId: U(50), itemId: 'i1', flags: { read: true }, mutationId: 'm' });
    expect(insert).toMatchObject({ op: 'insert', data: { read: true, dismissed: false, saved: false } });
    expect(planRequest(ctx, insert).method).toBe('POST');
    const existing = { id: insert.key, row_version: 3, read: true, dismissed: false, saved: false };
    expect(planFeedItemState({ existing, subscriptionId: U(50), itemId: 'i1', flags: { read: true }, mutationId: 'm' }).op).toBe('noop');
    expect(planFeedItemState({ existing, subscriptionId: U(50), itemId: 'i1', flags: { read: true, saved: true }, mutationId: 'm' }).data).toEqual({ saved: true });
    expect(() => planFeedItemState({ subscriptionId: U(50), itemId: 'i1', flags: { read: 'yes' }, mutationId: 'm' })).toThrow(/bad_item_flags/);
  });
});

describe('codec registry', () => {
  it('covers exactly the stage-1 generic families', () => {
    expect(Object.keys(CODECS).sort()).toEqual(['feed_item_state', 'feed_subscription', 'personal_pin', 'resource_view_state', 'scope_order']);
    expect(() => toTyped('task', {})).toThrow(/family_not_generic/);
  });
});

describe('activation gate', () => {
  it('only the activated family is addressable against the release manifest', () => {
    const view = { family: 'resource_view_state', op: 'insert', key: U(8), mutationId: 'm', data: toGeneric('resource_view_state', typedRows.resource_view_state[0]).data };
    expect(mutationRequest(releaseCtx, view).path).toMatch(/tables\/resource_view_states\/rows\//);
    expect(readRequest(releaseCtx, 'resource_view_state', U(8)).method).toBe('GET');
    for (const family of ['personal_pin', 'scope_order', 'feed_subscription', 'feed_item_state']) {
      expect(() => readRequest(releaseCtx, family, U(1))).toThrow(/family_not_activated/);
      expect(() => queryRequest(releaseCtx, family)).toThrow(/family_not_activated/);
    }
  });
});

describe('atomic batches and actor-scoped references', () => {
  const { planFeedSubscribeWithState, planFeedSubscriptionRemoval, planPinOrder } = commands;
  const source = { kind: 'public', url: 'https://example.invalid/feed.json', format: 'jsonfeed-1.1' };

  it('creates a subscription and its first state in one parent-first batch', () => {
    const plans = planFeedSubscribeWithState({ source, itemId: 'i1', flags: { read: true }, mutationId: 'b1' });
    const request = batchRequest(ctx, { mutationId: 'b1', ops: plans });
    expect(request).toMatchObject({ method: 'POST', path: `/api/v5/workspaces/${WS}/apps/${APP}/batch` });
    expect(request.body.ops.map(op => [op.table, op.kind, op.expected_row_version])).toEqual([['feed_subscriptions', 'insert', '0'], ['feed_item_states', 'insert', '0']]);
    expect(request.body.ops[1].data.subscription_id).toBe(plans[0].key);
  });

  it('removes a subscription child-first so the foreign key never blocks the batch', () => {
    const subscription = { id: U(50), row_version: 2 };
    const plans = planFeedSubscriptionRemoval({ subscription, states: [{ id: U(70), subscription_id: U(50), row_version: 6 }], mutationId: 'b2' });
    const ops = batchRequest(ctx, { mutationId: 'b2', ops: plans }).body.ops;
    expect(ops.map(op => [op.table, op.kind, op.expected_row_version])).toEqual([['feed_item_states', 'delete', '6'], ['feed_subscriptions', 'delete', '2']]);
    expect(ops.every(op => !('data' in op))).toBe(true);
    expect(() => planFeedSubscriptionRemoval({ subscription, states: [{ id: U(71), subscription_id: U(99), row_version: 1 }], mutationId: 'b' })).toThrow(/item_state_not_in_subscription/);
  });

  it('submits pin reordering as one batch and rejects duplicate rows or oversize batches', () => {
    const pin = (n, position) => ({ id: U(n), resource_type: 'task', resource_id: U(40 + n), pinned: true, pinned_at: null, order_position: position, row_version: n });
    const plans = planPinOrder({ pins: [pin(1, 0), pin(2, 1), pin(3, 2)], move: `task:${U(43)}`, before: `task:${U(41)}`, mutationId: 'o' });
    expect(batchRequest(ctx, { mutationId: 'o', ops: plans }).body.ops).toHaveLength(3);
    expect(() => batchRequest(ctx, { mutationId: 'o', ops: [plans[0], plans[0]] })).toThrow(/duplicate_batch_key/);
    const many = Array.from({ length: 101 }, (_, i) => ({ op: 'update', family: 'personal_pin', key: U(i + 1), expectedRowVersion: 1, data: { pinned: false } }));
    expect(() => batchRequest(ctx, { mutationId: 'o', ops: many })).toThrow(/bad_batch/);
    expect(() => batchRequest(ctx, { mutationId: 'o', ops: [] })).toThrow(/bad_batch/);
  });

  it('parses committed, replayed-unavailable and rolled-back batches', () => {
    const subscription = stored({ schema_version: 1, source, source_key: sourceKeyDigest(normalizeFeedSource(source)), title: null, status: 'active' }, U(50));
    const committed = parseBatchResponse(200, { status: 'committed', client_mutation_id: 'b', replayed: true, results: [
      { table: 'feed_subscriptions', key: U(50), row: subscription }, { table: 'feed_item_states', key: U(70), unavailable: true }] });
    expect(committed).toMatchObject({ kind: 'committed', replayed: true, results: [{ key: U(50), tombstone: false, typed: { id: U(50) } }, { key: U(70), unavailable: true }] });
    const conflict = parseBatchResponse(409, { conflict: true, failed_index: 1, table: 'feed_subscriptions', key: U(50), row_version: '3', row: { ...subscription, row_version: '3' } });
    expect(conflict).toMatchObject({ kind: 'conflict', failedIndex: 1, currentRowVersion: '3', current: { typed: { row_version: 3 } } });
    expect(parseBatchResponse(409, { code: 'foreign_key_in_use' })).toEqual({ kind: 'error', retryable: false, code: 'foreign_key_in_use' });
    expect(parseBatchResponse(422, { code: 'foreign_key_unavailable' })).toMatchObject({ kind: 'error', code: 'foreign_key_unavailable', retryable: false });
  });

  it('classifies server rules as non-retryable and keeps the monotonic watermark honest', () => {
    for (const code of ['monotonic_violation', 'invalid_transition', 'counter_overflow', 'duplicate_batch_key']) {
      expect(parseMutationResponse('resource_view_state', 409, { code })).toEqual({ kind: 'error', retryable: false, code });
    }
  });
});

describe('capabilities and routing', () => {
  const artefact = manifestArtefact();
  const status = (overrides = {}) => parseCapabilitiesResponse(200, {
    contract: 'app-data-v5', app_slug: 'ambulando', manifest_version: String(artefact.manifest_version), manifest_sha256: artefact.checksum, ready: true,
    tables: [{ name: 'resource_view_states', profile: 'MR', key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: true } }],
    limits: { snapshot: { max_rows: 2000, max_bytes: 8000000 }, batch: { max_ops: 100 } }, features: ['atomic_batch'], ...overrides,
  });

  it('builds a read-only GET and distinguishes not installed, neutral denial and transient faults', () => {
    expect(capabilitiesRequest(releaseCtx)).toEqual({ method: 'GET', path: `/api/v5/workspaces/${WS}/apps/${APP}/capabilities`, body: null });
    expect(parseCapabilitiesResponse(404, { code: 'not_installed' })).toEqual({ kind: 'not_installed' });
    expect(parseCapabilitiesResponse(404, { code: 'unavailable' })).toEqual({ kind: 'unavailable' });
    for (const code of ['app_data_unavailable', 'app_data_not_configured', 'app_data_bad_config']) expect(parseCapabilitiesResponse(503, { code })).toEqual({ kind: 'transient', code, retryable: true });
    expect(status()).toMatchObject({ kind: 'status', ready: true, manifestVersion: '1', manifestSha256: artefact.checksum });
  });

  it('routes generic only for the exact approved manifest with every table bound and verified', () => {
    expect(routeFromCapabilities(status(), { artefact, family: 'resource_view_state' })).toMatchObject({ route: 'generic', batchMaxOps: 100, snapshotLimits: { max_rows: 2000 } });
    expect(routeFromCapabilities(status({ manifest_sha256: 'f'.repeat(64) }), { artefact, family: 'resource_view_state' })).toMatchObject({ route: 'blocked', reason: 'manifest_mismatch' });
    expect(routeFromCapabilities(status({ manifest_version: '2' }), { artefact, family: 'resource_view_state' })).toMatchObject({ route: 'blocked', reason: 'manifest_mismatch' });
    expect(routeFromCapabilities(status({ ready: false }), { artefact, family: 'resource_view_state' })).toMatchObject({ route: 'blocked', reason: 'not_ready', retryable: true });
    const unverified = status({ tables: [{ name: 'resource_view_states', key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: false } }] });
    expect(routeFromCapabilities(unverified, { artefact, family: 'resource_view_state' })).toMatchObject({ route: 'blocked', reason: 'not_ready' });
  });

  it('never falls back to typed writes on a transient, neutral or contradictory answer', () => {
    const route = (parsed, extra = {}) => routeFromCapabilities(parsed, { artefact, family: 'resource_view_state', ...extra }).route;
    expect(route(parseCapabilitiesResponse(503, { code: 'app_data_unavailable' }))).toBe('blocked');
    expect(route(parseCapabilitiesResponse(500, {}))).toBe('blocked');
    expect(route(parseCapabilitiesResponse(404, { code: 'unavailable' }))).toBe('blocked');
    expect(route(parseCapabilitiesResponse(404, { code: 'not_installed' }))).toBe('typed');
    expect(route(parseCapabilitiesResponse(404, { code: 'not_installed' }), { everGeneric: true })).toBe('blocked');
  });

  it('keeps held families typed regardless of server state', () => {
    for (const family of ['personal_pin', 'scope_order', 'feed_subscription', 'feed_item_state']) {
      expect(routeFromCapabilities(status(), { artefact, family })).toEqual({ route: 'typed', reason: 'family_not_activated' });
    }
  });

  it('reports snapshot ceilings as terminal, cache-preserving faults', () => {
    const page = parseSyncResponse(413, { code: 'snapshot_limit', reason: 'rows', limits: { max_rows: 2000, max_bytes: 8000000 }, observed: { rows_at_least: 2001, bytes_at_least: 9 } });
    expect(page).toMatchObject({ kind: 'snapshot_limit', retryable: false, keepCache: true, reason: 'rows', observed: { rows_at_least: 2001 } });
    expect(parseSyncResponse(503, { code: 'app_data_bad_config' })).toMatchObject({ kind: 'transient', retryable: true });
    expect(parseSyncResponse(200, { phase: 'delta', rows: [], has_more: false, cursor: 'c' })).toMatchObject({ kind: 'page', cursor: 'c' });
  });
});
