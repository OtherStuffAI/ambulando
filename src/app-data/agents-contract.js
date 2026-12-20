// Reference rules for Ambulando Agents remote configuration (contract.md §C, B4).
// Pure functions shared as vectors with the Mac host and Android ports.
// App Data cannot express "owner or explicit delegate", so consumers enforce it.
import { checksum } from './grammar.js';
import { INTERNET_MODES, TRIGGER_CONSENT, TRIGGER_CONSENT_KIND } from './agents-channel.js';

const rank = mode => {
  const index = INTERNET_MODES.indexOf(mode);
  if (index < 0) throw new Error(`unknown internet mode ${mode}`);
  return index;
};

/** App Data digest of an edition payload, as recorded in decisions and consents. */
export const payloadDigest = payload => checksum(payload);

/**
 * Whether `next` grants broader filesystem or internet access than the applied
 * settings. A new path, read_only -> read_write or a more permissive internet
 * mode is an expansion; removal and narrowing are not.
 */
export function expandsAccess(applied, next) {
  if (rank(next.internet) > rank(applied.internet)) return true;
  const current = new Map(applied.folders.map(f => [f.path, f.mode]));
  return next.folders.some(f => !current.has(f.path) || (current.get(f.path) === 'read_only' && f.mode === 'read_write'));
}

/**
 * Classifies an edition author. `ownerActorId` is the workspace owner;
 * `delegates` holds grantee actor ids of live agent_delegations rows in the
 * edition's channel. Instructors, roles and channel write never qualify.
 */
export function authorAuthority(authorActorId, ownerActorId, delegates) {
  if (authorActorId === ownerActorId) return 'owner';
  return delegates.has(authorActorId) ? 'delegate' : null;
}

/**
 * Picks the requested edition for one agent from authorised editions
 * ({id, created_at, payload, authority}). It follows the base_edition_id chain
 * from revision 1. A sibling with the same base is a conflict; the earliest
 * (created_at, id) wins and the others are reported.
 */
export function requestedEdition(editions) {
  const sorted = [...editions].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const root = sorted.find(e => e.payload.kind === 'create' && e.payload.revision_no === 1 && e.payload.base_edition_id === '');
  if (!root) return { edition: null, conflicts: [] };
  const conflicts = [];
  let head = root;
  for (;;) {
    const children = sorted.filter(e => e.payload.base_edition_id === head.id && e.payload.kind === 'edit'
      && e.payload.revision_no === head.payload.revision_no + 1
      && e.payload.agent_id === root.payload.agent_id
      && e.payload.machine_binding_id === root.payload.machine_binding_id
      && e.payload.home_workspace_id === root.payload.home_workspace_id);
    if (!children.length) break;
    conflicts.push(...children.slice(1).map(e => e.id));
    head = children[0];
  }
  return { edition: head, conflicts };
}

/** Exact tags and content of a routine trigger consent (signed by its author). */
export function consentEvent({ workspaceId, appNpub, recordId, channelId, routineId, versionId, decisionId, bindingId, payloadSha256 }) {
  return {
    kind: TRIGGER_CONSENT_KIND, content: TRIGGER_CONSENT,
    tags: [['workspace', workspaceId.toLowerCase()], ['app', appNpub], ['record', recordId.toLowerCase()],
      ['channel', channelId.toLowerCase()], ['routine', routineId.toLowerCase()], ['version', versionId.toLowerCase()],
      ['decision', decisionId.toLowerCase()], ['binding', bindingId.toLowerCase()], ['sha', payloadSha256]],
  };
}

/**
 * Whether a stored consent enables an execution assignment without a local
 * step. Existing execution checks still apply independently.
 */
export function consentEnables(consent, assignment, authority) {
  return authority !== null && consent.consent === TRIGGER_CONSENT
    && consent.routine_id === assignment.routine_id && consent.version_id === assignment.version_id
    && consent.decision_id === assignment.decision_id && consent.binding_id === assignment.binding_id
    && consent.payload_sha256 === assignment.payload_sha256;
}
