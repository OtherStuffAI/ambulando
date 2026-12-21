// Reference rules for Ambulando Agents remote configuration
// (docs/design/agents-remote-config.md). Pure functions shared as vectors with
// the Mac host and Android ports. The engine already limits who can read or
// write; these rules decide what a client shows and what the machine applies.
import { nip19 } from 'nostr-tools';
import { checksum } from './grammar.js';
import { INTERNET_MODES, TRIGGER_CONSENT, TRIGGER_CONSENT_KIND } from './agents-channel.js';

const rank = mode => {
  const index = INTERNET_MODES.indexOf(mode);
  if (index < 0) throw new Error(`unknown internet mode ${mode}`);
  return index;
};
const newest = (a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id);

/** App Data digest of an edition payload, as recorded in decisions and consents. */
export const payloadDigest = payload => checksum(payload);

/**
 * Canonical form of an absolute folder path, or null when invalid: absolute,
 * 1..1024 UTF-8 bytes, no NUL and no "." or ".." component. Repeated and
 * trailing slashes collapse ("//a/b/" is "/a/b"). Paths then compare exactly:
 * a sub-folder of an applied folder is a new folder (no prefix coverage).
 */
export function canonicalFolderPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\0')) return null;
  const bytes = new TextEncoder().encode(path).length;
  if (bytes < 1 || bytes > 1024) return null;
  const parts = path.split('/').filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) return null;
  return `/${parts.join('/')}`;
}

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const isNpub = value => {
  if (typeof value !== 'string' || value !== value.toLowerCase()) return false;
  try { return nip19.decode(value).type === 'npub'; } catch { return false; }
};

/**
 * Consumer checks the engine schema cannot express (no pattern/uniqueItems):
 * null, or 'agent_settings_invalid'. An invalid edition is dropped before
 * selection, exactly as a client that cannot parse it.
 *  - name: 1..80 characters, trimmed, no control characters;
 *  - model_id: '' or [A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127};
 *  - instructors: distinct lowercase npubs with a valid checksum;
 *  - folders: valid paths, distinct after canonicalFolderPath.
 */
export function settingsProblem(payload) {
  const invalid = 'agent_settings_invalid';
  const { name, model_id: model, instructors, folders } = payload;
  const chars = [...name];
  if (chars.length < 1 || chars.length > 80 || name !== name.trim() || /\p{Cc}/u.test(name)) return invalid;
  if (model !== '' && !MODEL_ID.test(model)) return invalid;
  if (new Set(instructors).size !== instructors.length || !instructors.every(isNpub)) return invalid;
  const paths = folders.map(f => canonicalFolderPath(f.path));
  if (paths.includes(null) || new Set(paths).size !== paths.length) return invalid;
  return null;
}

/**
 * Whether `next` grants broader access than the applied settings: a new
 * folder (canonical paths compare exactly, so a sub-folder is new),
 * read_only -> read_write, a more permissive internet mode or a new
 * instructor (exact lowercase npub). Removal, narrowing and reordering are not
 * expansions.
 */
export function expandsAccess(applied, next) {
  if (rank(next.internet) > rank(applied.internet)) return true;
  const current = new Map(applied.folders.map(f => [canonicalFolderPath(f.path), f.mode]));
  if (next.folders.some(f => {
    const path = canonicalFolderPath(f.path);
    return path === null || !current.has(path) || (current.get(path) === 'read_only' && f.mode === 'read_write');
  })) return true;
  const instructors = new Set(applied.instructors);
  return next.instructors.some(npub => !instructors.has(npub));
}

/**
 * Trusted caller verifies the unique assignment File head, writer and envelope.
 * Compare its payload with the operation's current head and workspace members.
 * Never derive this context from an edition or a client-supplied grant.
 */
