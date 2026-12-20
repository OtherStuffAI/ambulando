// Offline only. Deliberately absent from compile.js and all client registries.
// Ambulando Agents remote configuration (task 3b607226, spec revision 3): the
// additive successor of the shipped channel Routines storage 6.
import { checksum } from './grammar.js';

export const STORAGE_SIX = '687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c';
export const AGENT_EDITION_SCHEMA = 'ambulando.agent-edition.v1';
export const AGENT_STATUS_SCHEMA = 'ambulando.agent-status.v1';
export const AGENT_MACHINE_SCHEMA = 'ambulando.agent-machine.v1';
export const TRIGGER_CONSENT = 'ambulando.routine-trigger-consent.v1';
// Same kind as the existing NStack signed-envelope contract tests.
export const TRIGGER_CONSENT_KIND = 33358;
export const HARNESSES = Object.freeze(['pi', 'claude_code', 'codex', 'opencode', 'antigravity']);
export const INTERNET_MODES = Object.freeze(['off', '24h', '7d', 'always']);
export const FOLDER_MODES = Object.freeze(['read_only', 'read_write']);
// adopt: an agent that already exists on the machine, described by its owner session.
export const EDITION_KINDS = Object.freeze(['create', 'adopt', 'edit', 'backup', 'promote']);
export const STATUS_STATES = Object.freeze(['awaiting_local_approval', 'provisioned', 'applied', 'blocked', 'rejected']);
// Matches the NStack machine record: up to 256 identifiers of at most 128 characters.
export const MAX_MODEL_IDS = 256;

const uuid = { type: 'uuid' };
const reference = { ...uuid, immutable: true };
const string = (maxLength, minLength = 0) => ({ type: 'string', ...(minLength ? { minLength } : {}), maxLength });
const identifier = string(36, 36);
const revision = { type: 'integer', minimum: 1, maximum: 2147483647 };
const choice = values => ({ type: 'string', enum: [...values] });
const closed = properties => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
});
// Private to the owner named in owner_id and to actors holding a live grant
// from that owner. Without write_column a grant never permits writing.
const personal = write => ({
  mode: 'owner_or_grant', owner_column: 'owner_id',
  grants: { table: 'agent_grants', grantee_column: 'grantee_id', read_column: 'can_read', ...(write ? { write_column: 'can_write' } : {}) },
});

// Portable settings only (spec rows 05, 06, 09, 13-15): never purpose,
// personality, AGENTS.md, memory, files, keys, credentials, skills or versions.
// The engine's JSON schema subset has no null, pattern or uniqueItems: an empty
// string means "none", and consumers enforce identifier shape and uniqueness.
function editionSchema() {
  return closed({
    schema: choice([AGENT_EDITION_SCHEMA]),
    agent_id: identifier,
    revision_no: revision,
    kind: choice(EDITION_KINDS),
    base_edition_id: string(36),
    home_workspace_id: identifier,
    machine_binding_id: identifier,
    name: string(80, 1),
    harness: choice(HARNESSES),
    // Empty: the harness CLI default, valid only where the machine reports that harness as default-only.
    model_id: string(128),
    instructors: { type: 'array', maxItems: 50, items: string(64, 63) },
    internet: choice(INTERNET_MODES),
    folders: { type: 'array', maxItems: 50, items: closed({ path: string(1024, 1), mode: choice(FOLDER_MODES) }) },
    template: closed({ ref: choice(['ambulando-agent']), version: string(32, 1) }),
  });
}

function statusSchema() {
  return closed({
    schema: choice([AGENT_STATUS_SCHEMA]),
    agent_id: identifier,
    machine_binding_id: identifier,
    requested_edition_id: identifier,
    requested_revision_no: revision,
    applied_edition_id: string(36),
    applied_revision_no: { type: 'integer', minimum: 0, maximum: 2147483647 },
    state: choice(STATUS_STATES),
    reason: string(500),
    agent_npub: string(63),
  });
}

