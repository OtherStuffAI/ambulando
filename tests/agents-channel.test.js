import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import { agentsRelease, channelAgentsDeclaration, STORAGE_SIX } from '../src/app-data/agents-channel.js';
import { admission, authorAuthority, consentEnables, consentEvent, currentStatus, expandsAccess, modelChoices, modelUsable, offeredBindings,
  ownerDelegates, payloadDigest, requestedEdition } from '../src/app-data/agents-contract.js';
import { channelRoutinesDeclaration } from '../src/app-data/routines-channel.js';
import { checksum } from '../src/app-data/grammar.js';
import five from './fixtures/routines-channel/shipped-5.json';
import six from './fixtures/routines-channel/shipped-6.json';
import release from './fixtures/agents-channel/release-7.json';
import vectors from './fixtures/agents-channel/vectors.json';

const ADDED = ['agent_editions', 'agent_grants', 'agent_machines', 'agent_status', 'routine_trigger_consents'];
const PERSONAL = ['agent_editions', 'agent_machines', 'agent_status', 'routine_trigger_consents'];
const id = n => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const edition = (over = {}) => ({
  schema: 'ambulando.agent-edition.v1', agent_id: id(1), revision_no: 1, kind: 'create', base_edition_id: '',
  home_workspace_id: id(2), machine_binding_id: id(3), name: 'Researcher', harness: 'claude_code',
  model_id: 'claude-opus-5-5', instructors: ['npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d'],
  internet: 'off', folders: [{ path: '/agents/researcher', mode: 'read_write' }],
  template: { ref: 'ambulando-agent', version: '1' }, ...over,
});
const OWNER = id(7);
const row = (n, payload, over = {}) => ({ id: id(n), owner_id: OWNER, revision_no: payload.revision_no,
  created_at: `2026-12-20T00:00:0${n}Z`, created_by_actor_id: OWNER, payload, ...over });

describe('Agents storage 7', () => {
  it('builds on the exact shipped storage 6, itself reproducible from storage 5', () => {
    expect(checksum({ version: 6, ...channelRoutinesDeclaration(five.manifest) })).toBe(STORAGE_SIX);
    expect(checksum(six.manifest)).toBe(STORAGE_SIX);
    expect(six.manifest_sha256).toBe(STORAGE_SIX);
    expect(six.install_from).toEqual([{ manifest_version: 5, manifest_sha256: five.manifest_sha256 }]);
    expect(() => channelAgentsDeclaration(five.manifest)).toThrow('storage 6');
    expect(() => channelAgentsDeclaration({ ...six.manifest, verbs: {} })).toThrow('storage 6');
  });

  it('matches the committed release fixture and only adds tables', () => {
    const original = structuredClone(six.manifest);
    const result = agentsRelease(six.manifest);
    expect(result).toEqual(release.manifest);
    expect(release.manifest_sha256).toBe(checksum(result));
    expect(release.install_from).toEqual([{ manifest_version: 6, manifest_sha256: STORAGE_SIX }]);
    expect(result.version).toBe(7);
    expect(result.legacy_read_version).toBe(original.legacy_read_version);
    for (const [name, table] of Object.entries(original.tables)) expect(result.tables[name]).toEqual(table);
    expect(Object.keys(result.tables).filter(n => !(n in original.tables)).sort()).toEqual(ADDED);
    expect(result.verbs).toEqual(original.verbs);
    result.tables.agent_editions.profile = 'changed';
    expect(six.manifest).toEqual(original);
  });

  it('keeps every agent record private to the owner and explicit grantees', () => {
    const { tables } = agentsRelease(six.manifest);
    expect(tables.agent_grants.policy).toEqual({ mode: 'owner_only' });
    expect(tables.agent_grants.columns.grantee_id).toEqual({ type: 'uuid', immutable: true });
    for (const name of PERSONAL) {
      const { policy, columns } = tables[name];
      expect(policy.mode).toBe('owner_or_grant');
      expect(policy.owner_column).toBe('owner_id');
      expect(columns.owner_id).toEqual({ type: 'uuid', immutable: true });
      expect(policy.grants.table).toBe('agent_grants');
      expect(policy.grants.read_column).toBe('can_read');
    }
    // Only the owner writes machine offers and status, so grantees cannot spoof them.
    expect(tables.agent_machines.policy.grants.write_column).toBeUndefined();
    expect(tables.agent_status.policy.grants.write_column).toBeUndefined();
    expect(tables.agent_editions.policy.grants.write_column).toBe('can_write');
    expect(tables.routine_trigger_consents.policy.grants.write_column).toBe('can_write');
    // Revisions are unique per owner and agent, so no other owner can occupy them.
    expect(tables.agent_editions.unique).toEqual([['owner_id', 'agent_id', 'revision_no']]);
    for (const name of ADDED) expect(tables[name].policy.read).toBeUndefined();
  });

  it('keeps editions portable and closed', () => {
    const { tables } = agentsRelease(six.manifest);
    const { agent_editions: editions, agent_status: status, agent_machines: machines } = tables;
    const ajv = new Ajv({ strict: true });
    const valid = ajv.compile(editions.columns.payload.schema);
    expect(valid(edition())).toBe(true);
    expect(valid(edition({ model_id: '' }))).toBe(true);
    for (const kind of ['adopt', 'backup', 'promote', 'edit']) expect(valid(edition({ kind }))).toBe(true);
    for (const extra of ['purpose', 'personality', 'agents_md', 'nsec', 'api_key', 'skills', 'harness_version', 'memory', 'files'])
      expect(valid(edition({ [extra]: 'x' }))).toBe(false);
    expect(valid(edition({ harness: 'autopilot' }))).toBe(false);
    expect(valid(edition({ internet: 'forever' }))).toBe(false);
    expect(valid(edition({ folders: [{ path: '/a', mode: 'admin' }] }))).toBe(false);
    expect(valid(edition({ template: { ref: 'other', version: '1' } }))).toBe(false);
    const { required, properties } = editions.columns.payload.schema;
    expect(required).toEqual(Object.keys(properties));
    expect(ajv.compile(status.columns.payload.schema)({
      schema: 'ambulando.agent-status.v1', agent_id: id(1), machine_binding_id: id(3), requested_edition_id: id(4),
      requested_revision_no: 2, applied_edition_id: id(5), applied_revision_no: 1, state: 'blocked',
      reason: 'owner_approval_required', agent_npub: '' })).toBe(true);
    const offer = ajv.compile(machines.columns.payload.schema);
    expect(offer({ schema: 'ambulando.agent-machine.v1', binding_id: id(3), label: 'Mac mini', offered: true,
      model_ids: vectors.model_usable.model_ids, models_reported_at: '2026-12-20T00:00:00.000Z' })).toBe(true);
    expect(offer({ schema: 'ambulando.agent-machine.v1', binding_id: id(3), label: 'Mac mini', offered: true,
      model_ids: [], models_reported_at: '', path: '/' })).toBe(false);
  });

  it('declares a server-verified consent envelope', () => {
    const { tables } = agentsRelease(six.manifest);
    const [rule] = tables.routine_trigger_consents.signed_envelopes;
    expect(rule.kind).toBe(33358);
    expect(Object.keys(rule.tags)).toEqual(['workspace', 'app', 'record', 'owner', 'channel', 'routine', 'version', 'decision', 'binding', 'sha']);
    for (const column of Object.values(tables.routine_trigger_consents.columns).slice(1)) expect(column.immutable).toBe(true);
  });
});

