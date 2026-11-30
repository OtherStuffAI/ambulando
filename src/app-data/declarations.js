// Ambulando-owned App Data table declarations (source of truth).
//
// Each family declares its generic table, owner/container policy, columns and
// the typed record it replaces. `compile.js` turns these into the versioned v5
// manifest. Nothing here is NStack vocabulary: NStack only sees the compiled
// manifest. Stage-2 candidates are declared and grammar-validated against the
// pinned backend contract, but are not released: they carry named semantic gaps.

export const APP_SLUG = 'ambulando';

const uuid = (extra = {}) => ({ type: 'uuid', ...extra });
const text = (max_len, extra = {}) => ({ type: 'text', max_len, ...extra });
const bool = (extra = {}) => ({ type: 'bool', ...extra });
const int = (extra = {}) => ({ type: 'int', ...extra });
const bigint = (extra = {}) => ({ type: 'bigint', ...extra });
const timestamp = (extra = {}) => ({ type: 'timestamptz', ...extra });
const nullable = def => ({ ...def, nullable: true });
const immutable = def => ({ ...def, immutable: true });
const json = (schema, max_bytes, extra = {}) => ({ type: 'json', schema, max_bytes, ...extra });

const UUID_STRING = { type: 'string', minLength: 36, maxLength: 36 };
const RESOURCE_TYPES = ['thread', 'task', 'document', 'channel'];
const VIEW_TYPES = ['thread', 'task', 'document'];

