import { DRAFT_FAMILY_DECLARATIONS, FAMILY_DECLARATIONS } from './declarations.js';

// Inventory of Ambulando-owned data and its generic App Data disposition.
//
// Dispositions:
//   generic      ACTIVATED: in the release manifest, served by v5
//   held         declared and grammar-checked, NOT in the release manifest; stays typed
//   draft        stage-2 candidate; declared only in the candidate manifest
//   typed_compat stays on the typed Flight Deck PG routes until the gaps close
//   authority    NStack authority data; Ambulando never declares tables for it
//
// Nothing here claims a full migration. It states what is representable and why.

// Reusable NStack capability gaps. Each is app-neutral; Ambulando vocabulary
// (task states, pin types, folders) stays in declarations.js. Status is against
// tower 76e9762.
export const GAPS = Object.freeze({
  G1: { status: 'landed', text: 'Container policies alias existing channel-anchored permissions (channel/task/doc/file/audio_note reads; channel.write, task.create/update/comment, comment.create, doc.write, file.write, audio_note.write). Grant management and workspace/scope permissions stay excluded.' },
  G2: { status: 'partial', text: 'owner_or_grant landed (named daily_scope adapter and app-owned grants tables). Still open: workspace-member read with workspace.manage write (shared config families).' },
  G3: { status: 'worked_around', text: 'No open JSON. Free-form metadata is bounded opaque JSON text; structured fields are closed schemas. Still open: queryable metadata, arrays, numeric, date, cross-column checks (e.g. thread_id = resource_id is mapper-enforced).' },
  G4: { status: 'partial', text: 'server: now and server: counter columns landed. Still open: a column derived from the row container (scope from channel) and counters bumped by other families (activity_version).' },
  G5: { status: 'landed', text: 'transitions, initial, monotonic, atomic batch (max 100, duplicate key rejected) and deferred unique lists landed. Still open: worker-only write policy for agent outputs.' },
  G6: { status: 'open', text: 'No generic storage-object reference column with versions, edit leases and recovery versions. Documents, files and audio notes keep bodies in storage objects.' },
  G7: { status: 'partial', text: 'Actor-keyed tables may reference other actor-keyed tables (restrict, scoped to the same actor; child tombstone first in an atomic batch). Still open: composite workspace/scope keys, cascade and set-null, and mixed global/actor references.' },
  G8: { status: 'landed', text: 'key_scope actor: PK(created_by_actor_id,id), per-actor unique lists. Same-actor unique violations still surface as the generic 422 constraint_violation; a distinct 409 remains a request.' },
  G9: { status: 'landed', text: 'importRows is a release-only library: full provenance (ids, actors, created_at/updated_at, row_version, tombstones) required and never defaulted; idempotent ledger, no overwrite.' },
  G10: { status: 'open', text: 'Containers are channels only. Scope-anchored families (context tree) need a scope-level container with scope.read/context.edit authority.' },
  G11: { status: 'app_provenance', text: 'Typed rows for pins, scope orders and feed state carry no original created_at. importRows refuses missing provenance and a copy must not invent dates or authors, so these families stay typed until a truthful provenance model is approved.' },
});

const typed = (family, table, disposition, owner, gaps, note) => ({ family, table, disposition, owner, gaps, note });

// All 23 record-delta families (tower flightdeck-record-families.ts).
export const RECORD_FAMILY_INVENTORY = Object.freeze([
  typed('personal_pin', 'thread_pins', 'held', 'ambulando', ['G3', 'G11'], 'No original created_at in typed rows; stays typed. Declared and tested, not in the release manifest.'),
  typed('resource_view_state', 'resource_view_states', 'generic', 'ambulando', [], 'Personal viewed-activity watermark; typed rows keep created_at and owner, so a provenance-preserving import is truthful. Server monotonic increase.'),
  typed('scope_order', 'scope_orders', 'held', 'ambulando', ['G11'], 'No original created_at in typed rows; stays typed.'),
  typed('feed_subscription', 'feed_subscriptions', 'held', 'ambulando', ['G3', 'G11'], 'Reader subscriptions; stays typed until provenance is approved.'),
  typed('feed_item_state', 'feed_item_states', 'held', 'ambulando', ['G11'], 'Reader item flags; engine-enforced actor-scoped FK to subscriptions. Stays typed until provenance is approved.'),
  typed('task', 'tasks', 'draft', 'ambulando', ['G4', 'G6'], 'State transitions are declarative; activity_version needs cross-family counters and scope is container-derived (G4); description lives in storage objects (G6).'),
  typed('task_comment', 'task_comments', 'draft', 'ambulando', ['G4'], 'Needs task.comment authority.'),
  typed('task_assignment', 'task_assignments', 'draft', 'ambulando', ['G4'], 'Single-assignee is one atomic batch; scope is container-derived (G4).'),
  typed('thread', 'threads', 'draft', 'ambulando', ['G4', 'G7'], 'Composite parent keys and legacy retry hashes.'),
  typed('message', 'messages', 'draft', 'ambulando', ['G4'], 'Signed instructions, attachments and retry hashes live in metadata.'),
  typed('doc_comment', 'doc_comments', 'draft', 'ambulando', ['G4', 'G6'], 'Anchors reference document versions.'),
  typed('file_folder', 'file_folders', 'draft', 'ambulando', ['G4', 'G7'], 'Metadata is opaque text; scope still needs a container-derived column (G4).'),
  typed('doc', 'docs', 'typed_compat', 'ambulando', ['G1', 'G3', 'G4', 'G6'], 'Body in storage objects, immutable versions, edit leases, recovery versions.'),
  typed('file', 'files', 'typed_compat', 'ambulando', ['G3', 'G4', 'G6', 'G7'], 'Storage object plus version history.'),
  typed('audio_note', 'audio_notes', 'typed_compat', 'ambulando', ['G1', 'G3', 'G4', 'G6'], 'Storage object, numeric duration, transcript lifecycle.'),
  typed('daily_note', 'daily_notes', 'typed_compat', 'ambulando', ['G2', 'G3', 'G6'], 'Daily Scope sharing with agents needs owner_or_grant; versions table.'),
  typed('personal_wapp', 'personal_wapps', 'typed_compat', 'ambulando', ['G3'], 'Candidate for owner_only with opaque metadata text; installation metadata only, never credential bindings. Typed update is last-write-wins; generic is CAS.'),
  typed('autopilot_connection', 'autopilot_connections', 'typed_compat', 'ambulando', ['G2', 'G3'], 'Workspace-shared config written by managers.'),
  typed('workspace_agent', 'workspace_agents', 'typed_compat', 'ambulando', ['G2', 'G3', 'G7'], 'Workspace-shared, FK to connections.'),
  typed('context_component', 'context_components', 'typed_compat', 'ambulando', ['G7', 'G10'], 'Scope-anchored tree with context.edit authority.'),
  typed('context_reference', 'context_references', 'typed_compat', 'ambulando', ['G3', 'G10'], 'Typed target union with CHECK constraints.'),
  typed('scope', 'scopes', 'authority', 'nstack', [], 'Scope ownership and grants are NStack authority; container_id references channels.'),
  typed('channel', 'channels', 'authority', 'nstack', [], 'Channels are the container authority for every channel-scoped family.'),
]);

