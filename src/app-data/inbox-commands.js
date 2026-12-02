import { MappingError, NEW_ROW_KEYS } from './mapping.js';

const MAX_BIGINT = 9223372036854775807n;
const fail = (code) => { throw new MappingError(code); };
// Reject already-rounded JSON numbers, negatives, coercions and overflow.
export function inboxCounter(value) {
  if (typeof value === 'number' && (!Number.isSafeInteger(value) || value < 0)) fail('bad_counter');
  if (!['string', 'number', 'bigint'].includes(typeof value) || !/^(0|[1-9][0-9]*)$/.test(String(value))) fail('bad_counter');
  const result = BigInt(value);
  if (result > MAX_BIGINT) fail('counter_overflow');
  return result.toString();
}
const max = (a, b) => BigInt(a) > BigInt(b) ? a : b;
const nullable = value => value == null ? null : inboxCounter(value);
const token = value => {
  const result = inboxCounter(value);
  if (BigInt(result) > 2147483647n) fail('inbox_version_overflow');
  return result;
};
// The one ordinary file token shared by every client: the CURRENT File
// row_version as a positive decimal. Edits and new revisions advance it; comment
// activity does not. Compared, read and commanded exactly like other resources.
export function fileInboxToken(rowVersion) {
  const result = inboxCounter(rowVersion);
  if (result === '0') fail('bad_counter');
  return result;
}
export const inboxTable = type => {
  if (!['thread', 'task', 'document', 'file'].includes(type)) fail('bad_view_type');
  return type === 'file' ? 'file_resource_view_states' : 'resource_view_states';
};

// All inputs are the observed command, not a later source snapshot. `existing`
// is a freshly read canonical v5 row. PATCH contains only changed app fields.
export function planInboxCommand({ existing = null, resourceType, resourceId, scopeId, channelId, activityVersion, observedInboxVersion, intent, mutationId }) {
  const table = inboxTable(resourceType);
  const key = existing?.id ?? NEW_ROW_KEYS.resource_view_state({ resourceType, resourceId });
  if (![resourceId, scopeId, channelId, key].every(value => typeof value === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value))) fail('bad_uuid');
  const activity = inboxCounter(activityVersion);
  const observed = token(observedInboxVersion);
  if (!['dismiss', 'restore', 'unread', 'view'].includes(intent)) fail('bad_inbox_intent');
  if (existing && (existing.deleted_at || existing.resource_type !== resourceType || existing.resource_id !== resourceId)) fail('inbox_identity_mismatch');
  const currentToken = token(existing?.inbox_version ?? 0);
  if (observed !== currentToken) return { op: 'conflict', reason: 'inbox_version_conflict', inboxVersion: currentToken };
  const viewed = inboxCounter(existing?.viewed_activity_version ?? 0);
  const dismissed = nullable(existing?.inbox_dismissed_activity_version);
  const unread = nullable(existing?.inbox_unread_activity_version);
  const next = { viewed_activity_version: viewed, inbox_dismissed_activity_version: dismissed, inbox_unread_activity_version: unread };
  if (intent === 'dismiss') next.inbox_dismissed_activity_version = dismissed === null ? activity : max(dismissed, activity);
  if (intent === 'restore') next.inbox_dismissed_activity_version = null;
  if (intent === 'unread') {
    next.inbox_unread_activity_version = activity;
    next.inbox_dismissed_activity_version = null;
  }
  if (intent === 'view') {
    next.viewed_activity_version = max(viewed, activity);
    if (unread !== null && BigInt(activity) >= BigInt(unread)) next.inbox_unread_activity_version = null;
  }
  const before = { viewed_activity_version: viewed, inbox_dismissed_activity_version: dismissed, inbox_unread_activity_version: unread };
  const data = Object.fromEntries(Object.entries(next).filter(([name, value]) => value !== before[name]));
  if (!Object.keys(data).length) return { op: 'noop', reason: 'inbox_unchanged' };
  const inboxChanged = Object.keys(data).some(name => name !== 'viewed_activity_version');
  const nextToken = inboxChanged ? token(BigInt(currentToken) + 1n) : currentToken;
  if (inboxChanged) data.inbox_version = Number(nextToken); // manifest int, bounded above
  if (!existing) return {
    op: 'insert', table, key, mutationId, expectedRowVersion: '0',
    data: { resource_type: resourceType, resource_id: resourceId, scope_id: scopeId, channel_id: channelId, ...next, inbox_version: Number(nextToken) },
  };
  const rowVersion = inboxCounter(existing.row_version);
  if (rowVersion === '0') fail('expected_version_required');
  return { op: 'update', table, key, mutationId, expectedRowVersion: rowVersion, data };
}

// State never establishes source authorization. Call only with an independently
// authorized source projection; absence/revocation/archive is neutral.
export function joinInboxSource(source, state, { scopeId, now, windowMs = 5 * 86400000 } = {}) {
  if (!source || source.authorized !== true || source.deleted_at || source.archived_at || ['deleted', 'archived'].includes(source.record_state)) return null;
  if (scopeId && source.scope_id !== scopeId) return null;
  const time = Date.parse(source.activity_at);
  if (!Number.isFinite(time) || !Number.isFinite(now) || time < now - windowMs || time > now) return null;
  if (state && (state.resource_type !== source.resource_type || state.resource_id !== source.resource_id)) fail('inbox_identity_mismatch');
  const activity = inboxCounter(source.activity_version);
  const attention = inboxCounter(source.attention_activity_version ?? activity);
  const viewed = inboxCounter(state?.viewed_activity_version ?? 0);
  const dismissal = nullable(state?.inbox_dismissed_activity_version);
  return {
    ...source,
    inbox_dismissed: dismissal !== null && BigInt(dismissal) >= BigInt(activity),
    inbox_unread: BigInt(attention) > BigInt(viewed) || nullable(state?.inbox_unread_activity_version) !== null,
    inbox_version: Number(token(state?.inbox_version ?? 0)),
  };
}