export function ownerDelegates(head, scope) {
  const p = head?.payload;
  const actor = p?.assigned_actor_id;
  const member = scope?.members?.get(actor);
  if (!actor || !member || member.kind !== 'agent' || !member.npub || member.npub !== p.assigned_npub
    || !scope.workspaceId || p.workspace_id !== scope.workspaceId || !scope.appNpub || p.app_npub !== scope.appNpub
    || !scope.ownerNpub || p.workspace_owner_npub !== scope.ownerNpub || member.npub === scope.ownerNpub
    || p.schema !== 'ambulando.chief_of_staff.assignment' || p.schema_version !== 1
    || !Number.isSafeInteger(p.assignment_revision) || p.assignment_revision < 1
    || !scope.currentVersionId || head.versionId !== scope.currentVersionId
    || head.verified !== true || head.revoked_at || head.deleted_at) return new Set();
  return new Set([actor]);
}

/** Independent v7 trigger consent permission. Never use this set for agent edits. */
export function routineConsentDelegates(grants, ownerActorId, memberActorIds) {
  if (!(memberActorIds instanceof Set)) throw new Error('routineConsentDelegates requires the current workspace member actor ids');
  return new Set(grants.filter(g => g.created_by_actor_id === ownerActorId && !g.deleted_at && g.can_read && g.can_write
    && memberActorIds.has(g.grantee_id)).map(g => g.grantee_id));
}

/** 'owner', 'delegate' or null. Instructors, roles and channel grants never qualify. */
export function authorAuthority(authorActorId, ownerActorId, delegates) {
  if (authorActorId === ownerActorId) return 'owner';
  return delegates.has(authorActorId) ? 'delegate' : null;
}

/** Rows outside the workspace owner's records are never shown or applied. */
export const inOwnerScope = (row, ownerActorId) => row.owner_id === ownerActorId;

const ROOTS = ['create', 'adopt', 'promote'];
const OWNER_ONLY = ['adopt', 'promote'];

/**
 * The requested edition of one agent in one workspace, from rows
 * ({id, owner_id, created_by_actor_id, created_at, payload}) and:
 *  - `authority(edition)`: 'owner' | 'delegate' | null for its author now;
 *  - `appliedEditionId`: the applied edition from the owner-written status
 *    (or the machine's own record), '' if none.
 *
 * Nothing is reserved. An edition's revision is its base's revision + 1
 * (1 with no base); any other number is ignored, so huge or future numbers
 * block nothing. The walk starts with no base and repeatedly takes the best
 * child of the current head: the applied path first (never rolled back when a
 * delegation is revoked), then a root over a backup, then owner over delegate,
 * then the earliest server time and id. A child is eligible only when it is on
 * the applied path or its author is authorised now (adopt and promote: owner
 * only). Pending children whose author is not authorised now are `rejected`;
 * eligible children that lost to the chosen one (stale siblings) are
 * `conflicts` ({id, base_edition_id, winner_id}) for clients to surface; every
 * other non-chosen row (wrong number, unknown or losing base, wrong kind) is
 * `ignored`. Rows failing settingsProblem are dropped before selection.
 *
 * `baseline` is the last edition on the path that was applied or written by the
 * owner: the reference for "no widening without owner authority".
 */