const surface = (table, disposition, owner, note) => ({ table, disposition, owner, note });

// Ambulando-domain typed tables outside record-delta. Platform tables (actors,
// memberships, groups, grants, hosting, billing, notifications infrastructure,
// napplets, org data, git, journal/clock/cursors, receipts) are NStack-owned and
// intentionally not listed: Ambulando declares no tables for them.
export const TYPED_SURFACE_INVENTORY = Object.freeze([
  surface('flightdeck_pg_reactions', 'typed_compat', 'ambulando', 'Channel-scoped; not a record-delta family today.'),
  surface('flightdeck_pg_doc_versions', 'typed_compat', 'ambulando', 'Immutable history tied to storage objects (G6).'),
  surface('flightdeck_pg_doc_recovery_versions', 'typed_compat', 'ambulando', 'Edit recovery (G6).'),
  surface('flightdeck_pg_file_versions', 'typed_compat', 'ambulando', 'Immutable history tied to storage objects (G6).'),
  surface('flightdeck_pg_file_comments', 'typed_compat', 'ambulando', 'Channel container, metadata (G3).'),
  surface('flightdeck_pg_daily_note_versions', 'typed_compat', 'ambulando', 'Daily Scope history (G2, G6).'),
  surface('flightdeck_pg_daily_scope_agent_access', 'typed_compat', 'ambulando', 'Explicit owner grant to agents (G2).'),
  surface('flightdeck_pg_task_watchers', 'typed_compat', 'ambulando', 'Personal subscription rows.'),
  surface('flightdeck_pg_canvases', 'typed_compat', 'ambulando', 'Canvas, elements, naplets, orders and visibility principals.'),
  surface('flightdeck_pg_workrooms', 'typed_compat', 'ambulando', 'Workroom, participants, links and events.'),
  surface('flightdeck_pg_approvals', 'typed_compat', 'ambulando', 'Approval records and decisions (G5).'),
  surface('flightdeck_pg_invocations', 'typed_compat', 'ambulando', 'Agent invocation records (G5 worker-only).'),
  surface('flightdeck_pg_private_preferences', 'typed_compat', 'ambulando', 'Personal preferences with versioned mutations.'),
  surface('flightdeck_pg_personal_agent_settings', 'typed_compat', 'ambulando', 'Personal agent configuration.'),
  surface('flightdeck_pg_notification_channel_preferences', 'typed_compat', 'ambulando', 'Per-channel notification preferences over NStack notifications.'),
  surface('flightdeck_pg_channel_move_receipts', 'typed_compat', 'ambulando', 'Channel move is a typed multi-family transaction (G5).'),
  surface('flightdeck_pg_thread_pin_mutations', 'authority', 'nstack', 'Typed retry receipts; generic equivalent is nstack_app.receipts.'),
  surface('flightdeck_pg_scope_order_mutations', 'authority', 'nstack', 'Typed retry receipts; generic equivalent is nstack_app.receipts.'),
]);

export const activatedFamilies = () => FAMILY_DECLARATIONS.filter(d => d.activation === 'activated').map(d => d.id);
export const heldFamilies = () => FAMILY_DECLARATIONS.filter(d => d.activation !== 'activated').map(d => d.id);
export const stageTwoDraftFamilies = () => DRAFT_FAMILY_DECLARATIONS.map(d => d.id);

// Exact migration status for reports: what is activated versus what remains typed.
export function migrationStatus() {
  const by = disposition => RECORD_FAMILY_INVENTORY.filter(f => f.disposition === disposition).map(f => f.family);
  return {
    total_record_families: RECORD_FAMILY_INVENTORY.length,
    generic: by('generic'),
    held: by('held'),
    draft: by('draft'),
    typed_compat: by('typed_compat'),
    authority: by('authority'),
    full_migration: false,
  };
}