// The owner's explicit offer of one enrolled machine for delegated drafting.
function machineSchema() {
  return closed({
    schema: choice([AGENT_MACHINE_SCHEMA]),
    binding_id: identifier,
    label: string(80, 1),
    offered: { type: 'boolean' },
    model_ids: { type: 'array', maxItems: MAX_MODEL_IDS, items: string(128, 1) },
    models_reported_at: string(40),
  });
}

/** Additive successor tables only. The caller numbers the release. */
export function channelAgentsDeclaration(base) {
  if (checksum(base) !== STORAGE_SIX) throw new Error('Expected exact shipped Ambulando storage 6');
  const { app_slug, legacy_read_version, tables, verbs } = structuredClone(base);
  const additions = {
    // Explicit delegation, issued and revoked only by its grantor and visible
    // only to them. Separate from instructors, roles and every channel grant.
    agent_grants: {
      profile: 'MR', indexes: [['grantee_id']], policy: { mode: 'owner_only' },
      columns: { id: uuid, grantee_id: reference, can_read: { type: 'bool' }, can_write: { type: 'bool' } },
    },
    // Owner session on the machine only; grantees read.
    agent_machines: {
      profile: 'MR', indexes: [['owner_id', 'binding_id']], policy: personal(false),
      columns: {
        id: uuid, owner_id: reference, binding_id: reference,
        payload: { type: 'json', max_bytes: 49152, schema: machineSchema() },
      },
    },
    // Complete immutable settings snapshots. No uniqueness: an untrusted write
    // can never reserve a revision. Order comes from each edition's base and
    // its server-recorded author and time (see agents-contract.js).
    agent_editions: {
      profile: 'IH', policy: personal(true), indexes: [['owner_id', 'agent_id']],
      columns: {
        id: uuid, owner_id: reference, agent_id: reference,
        payload: { type: 'json', max_bytes: 16384, schema: editionSchema() },
      },
    },
    // Requested versus applied, written only by the owner session on the machine.
    agent_status: {
      profile: 'IH', indexes: [['owner_id', 'agent_id']], policy: personal(false),
      columns: {
        id: uuid, owner_id: reference, agent_id: reference,
        payload: { type: 'json', max_bytes: 4096, schema: statusSchema() },
      },
    },
    // The requester's own signed consent that one trigger of one existing
    // execution assignment runs without a local enable. Never an approval or an
    // assignment; distinct from edition review; execution checks unchanged.
    routine_trigger_consents: {
      profile: 'IH', indexes: [['owner_id', 'decision_id']], policy: personal(true),
      columns: {
        id: uuid, owner_id: reference, channel_id: reference, routine_id: reference, version_id: reference,
        decision_id: reference, binding_id: reference,
        trigger_key: { type: 'text', max_len: 64, immutable: true },
        payload_sha256: { type: 'text', max_len: 64, immutable: true },
        consent: { type: 'text', max_len: 128, enum: [TRIGGER_CONSENT], immutable: true },
        proof: { type: 'text', max_len: 8192, immutable: true },
      },
      signed_envelopes: [{
        event_column: 'proof', content_column: 'consent', kind: TRIGGER_CONSENT_KIND,
        tags: {
          workspace: { context: 'workspace_id' }, app: { context: 'app_npub' }, record: { context: 'record_id' },
          owner: { column: 'owner_id' }, channel: { column: 'channel_id' }, routine: { column: 'routine_id' },
          version: { column: 'version_id' }, decision: { column: 'decision_id' }, binding: { column: 'binding_id' },
          trigger: { column: 'trigger_key' }, sha: { column: 'payload_sha256' },
        },
      }],
    },
  };
  return { app_slug, legacy_read_version, tables: { ...tables, ...additions }, verbs };
}

/** The numbered release reviewed for installation over exactly storage 6. */
export function agentsRelease(base) {
  return { version: 7, ...channelAgentsDeclaration(base) };
}