export function requestedEdition(editions, ownerActorId, agentId, { authority, appliedEditionId = '' }) {
  const scoped = editions.filter(e => inOwnerScope(e, ownerActorId) && e.payload.agent_id === agentId && !settingsProblem(e.payload));
  const byId = new Map(scoped.map(e => [e.id, e]));
  const trusted = new Set();
  for (let a = byId.get(appliedEditionId); a && !trusted.has(a.id); a = byId.get(a.payload.base_edition_id)) trusted.add(a.id);
  const allowed = e => {
    if (trusted.has(e.id)) return true;
    const who = authority(e);
    return who === 'owner' || (who === 'delegate' && !OWNER_ONLY.includes(e.payload.kind));
  };
  const follows = (head, root, e) => {
    const p = e.payload;
    if (p.revision_no !== (head ? head.payload.revision_no + 1 : 1)) return false;
    if (!head) return ROOTS.includes(p.kind) || p.kind === 'backup';
    if (head.payload.kind === 'backup') return p.kind === 'backup' || p.kind === 'promote';
    return p.kind === 'edit' && p.machine_binding_id === root.payload.machine_binding_id
      && p.home_workspace_id === root.payload.home_workspace_id;
  };
  const rank = e => [trusted.has(e.id) ? 0 : 1, e.payload.kind === 'backup' ? 1 : 0, authority(e) === 'owner' ? 0 : 1];
  const better = (a, b) => {
    const [x, y] = [rank(a), rank(b)];
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] - y[i];
    return a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id);
  };
  const rejected = new Set(), path = [], conflicts = [];
  let head = null, root = null;
  for (;;) {
    const children = scoped.filter(e => e.payload.base_edition_id === (head ? head.id : '') && !path.includes(e) && follows(head, root, e));
    for (const e of children) if (!allowed(e)) rejected.add(e.id);
    const [next, ...losers] = children.filter(allowed).sort(better);
    if (!next) break;
    for (const e of losers) conflicts.push({ id: e.id, base_edition_id: e.payload.base_edition_id, winner_id: next.id });
    path.push(next);
    head = next;
    if (ROOTS.includes(next.payload.kind)) root = next;
  }
  const edition = root ? path[path.length - 1] : null;
  const baseline = [...path].reverse().find(e => root && path.indexOf(e) >= path.indexOf(root)
    && (trusted.has(e.id) || authority(e) === 'owner')) ?? null;
  const onPath = new Set(path.map(e => e.id)), lost = new Set(conflicts.map(c => c.id));
  return { edition, root, baseline, head: path[path.length - 1] ?? null, path: path.map(e => e.id), rejected: [...rejected], conflicts,
    ignored: scoped.filter(e => !onPath.has(e.id) && !rejected.has(e.id) && !lost.has(e.id)).map(e => e.id) };
}

/**
 * Base and revision for the next edition a writer creates: the head of the
 * valid chain + 1 (or no base and 1). Rejected, conflicting, ignored, invalid
 * and foreign rows never count, so a maximum-integer squat changes nothing.
 * A reader treats any edition whose base is not the head it extends as stale:
 * it is a sibling conflict (surfaced, never applied) or ignored.
 */
export function nextEdition({ head }) {
  return head ? { base_edition_id: head.id, revision_no: head.payload.revision_no + 1 } : { base_edition_id: '', revision_no: 1 };
}

/**
 * Whether the machine's owner session may act on a requested edition, beyond
 * every existing host check. Returns null or a status reason. `baseline` is
 * the settings last applied or authorised by the owner (requestedEdition).
 *  - create: owner, or a delegate on a binding the owner offers; always local owner approval.
 *  - adopt: only the owner session describing an agent this machine already hosts.
 *  - promote: only the target workspace owner; always local owner approval.
 *  - edit: owner, or a delegate that does not widen folders, internet or instructors.
 */
export function admission({ edition, authority, offeredBindings, knownLocalAgent, baseline }) {
  const p = edition.payload;
  if (!authority) return 'unauthorised';
  if (p.kind === 'backup') return 'not_applicable';
  if ((p.kind === 'adopt' || p.kind === 'promote') && authority !== 'owner') return 'owner_required';
  if (p.kind === 'adopt' && !knownLocalAgent) return 'unknown_local_agent';
  if (p.kind === 'create' && authority === 'delegate' && !offeredBindings.has(p.machine_binding_id)) return 'binding_not_offered';
  if (p.kind === 'edit' && authority === 'delegate' && (!baseline || expandsAccess(baseline, p))) return 'owner_approval_required';
  return null;
}

/**
 * Model identifiers reported by the machine are harness-qualified:
 * "<harness>/<model id>" for an explicit model, or "<harness>" alone when that
 * harness CLI only supports its own default. An explicit choice never falls
 * back to the default; an empty model_id never picks an explicit model.
 */
