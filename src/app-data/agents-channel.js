// Offline only. Deliberately absent from compile.js and all client registries.
// Ambulando Agents remote configuration (task 3b607226, spec revision 3): the
// additive successor of the shipped channel Routines storage 6.
import { checksum } from './grammar.js';

export const STORAGE_SIX = '687eda7ca74f4dc323fb5510400b199b7c4d39afc58ce043bd33050fa91e724c';
export const AGENT_EDITION_SCHEMA = 'ambulando.agent-edition.v1';
export const AGENT_STATUS_SCHEMA = 'ambulando.agent-status.v1';
export const TRIGGER_CONSENT = 'ambulando.routine-trigger-consent.v1';
// Same kind as the existing NStack signed-envelope contract tests.
export const TRIGGER_CONSENT_KIND = 33358;
export const HARNESSES = Object.freeze(['pi', 'claude_code', 'codex', 'opencode', 'antigravity']);
export const INTERNET_MODES = Object.freeze(['off', '24h', '7d', 'always']);
export const FOLDER_MODES = Object.freeze(['read_only', 'read_write']);
export const EDITION_KINDS = Object.freeze(['create', 'edit', 'backup', 'promote']);
export const STATUS_STATES = Object.freeze(['awaiting_local_approval', 'provisioned', 'applied', 'blocked', 'rejected']);

const read = 'ambulando.agent_read';
const write = 'ambulando.agent_write';
const routineRead = 'ambulando.routine_read';
const routineWrite = 'ambulando.routine_write';
const uuid = { type: 'uuid' };
const reference = { ...uuid, immutable: true };
const foreign = (column, table) => ({ columns: [column], table, references: ['id'], on_delete: 'restrict' });
const string = (maxLength, minLength = 0) => ({ type: 'string', ...(minLength ? { minLength } : {}), maxLength });
const identifier = string(36, 36);
const choice = values => ({ type: 'string', enum: [...values] });
const closed = properties => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
});

// Portable settings only (spec rows 05, 06, 09, 13-15): never purpose,
// personality, AGENTS.md, memory, files, keys, credentials, skills or versions.
// The engine's JSON schema subset has no null, pattern or uniqueItems: an empty
// string means "none", and consumers enforce identifier shape and uniqueness.
function editionSchema() {
  return closed({
    schema: choice([AGENT_EDITION_SCHEMA]),
    agent_id: identifier,
    revision_no: { type: 'integer', minimum: 1, maximum: 2147483647 },
    kind: choice(EDITION_KINDS),
    base_edition_id: string(36),
    home_workspace_id: identifier,
    machine_binding_id: identifier,
    name: string(80, 1),
    harness: choice(HARNESSES),
    model_id: string(128, 1),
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
    requested_revision_no: { type: 'integer', minimum: 1, maximum: 2147483647 },
    applied_edition_id: string(36),
    applied_revision_no: { type: 'integer', minimum: 0, maximum: 2147483647 },
    state: choice(STATUS_STATES),
    reason: string(500),
    agent_npub: string(63),
  });
}

/** Additive successor tables only. The caller numbers the release. */
export function channelAgentsDeclaration(base) {
  if (checksum(base) !== STORAGE_SIX) throw new Error('Expected exact shipped Ambulando storage 6');
  const { app_slug, legacy_read_version, tables, verbs } = structuredClone(base);
  const additions = {
    // The edition is the authority. Only id and payload, as the decision
    // family requires; a base_edition_id chain replaces a unique revision.
    agent_editions: {
      profile: 'IH', indexes: [['id']], policy: { mode: 'container', read, insert: write },
      columns: { id: uuid, payload: { type: 'json', max_bytes: 16384, schema: editionSchema() } },
    },
    // Explicit, channel-visible Chief of Staff delegation issued by a
    // channel.grants.manage holder. Separate from instructors and any role.
    agent_delegations: {
      profile: 'MR', indexes: [['grantee_id']], columns: { id: uuid, grantee_id: reference },
      policy: { mode: 'container', read, approval: { kind: 'grant', decisions: 'agent_decisions' } },
    },
    // Required by the approval grammar. Not an activation path in v1.
    agent_decisions: {
      profile: 'MR', indexes: [['version_id']], unique: [['version_id']],
      columns: {
        id: uuid, grant_id: reference, version_id: reference,
        payload_sha256: { type: 'text', max_len: 64, immutable: true },
      },
      foreign_keys: [foreign('grant_id', 'agent_delegations'), foreign('version_id', 'agent_editions')],
      policy: { mode: 'container', read, approval: { kind: 'decision', grants: 'agent_delegations', versions: 'agent_editions' } },
    },
    // Requested versus applied, written by the target machine's owner session.
    agent_status: {
      profile: 'IH', indexes: [['agent_id']], policy: { mode: 'container', read, insert: write },
      columns: {
        id: uuid, agent_id: reference,
        payload: { type: 'json', max_bytes: 4096, schema: statusSchema() },
      },
    },
    // Durable signed consent that one exact execution assignment runs without a
    // local enable. Distinct from edition review; execution checks unchanged.
    routine_trigger_consents: {
      profile: 'IH', indexes: [['decision_id']], policy: { mode: 'container', read: routineRead, insert: routineWrite },
      columns: {
        id: uuid, routine_id: reference, version_id: reference, decision_id: reference, binding_id: reference,
        payload_sha256: { type: 'text', max_len: 64, immutable: true },
        consent: { type: 'text', max_len: 128, enum: [TRIGGER_CONSENT], immutable: true },
        proof: { type: 'text', max_len: 8192, immutable: true },
      },
      signed_envelopes: [{
        event_column: 'proof', content_column: 'consent', kind: TRIGGER_CONSENT_KIND,
        tags: {
          workspace: { context: 'workspace_id' }, app: { context: 'app_npub' }, record: { context: 'record_id' },
          channel: { context: 'resource_id' }, routine: { column: 'routine_id' }, version: { column: 'version_id' },
          decision: { column: 'decision_id' }, binding: { column: 'binding_id' }, sha: { column: 'payload_sha256' },
        },
      }],
    },
  };
  return { app_slug, legacy_read_version, tables: { ...tables, ...additions },
    verbs: { ...verbs, [read]: 'channel.read', [write]: 'channel.write' } };
}

/** The numbered release reviewed for installation over exactly storage 6. */
export function agentsRelease(base) {
  return { version: 7, ...channelAgentsDeclaration(base) };
}