// stage 1 = personal actor-keyed tables, expressible under the committed v5.2 contract.
// stage 2 = channel-scoped shared families, grammar-valid but never activated.
//
// activation (stage 1 only):
//   activated  in the release manifest; the family is served generically
//   held       declared and grammar-checked, but NOT in the release manifest: typed Tower
//              rows carry no truthful original created_at (or the family is not selected),
//              so a copy would have to fabricate provenance. Stays on typed routes.
export const ACTIVATION = Object.freeze({ ACTIVATED: 'activated', HELD: 'held' });
export const FAMILY_DECLARATIONS = Object.freeze([
  {
    id: 'personal_pin', stage: 1, activation: 'held', table: 'personal_pins', typed: { family: 'personal_pin', table: 'thread_pins', contract: 'personal-thread-pins-v1' },
    profile: 'MR', key_scope: 'actor', policy: { mode: 'owner_only' },
    columns: {
      id: uuid(),
      resource_type: immutable(text(16, { enum: RESOURCE_TYPES })),
      resource_id: immutable(uuid()),
      thread_id: nullable(uuid()),
      channel_id: nullable(uuid()),
      scope_id: nullable(uuid()),
      root_record_id: nullable(uuid()),
      pinned: bool(),
      pinned_at: nullable(timestamp()),
      order_position: nullable(int()),
    },
    indexes: [['resource_type', 'resource_id'], ['pinned']],
    unique: [['created_by_actor_id', 'resource_type', 'resource_id']],
    gaps: ['G3', 'G11'],
    notes: [
      'Unpin keeps a permanent pinned=false row (tombstone); generic deleted_at is never used for pins.',
      'import_only is POST expected_row_version 0: a conflict means the existing row or tombstone wins.',
      'thread rows must satisfy thread_id = resource_id; other types thread_id null. Enforced by the mapper only (no cross-column check in v5).',
      'pin-order normalisation is one atomic batch of CAS updates; the actor-scoped unique list is deferred so positions can swap inside it.',
    ],
  },
  {
    id: 'resource_view_state', stage: 1, activation: 'activated', table: 'resource_view_states', typed: { family: 'resource_view_state', table: 'resource_view_states', contract: 'flightdeck-resource-view-state' },
    profile: 'MR', key_scope: 'actor', policy: { mode: 'owner_only' },
    columns: {
      id: uuid(),
      resource_type: immutable(text(16, { enum: VIEW_TYPES })),
      resource_id: immutable(uuid()),
      scope_id: uuid(),
      channel_id: uuid(),
      viewed_activity_version: bigint({ default: '0', monotonic: 'increase' }),
    },
    indexes: [['resource_type', 'resource_id']],
    unique: [['created_by_actor_id', 'resource_type', 'resource_id']],
    gaps: [],
    notes: [
      'viewed_activity_version is server-enforced monotonic increase (typed uses GREATEST): a lower write is rejected 409 monotonic_violation, equal is accepted. The planner also never sends a lower value.',
      'Bigint travels as a decimal string on the wire; local Dexie keeps the existing Number projection.',
    ],
  },
  {
    id: 'scope_order', stage: 1, activation: 'held', table: 'scope_orders', typed: { family: 'scope_order', table: 'scope_orders', contract: 'scope-order-v1' },
    profile: 'MR', key_scope: 'actor', policy: { mode: 'owner_only' },
    columns: {
      id: uuid(),
      scope_ids: json({ type: 'array', maxItems: 1000, items: UUID_STRING }, 65536, { default: [] }),
    },
    indexes: [],
    unique: [['created_by_actor_id']],
    gaps: ['G11'],
    notes: ['One row per actor (typed PK workspace+actor). Typed record id was the actor id; generic id is an opaque uuid and the actor is created_by_actor_id.'],
  },
  {
    id: 'feed_subscription', stage: 1, activation: 'held', table: 'feed_subscriptions', typed: { family: 'feed_subscription', table: 'feed_subscriptions', contract: 'feed-reader' },
    profile: 'MR', key_scope: 'actor', policy: { mode: 'owner_only' },
    columns: {
      id: uuid(),
      schema_version: int({ default: 1 }),
      source: json({
        type: 'object', additionalProperties: false, required: ['kind', 'format'],
        properties: {
          kind: { type: 'string', enum: ['wapp', 'public'] },
          autopilot_connection_id: { type: 'string', maxLength: 36 },
          installation_id: { type: 'string', maxLength: 36 },
          feed_id: { type: 'string', maxLength: 64 },
          endpoint: { type: 'string', maxLength: 80 },
          format: { type: 'string', enum: ['jsonfeed-1.1', 'rss'] },
          url: { type: 'string', maxLength: 4096 },
        },
      }, 16384),
      source_key: immutable(text(64)),
      title: nullable(text(256)),
      status: text(16, { enum: ['active', 'unsubscribed'], default: 'active' }),
    },
    indexes: [['status']],
    unique: [['created_by_actor_id', 'source_key']],
    gaps: ['G3', 'G11'],
    notes: [
      'source is a union (wapp|public) flattened into one closed object; the mapper enforces per-kind required keys. source_key is the sha-256 of the typed canonical source key (typed JSON array cannot be a bounded index key).',
      'Unsubscribe is status=unsubscribed, never deletion, matching typed semantics.',
    ],
  },
  {
    id: 'feed_item_state', stage: 1, activation: 'held', table: 'feed_item_states', typed: { family: 'feed_item_state', table: 'feed_item_states', contract: 'feed-reader' },
    profile: 'MR', key_scope: 'actor', policy: { mode: 'owner_only' },
    columns: {
      id: uuid(),
      schema_version: int({ default: 1 }),
      subscription_id: immutable(uuid()),
      item_id: immutable(text(2048)),
      read: bool({ default: false }),
      dismissed: bool({ default: false }),
      saved: bool({ default: false }),
    },
    indexes: [['subscription_id']],
    unique: [['created_by_actor_id', 'subscription_id', 'item_id']],
    foreign_keys: [{ columns: ['subscription_id'], table: 'feed_subscriptions', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G11'],
    notes: ['subscription_id is an engine-enforced actor-scoped foreign key (restrict) to feed_subscriptions: a state can only reference the same actor\'s live subscription (422 foreign_key_unavailable) and a subscription with live states cannot be removed (409 foreign_key_in_use). Ambulando never deletes a subscription (unsubscribe is status); if one is ever removed, its states are tombstoned first in the same atomic batch (planFeedSubscriptionRemoval). A first-time subscribe+state is one atomic batch (planFeedSubscribeWithState).',
      'Typed caps item_id at 2048 octets. v5 bounds characters only; the mapper rejects item ids over 2048 UTF-8 bytes so the unique index tuple stays under the btree limit.'],
  },
]);

// Free-form metadata is a lossless, bounded opaque value: canonical JSON text in a
// declared text column (mapping.js encodes/decodes it). It is never queried
// structurally, so no open JSON primitive is needed. Payloads over the bound are
// rejected by the mapper, never truncated.
const OPAQUE_JSON = (extra = {}) => text(32768, { default: '{}', ...extra });

// Stage 2 drafts: channel-scoped shared families. They compile only under the
// `v5-proposed` profile (P1 existing channel permissions as verbs, P2 bounded
// open JSON). The current v5 profile must reject them for exactly those reasons.
export const DRAFT_FAMILY_DECLARATIONS = Object.freeze([
  {
    id: 'task', stage: 2, table: 'tasks', typed: { family: 'task', table: 'tasks', contract: 'flightdeck-pg tasks' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.task_read', insert: 'ambulando.task_create', update_own: 'ambulando.task_update', update_any: 'ambulando.task_update', delete_own: 'ambulando.task_update', delete_any: 'ambulando.task_update' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      thread_id: nullable(uuid()),
      title: text(512),
      description: nullable(text(32768)),
      state: text(16, { enum: ['new', 'ready', 'in_progress', 'review', 'done', 'archive', 'backlog', 'blocked', 'archived'], default: 'new' }),
      priority: text(16, { enum: ['rock', 'pebble', 'sand', 'low', 'normal', 'high', 'urgent'], default: 'sand' }),
      metadata_json: OPAQUE_JSON(),
      activity_version: bigint({ default: '0' }),
    },
    indexes: [['state'], ['thread_id']],
    gaps: ['G4', 'G6'],
  },
  {
    id: 'task_comment', stage: 2, table: 'task_comments', typed: { family: 'task_comment', table: 'task_comments', contract: 'flightdeck-pg tasks' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.task_read', insert: 'ambulando.task_comment', update_own: 'ambulando.task_comment', update_any: 'ambulando.task_update', delete_own: 'ambulando.task_comment', delete_any: 'ambulando.task_update' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      task_id: immutable(uuid()),
      thread_id: nullable(uuid()),
      body: text(32768),
      metadata_json: OPAQUE_JSON(),
    },
    indexes: [['task_id']],
    foreign_keys: [{ columns: ['task_id'], table: 'tasks', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G4'],
  },
  {
    id: 'task_assignment', stage: 2, table: 'task_assignments', typed: { family: 'task_assignment', table: 'task_assignments', contract: 'task-single-assignee' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.task_read', insert: 'ambulando.task_update', update_own: 'ambulando.task_update', update_any: 'ambulando.task_update', delete_own: 'ambulando.task_update', delete_any: 'ambulando.task_update' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      task_id: immutable(uuid()),
      actor_id: immutable(uuid()),
      active: bool({ default: true }),
    },
    indexes: [['task_id'], ['actor_id']],
    unique: [['task_id', 'actor_id']],
    foreign_keys: [{ columns: ['task_id'], table: 'tasks', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G4'],
    notes: [
      'Typed PK is (task_id, actor_id) with revivable soft delete; generic tombstones are permanent, so unassign is active=false and reassign flips it back. Never delete.',
      'Single-assignee is one atomic batch: deactivate every other active row, activate or insert the target.',
    ],
  },
  {
    id: 'thread', stage: 2, table: 'threads', typed: { family: 'thread', table: 'threads', contract: 'thread-metadata-v1' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.channel_read', insert: 'ambulando.channel_write', update_own: 'ambulando.channel_write', update_any: 'ambulando.channel_write', delete_own: 'ambulando.channel_write', delete_any: 'ambulando.channel_write' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      source_message_id: nullable(uuid()),
      parent_thread_id: nullable(uuid()),
      branch_point_message_id: nullable(uuid()),
      client_request_id: nullable(text(128)),
      client_request_hash: nullable(text(128)),
      title: text(512, { default: '' }),
      latest: nullable(text(512)),
      metadata_json: OPAQUE_JSON(),
    },
    indexes: [['parent_thread_id'], ['source_message_id']],
    foreign_keys: [{ columns: ['parent_thread_id'], table: 'threads', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G4', 'G7'],
  },
  {
    id: 'message', stage: 2, table: 'messages', typed: { family: 'message', table: 'messages', contract: 'flightdeck-pg messages' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.channel_read', insert: 'ambulando.channel_write', update_own: 'ambulando.channel_write', update_any: 'ambulando.channel_write', delete_own: 'ambulando.channel_write', delete_any: 'ambulando.channel_write' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      thread_id: nullable(uuid()),
      body: text(32768),
      client_request_id: nullable(text(128)),
      client_request_hash: nullable(text(128)),
      metadata_json: OPAQUE_JSON(),
    },
    indexes: [['thread_id']],
    foreign_keys: [{ columns: ['thread_id'], table: 'threads', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G4'],
  },
  {
    id: 'doc_comment', stage: 2, table: 'doc_comments', typed: { family: 'doc_comment', table: 'doc_comments', contract: 'flightdeck-comment-mentions' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.doc_read', insert: 'ambulando.comment_create', update_own: 'ambulando.comment_create', update_any: 'ambulando.doc_write', delete_own: 'ambulando.comment_create', delete_any: 'ambulando.doc_write' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      doc_id: immutable(uuid()),
      parent_comment_id: nullable(uuid()),
      body: text(32768),
      metadata_json: OPAQUE_JSON(),
    },
    indexes: [['doc_id']],
    foreign_keys: [{ columns: ['parent_comment_id'], table: 'doc_comments', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G4', 'G6'],
  },
  {
    id: 'file_folder', stage: 2, table: 'file_folders', typed: { family: 'file_folder', table: 'file_folders', contract: 'flightdeck-pg files' },
    profile: 'MR',
    policy: { mode: 'container', read: 'ambulando.file_read', insert: 'ambulando.file_write', update_own: 'ambulando.file_write', update_any: 'ambulando.file_write', delete_own: 'ambulando.file_write', delete_any: 'ambulando.file_write' },
    columns: {
      id: uuid(),
      scope_id: uuid(),
      parent_folder_id: nullable(uuid()),
      title: text(512),
      metadata_json: OPAQUE_JSON(),
    },
    indexes: [['parent_folder_id']],
    foreign_keys: [{ columns: ['parent_folder_id'], table: 'file_folders', references: ['id'], on_delete: 'restrict' }],
    gaps: ['G4', 'G7'],
  },
]);

// Verbs the draft manifest declares and the existing PG permission each aliases.
export const DRAFT_VERBS = Object.freeze({
  'ambulando.channel_read': 'channel.read',
  'ambulando.channel_write': 'channel.write',
  'ambulando.task_read': 'task.read',
  'ambulando.task_create': 'task.create',
  'ambulando.task_update': 'task.update',
  'ambulando.task_comment': 'task.comment',
  'ambulando.comment_create': 'comment.create',
  'ambulando.doc_read': 'doc.read',
  'ambulando.doc_write': 'doc.write',
  'ambulando.file_read': 'file.read',
  'ambulando.file_write': 'file.write',
});
