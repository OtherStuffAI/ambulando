import { MappingError, NEW_ROW_KEYS, normalizeFeedSource, sourceKeyDigest } from './mapping.js';

// Ambulando app semantics for the generic families, expressed as planned row
// mutations. A plan is data: {op, family, key, data, expectedRowVersion,
// mutationId, ...}. Callers feed plans to transport.mutationRequest. These
// planners hold the rules typed Tower enforced server-side (insert-if-absent
// imports, permanent tombstones, monotonic watermarks). The server now enforces
// monotonic columns and atomic batches; planners still avoid sending doomed writes.

const fail = (code, detail) => { throw new MappingError(code, detail); };
const PIN_TYPES = ['thread', 'task', 'document', 'channel'];

// existing: the current local typed pin for this resource (or null). A fresh row
// takes the deterministic actor-keyed id unless `newId` is given; an existing row keeps its id.
export function planPin({ existing = null, newId, resourceType, resourceId, pinned, importOnly = false, pinnedAt = null, channelId = null, scopeId = null, rootRecordId = null, mutationId }) {
  if (!PIN_TYPES.includes(resourceType)) fail('bad_pin_type', resourceType);
  if (importOnly && !(pinned === true && !existing)) {
    // Migration is insert-if-absent: any existing row or tombstone wins, so there is nothing to send.
    return { op: 'noop', reason: 'import_existing_wins' };
  }
  const routing = resourceType === 'thread' ? { thread_id: resourceId } : { thread_id: null };
  if (!existing) {
    return { op: 'insert', family: 'personal_pin', key: newId ?? NEW_ROW_KEYS.personal_pin({ resourceType, resourceId }), mutationId, expectedRowVersion: 0, onConflict: importOnly ? 'existing_wins' : 'recover',
      data: { resource_type: resourceType, resource_id: resourceId, ...routing, channel_id: channelId, scope_id: scopeId, root_record_id: rootRecordId,
        pinned: Boolean(pinned), pinned_at: pinned ? pinnedAt : null, order_position: null } };
  }
  if (existing.pinned === Boolean(pinned) && pinned) return { op: 'noop', reason: 'already_pinned' };
  if (existing.pinned === Boolean(pinned)) return { op: 'noop', reason: 'already_unpinned' };
  // Unpin keeps the row (tombstone); an explicit repin starts at order_position null.
  return { op: 'update', family: 'personal_pin', key: existing.id, mutationId, expectedRowVersion: existing.row_version, onConflict: 'recover',
    data: pinned ? { pinned: true, pinned_at: pinnedAt, order_position: null, channel_id: channelId ?? existing.channel_id, scope_id: scopeId ?? existing.scope_id, root_record_id: rootRecordId ?? existing.root_record_id }
      : { pinned: false } };
}

const positionOf = pin => (pin.order_position ?? null);
// Ordering of active pins: null positions first (pinned_at desc, then type:id), then by position.
export function orderPins(pins) {
  const key = pin => `${pin.resource_type}:${pin.resource_id}`;
  const time = pin => Date.parse(pin.pinned_at || '') || 0;
  return pins.filter(pin => pin.pinned).sort((a, b) => {
    const pa = positionOf(a), pb = positionOf(b);
    if (pa === null && pb === null) return time(b) - time(a) || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
    if (pa === null) return -1;
    if (pb === null) return 1;
    return pa - pb || (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0);
  });
}

// Move one pin before another (before=null -> end). Returns one CAS PATCH per
// row whose position changes. Submit the whole list through transport.batchRequest:
// one atomic transaction (the actor-scoped unique list is deferred, so positions can
// swap). A stale plan conflicts as a whole and the client recovers from sync.
export function planPinOrder({ pins, move, before = null, mutationId }) {
  const ordered = orderPins(pins);
  const id = pin => `${pin.resource_type}:${pin.resource_id}`;
  const from = ordered.findIndex(pin => id(pin) === move);
  if (from < 0) fail('pin_order_target_missing', move);
  if (before === move) fail('invalid_pin_order');
  const [moved] = ordered.splice(from, 1);
  const at = before === null ? ordered.length : ordered.findIndex(pin => id(pin) === before);
  if (at < 0) fail('pin_order_anchor_missing', String(before));
  ordered.splice(at, 0, moved);
  return ordered.flatMap((pin, index) => (positionOf(pin) === index ? [] : [{
    op: 'update', family: 'personal_pin', key: pin.id, expectedRowVersion: pin.row_version, mutationId: `${mutationId}.${index}`, onConflict: 'recover', data: { order_position: index },
  }]));
}