describe('Agents contract rules', () => {
  it('detects access expansion per the shared vectors', () => {
    for (const v of vectors.expands_access) expect([v.name, expandsAccess(v.applied, v.next)]).toEqual([v.name, v.expands]);
  });

  it('recognises only the owner and grants the owner issued', () => {
    const grants = [
      { grantee_id: 'r', created_by_actor_id: 'o', can_read: true, can_write: true, deleted_at: null },
      { grantee_id: 'v', created_by_actor_id: 'o', can_read: true, can_write: false, deleted_at: null },
      { grantee_id: 'x', created_by_actor_id: 'w', can_read: true, can_write: true, deleted_at: null },
      { grantee_id: 'y', created_by_actor_id: 'o', can_read: true, can_write: true, deleted_at: '2026-12-20T00:00:00Z' },
    ];
    const delegates = ownerDelegates(grants, 'o');
    expect([...delegates]).toEqual(['r']);
    expect(authorAuthority('o', 'o', delegates)).toBe('owner');
    expect(authorAuthority('r', 'o', delegates)).toBe('delegate');
    for (const other of ['v', 'x', 'y', 'z']) expect(authorAuthority(other, 'o', delegates)).toBe(null);
  });

  it('follows the linear revision chain in the owner scope only', () => {
    const root = row(1, edition());
    const a = row(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), model_id: 'a' }));
    const moved = row(3, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), machine_binding_id: id(9) }));
    const foreign = row(4, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2) }), { owner_id: id(8) });
    expect(requestedEdition([moved, a, root, foreign], OWNER, id(1))).toEqual({ edition: a, root, ignored: [id(3)] });
    expect(requestedEdition([a], OWNER, id(1)).edition).toBe(null);
    const stale = row(3, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(1) }));
    expect(requestedEdition([root, a, stale], OWNER, id(1)).edition).toBe(a);
    expect(payloadDigest(root.payload)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('adopts existing agents and promotes backups without a second create', () => {
    const adopt = row(1, edition({ kind: 'adopt' }));
    const edit = row(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1) }));
    const late = row(3, edition({ kind: 'create', revision_no: 3, base_edition_id: id(2) }));
    expect(requestedEdition([adopt, edit, late], OWNER, id(1))).toEqual({ edition: edit, root: adopt, ignored: [id(3)] });
    const backup = row(1, edition({ kind: 'backup' }));
    const refresh = row(2, edition({ kind: 'backup', revision_no: 2, base_edition_id: id(1) }));
    expect(requestedEdition([backup, refresh], OWNER, id(1)).edition).toBe(null);
    const promote = row(3, edition({ kind: 'promote', revision_no: 3, base_edition_id: '' }));
    const after = row(4, edition({ kind: 'edit', revision_no: 4, base_edition_id: id(3) }));
    const backupAfter = row(5, edition({ kind: 'backup', revision_no: 5, base_edition_id: id(4) }));
    expect(requestedEdition([backup, refresh, promote, after, backupAfter], OWNER, id(1)))
      .toEqual({ edition: after, root: promote, ignored: [id(5)] });
  });

  it('admits each kind only with the authority it needs', () => {
    const offered = new Set([id(3)]);
    const applied = edition();
    const check = (over, authority, extra = {}) => admission({ edition: { payload: edition(over) }, authority,
      offeredBindings: offered, knownLocalAgent: false, applied, ...extra });
    expect(check({}, null)).toBe('unauthorised');
    expect(check({}, 'delegate')).toBe(null);
    expect(check({ machine_binding_id: id(9) }, 'delegate')).toBe('binding_not_offered');
    expect(check({ machine_binding_id: id(9) }, 'owner')).toBe(null);
    expect(check({ kind: 'adopt' }, 'delegate', { knownLocalAgent: true })).toBe('owner_required');
    expect(check({ kind: 'adopt' }, 'owner')).toBe('unknown_local_agent');
    expect(check({ kind: 'adopt' }, 'owner', { knownLocalAgent: true })).toBe(null);
    expect(check({ kind: 'promote' }, 'delegate')).toBe('owner_required');
    expect(check({ kind: 'backup' }, 'owner')).toBe('not_applicable');
    expect(check({ kind: 'edit', internet: 'always' }, 'delegate')).toBe('owner_approval_required');
    expect(check({ kind: 'edit', instructors: [...applied.instructors, applied.instructors[0].replace('vq', 'vr')] }, 'delegate'))
      .toBe('owner_approval_required');
    expect(check({ kind: 'edit', internet: 'always' }, 'owner')).toBe(null);
    expect(check({ kind: 'edit', model_id: 'other', folders: [] }, 'delegate')).toBe(null);
  });

  it('uses only reported models and never falls back', () => {
    const { model_ids, cases, choices } = vectors.model_usable;
    for (const c of cases) expect([c, modelUsable(model_ids, c.harness, c.model_id)]).toEqual([c, c.usable]);
    for (const [harness, expected] of Object.entries(choices)) expect(modelChoices(model_ids, harness)).toEqual(expected);
  });

  it('shows only owner offers and owner status', () => {
    const offer = (n, over, payload = {}) => ({ id: id(n), owner_id: OWNER, binding_id: id(3), created_by_actor_id: OWNER,
      created_at: `2026-12-20T00:00:0${n}Z`, deleted_at: null, ...over,
      payload: { binding_id: id(3), offered: true, ...payload } });
    expect([...offeredBindings([offer(1)], OWNER)]).toEqual([id(3)]);
    expect([...offeredBindings([offer(1), offer(2, {}, { offered: false })], OWNER)]).toEqual([]);
    expect([...offeredBindings([offer(1, { owner_id: id(8), created_by_actor_id: id(8) })], OWNER)]).toEqual([]);
    expect([...offeredBindings([offer(1, {}, { binding_id: id(4) })], OWNER)]).toEqual([]);
    const status = (n, over) => ({ id: id(n), owner_id: OWNER, agent_id: id(1), created_by_actor_id: OWNER,
      created_at: `2026-12-20T00:00:0${n}Z`, payload: { agent_id: id(1) }, ...over });
    const real = status(1);
    expect(currentStatus([real, status(2, { owner_id: id(8), created_by_actor_id: id(8) })], OWNER, id(1))).toBe(real);
    expect(currentStatus([real, status(3)], OWNER, id(1)).id).toBe(id(3));
  });

  it('builds the exact consent event and enables only a reviewed, pinned assignment', () => {
    expect(consentEvent(vectors.consent_event.input)).toEqual(vectors.consent_event.event);
    const pins = { channel_id: id(6), routine_id: id(1), version_id: id(2), decision_id: id(3), binding_id: id(4), payload_sha256: 'f'.repeat(64) };
    const consent = { ...pins, owner_id: OWNER, consent: 'ambulando.routine-trigger-consent.v1' };
    const assignment = { ...pins, reviewed: true };
    expect(consentEnables(consent, assignment, 'owner', OWNER)).toBe(true);
    expect(consentEnables(consent, assignment, null, OWNER)).toBe(false);
    expect(consentEnables(consent, { ...assignment, reviewed: false }, 'owner', OWNER)).toBe(false);
    expect(consentEnables({ ...consent, owner_id: id(8) }, assignment, 'owner', OWNER)).toBe(false);
    for (const key of Object.keys(pins)) expect(consentEnables(consent, { ...assignment, [key]: 'other' }, 'delegate', OWNER)).toBe(false);
  });
});