export function modelUsable(modelIds, harness, modelId) {
  return modelIds.includes(modelId === '' ? harness : `${harness}/${modelId}`);
}

/** Model choices for a selector: [{model_id, label}] with '' for the CLI default. */
export function modelChoices(modelIds, harness) {
  return modelIds.flatMap(entry => entry === harness ? [{ model_id: '', label: 'default' }]
    : entry.startsWith(`${harness}/`) ? [{ model_id: entry.slice(harness.length + 1), label: entry.slice(harness.length + 1) }] : []);
}

/** Bindings the owner currently offers for delegated drafting. */
export function offeredBindings(machines, ownerActorId) {
  const latest = new Map();
  for (const m of [...machines].sort(newest))
    if (inOwnerScope(m, ownerActorId) && m.created_by_actor_id === ownerActorId && !m.deleted_at && !latest.has(m.binding_id))
      latest.set(m.binding_id, m);
  return new Set([...latest.values()].filter(m => m.payload.offered && m.payload.binding_id === m.binding_id).map(m => m.binding_id));
}

/** The newest owner-written status of one agent, or null. */
export function currentStatus(rows, ownerActorId, agentId) {
  return [...rows].sort(newest).find(r => inOwnerScope(r, ownerActorId) && r.created_by_actor_id === ownerActorId
    && r.agent_id === agentId && r.payload.agent_id === agentId) ?? null;
}

/** Exact tags and content of a routine trigger consent (signed by its author, the requester). */
export function consentEvent({ workspaceId, appNpub, recordId, ownerId, channelId, routineId, versionId, decisionId, bindingId, payloadSha256 }) {
  return {
    kind: TRIGGER_CONSENT_KIND, content: TRIGGER_CONSENT,
    tags: [['workspace', workspaceId.toLowerCase()], ['app', appNpub], ['record', recordId.toLowerCase()],
      ['owner', ownerId.toLowerCase()], ['channel', channelId.toLowerCase()], ['routine', routineId.toLowerCase()],
      ['version', versionId.toLowerCase()], ['decision', decisionId.toLowerCase()], ['binding', bindingId.toLowerCase()],
      ['sha', payloadSha256]],
  };
}

const CONSENT_PINS = ['channel_id', 'routine_id', 'version_id', 'decision_id', 'binding_id', 'payload_sha256'];

/**
 * Whether a stored consent replaces the local enable of an existing execution
 * assignment. Nothing here assigns, approves or signs for anyone: the
 * assignment must already be the current one in the execution ledger (made
 * through existing assign rights, which are human-only), and the host still
 * runs every existing execution check as the assigned executor. The pinned
 * digest fixes the reviewed edition, including exactly its approved triggers.
 *
 * `authority` must come from routineConsentDelegates with current members.
 * `assignment`: {current, channel_id, routine_id, version_id, decision_id,
 * binding_id, payload_sha256, edition_author_actor_id}, read by the host from
 * the ledger head and the reviewed edition.
 * A delegate's consent never activates an edition the delegate wrote, so no
 * one can approve and then activate their own edition through consent.
 */
export function consentEnables(consent, assignment, authority, ownerActorId) {
  if (authority === null || consent.consent !== TRIGGER_CONSENT || consent.owner_id !== ownerActorId) return false;
  if (assignment.current !== true) return false;
  if (authority === 'delegate' && consent.created_by_actor_id === assignment.edition_author_actor_id) return false;
  return CONSENT_PINS.every(key => consent[key] === assignment[key]);
}

/**
 * One consent per author and exact pins: the earliest (server time, id).
 * Hosts act once per assignment however many equal consents exist; clients
 * check for an equal consent before writing another.
 */
export function dedupeConsents(consents) {
  const seen = new Map();
  for (const c of [...consents].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id))) {
    const key = [c.owner_id, c.created_by_actor_id, ...CONSENT_PINS.map(k => c[k])].join('|');
    if (!seen.has(key)) seen.set(key, c);
  }
  return [...seen.values()];
}