// Viewed watermark never moves backwards (typed used GREATEST).
export function planViewAdvance({ existing = null, newId, resourceType, resourceId, scopeId, channelId, activityVersion, mutationId }) {
  const next = BigInt(activityVersion);
  if (next < 0n) fail('bad_counter');
  if (!existing) {
    return { op: 'insert', family: 'resource_view_state', key: newId ?? NEW_ROW_KEYS.resource_view_state({ resourceType, resourceId }), mutationId, expectedRowVersion: 0, onConflict: 'recover',
      data: { resource_type: resourceType, resource_id: resourceId, scope_id: scopeId, channel_id: channelId, viewed_activity_version: next.toString() } };
  }
  if (BigInt(existing.viewed_activity_version) >= next) return { op: 'noop', reason: 'watermark_not_behind' };
  return { op: 'update', family: 'resource_view_state', key: existing.key ?? existing.id, mutationId, expectedRowVersion: existing.row_version, onConflict: 'recover',
    data: { viewed_activity_version: next.toString() } };
}

export function planScopeOrder({ existing = null, newId, scopeIds, mutationId }) {
  if (!Array.isArray(scopeIds) || new Set(scopeIds).size !== scopeIds.length) fail('bad_scope_order');
  if (!existing) return { op: 'insert', family: 'scope_order', key: newId ?? NEW_ROW_KEYS.scope_order(), mutationId, expectedRowVersion: 0, onConflict: 'recover', data: { scope_ids: [...scopeIds] } };
  return { op: 'update', family: 'scope_order', key: existing.key ?? existing.id, mutationId, expectedRowVersion: existing.row_version, onConflict: 'recover', data: { scope_ids: [...scopeIds] } };
}

// Subscribe is idempotent per source key; resubscribing flips status back to active.
export function planFeedSubscribe({ existing = null, newId, source, title = null, mutationId }) {
  const normalized = normalizeFeedSource(source);
  if (!existing) {
    return { op: 'insert', family: 'feed_subscription', key: newId ?? NEW_ROW_KEYS.feed_subscription({ source: normalized }), mutationId, expectedRowVersion: 0, onConflict: 'recover',
      data: { schema_version: 1, source: normalized, source_key: sourceKeyDigest(normalized), title, status: 'active' } };
  }
  if (existing.status === 'active' && (existing.title ?? null) === (title ?? null)) return { op: 'noop', reason: 'already_subscribed' };
  return { op: 'update', family: 'feed_subscription', key: existing.id, mutationId, expectedRowVersion: existing.row_version, onConflict: 'recover', data: { status: 'active', title } };
}
export function planFeedUnsubscribe({ existing, mutationId }) {
  if (!existing) fail('subscription_missing');
  if (existing.status === 'unsubscribed') return { op: 'noop', reason: 'already_unsubscribed' };
  return { op: 'update', family: 'feed_subscription', key: existing.id, mutationId, expectedRowVersion: existing.row_version, onConflict: 'recover', data: { status: 'unsubscribed' } };
}

export function planFeedItemState({ existing = null, newId, subscriptionId, itemId, flags, mutationId }) {
  const allowed = ['read', 'dismissed', 'saved'];
  if (!flags || Object.keys(flags).some(k => !allowed.includes(k) || typeof flags[k] !== 'boolean')) fail('bad_item_flags');
  if (!existing) {
    return { op: 'insert', family: 'feed_item_state', key: newId ?? NEW_ROW_KEYS.feed_item_state({ subscriptionId, itemId }), mutationId, expectedRowVersion: 0, onConflict: 'recover',
      data: { schema_version: 1, subscription_id: subscriptionId, item_id: itemId, read: false, dismissed: false, saved: false, ...flags } };
  }
  const changed = Object.fromEntries(Object.entries(flags).filter(([k, v]) => existing[k] !== v));
  if (!Object.keys(changed).length) return { op: 'noop', reason: 'flags_unchanged' };
  return { op: 'update', family: 'feed_item_state', key: existing.id, mutationId, expectedRowVersion: existing.row_version, onConflict: 'recover', data: changed };
}

// First-time subscribe plus its first item state is one atomic batch: the state's
// actor-scoped foreign key needs the subscription to exist in the same transaction.
export function planFeedSubscribeWithState({ source, title = null, itemId, flags, mutationId }) {
  const subscription = planFeedSubscribe({ existing: null, source, title, mutationId });
  const state = planFeedItemState({ existing: null, subscriptionId: subscription.key, itemId, flags, mutationId });
  return [subscription, state];
}

// Removing a subscription (never issued by Ambulando UX: unsubscribe is status) must
// tombstone every live item state first, in the same atomic batch, or the server answers
// 409 foreign_key_in_use. states: the actor's live local item-state rows for the subscription.
export function planFeedSubscriptionRemoval({ subscription, states = [], mutationId }) {
  if (!subscription) fail('subscription_missing');
  const children = states.map(state => {
    if (state.subscription_id !== subscription.id) fail('item_state_not_in_subscription', state.id);
    return { op: 'delete', family: 'feed_item_state', key: state.id, expectedRowVersion: state.row_version, mutationId, onConflict: 'recover' };
  });
  return [...children, { op: 'delete', family: 'feed_subscription', key: subscription.id, expectedRowVersion: subscription.row_version, mutationId, onConflict: 'recover' }];
}

export { planInboxCommand, inboxCounter, inboxTable, joinInboxSource } from './inbox-commands.js';
