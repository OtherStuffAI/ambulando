// Offline only. Deliberately absent from compile.js and all client registries.
import { checksum } from './grammar.js';
import { routinesTables } from './routines.js';

const storageFive = '088ba18c34087c594741212f2fc410a7da47decceb75d54f10b76b9ed7837abd';
const read = 'ambulando.routine_read';
const write = 'ambulando.routine_write';
const uuid = { type: 'uuid' };
const reference = { ...uuid, immutable: true };
const foreign = (column, table) => ({ columns: [column], table, references: ['id'], on_delete: 'restrict' });
const string = maxLength => ({ type: 'string', maxLength });
const list = items => ({ type: 'array', maxItems: 100, items });
const closed = properties => ({
  type: 'object', additionalProperties: false, required: Object.keys(properties), properties,
});

// The edition itself is the authority for review. Never resolve executable inputs
// through mutable draft rows, device settings or a writer-supplied digest.
function editionSchema(tables) {
  const identifier = { ...string(36), minLength: 36 };
  const permissions = list(string(128));
  return closed({
    routine_id: identifier, version_id: identifier, version_no: { type: 'integer', minimum: 1, maximum: 2147483647 },
    assigned_device_id: identifier, name: string(200), summary: string(4000),
    inputs_json: string(16384), outputs_json: string(16384), permissions,
    max_concurrent_runs: { type: 'integer', minimum: 1, maximum: 2147483647 },
    missed_schedule: { enum: tables.routines.columns.missed_schedule.enum, type: 'string' },
    steps: list(closed({
      step_key: string(64), title: string(200), depends_on: list(string(64)), permissions,
      kind: { type: 'string', enum: tables.routine_steps.columns.kind.enum },
      config_json: string(32768), function_source: string(32768),
    })),
    triggers: list(closed({
      trigger_key: string(64), kind: { type: 'string', enum: tables.routine_triggers.columns.kind.enum },
      config_json: string(8192),
    })),
  });
}

export function channelRoutinesDeclaration(base) {
  if (checksum(base) !== storageFive) throw new Error('Expected exact shipped Ambulando storage 5');
  const { app_slug, legacy_read_version, tables, verbs } = structuredClone(base);
  const additions = routinesTables();
  delete additions.routines.resource_key;
  delete additions.routines.columns.active_approval_id;
  delete additions.routines.foreign_keys;
  delete additions.routine_approvals;
  const protectedPolicy = approval => ({ mode: 'container', read, approval });
  additions.routine_editions = {
    profile: 'IH', indexes: [['id']], policy: { mode: 'container', read, insert: write },
    columns: { id: uuid, payload: { type: 'json', max_bytes: 65536, schema: editionSchema(additions) } },
  };
  additions.routine_assignments = {
    profile: 'MR', indexes: [['grantee_id']], columns: { id: uuid, grantee_id: reference },
    policy: protectedPolicy({ kind: 'grant', decisions: 'routine_decisions' }),
  };
  additions.routine_decisions = {
    profile: 'MR', indexes: [['version_id']], unique: [['version_id']],
    columns: {
      id: uuid, grant_id: reference, version_id: reference,
      payload_sha256: { type: 'text', max_len: 64, immutable: true },
    },
    foreign_keys: [foreign('grant_id', 'routine_assignments'), foreign('version_id', 'routine_editions')],
    policy: protectedPolicy({ kind: 'decision', grants: 'routine_assignments', versions: 'routine_editions' }),
  };
  const runs = additions.routine_runs;
  runs.foreign_keys = runs.foreign_keys.map(fk => fk.table === 'routine_approvals'
    ? foreign('approval_id', 'routine_decisions') : fk);
  return { app_slug, legacy_read_version, tables: { ...tables, ...structuredClone(additions) },
    verbs: { ...verbs, [read]: 'channel.read', [write]: 'channel.write' } };
}
