import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import { agentsRelease, channelAgentsDeclaration, STORAGE_SIX } from '../src/app-data/agents-channel.js';
import { admission, authorAuthority, consentEnables, consentEvent, currentStatus, expandsAccess, modelChoices, modelUsable, offeredBindings,
  dedupeConsents, nextEdition, ownerDelegates, routineConsentDelegates, payloadDigest, requestedEdition, settingsProblem } from '../src/app-data/agents-contract.js';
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
const DELEGATE = id(6);
const row = (n, payload, over = {}) => ({ id: id(n), owner_id: OWNER,
  created_at: `2026-12-20T00:00:0${n}Z`, created_by_actor_id: OWNER, payload, ...over });
const live = new Set([DELEGATE]);
const authority = e => authorAuthority(e.created_by_actor_id, OWNER, live);
const walk = (editions, appliedEditionId = '', who = authority) =>
  requestedEdition(editions, OWNER, id(1), { authority: who, appliedEditionId });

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
    // No uniqueness on untrusted writes: nothing can reserve a revision.
    for (const name of ADDED) expect(tables[name].unique).toBeUndefined();
    expect(Object.keys(tables.agent_editions.columns)).toEqual(['id', 'owner_id', 'agent_id', 'payload']);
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

  it('canonicalises folders and validates instructors per the shared access rules', () => {
    expect(vectors.access_rules.length).toBe(15);
    for (const v of vectors.access_rules) {
      const settings = s => ({ name: 'x', model_id: '', ...s });
      expect(settingsProblem(settings(v.applied))).toBeNull();
      const outcome = settingsProblem(settings(v.next)) ? 'invalid' : expandsAccess(v.applied, v.next);
      expect([v.name, outcome]).toEqual([v.name, v.expected]);
    }
  });

  it('selects the valid chain and next revision per the shared selection vectors', () => {
    const valid = new Ajv({ strict: true }).compile(agentsRelease(six.manifest).tables.agent_editions.columns.payload.schema);
    expect(vectors.selection.map(v => v.name)).toEqual(expect.arrayContaining(
      ['max-int untrusted', 'revoke after applied', 'stale sibling', 'stale base', 'foreign and invalid rows']));
    for (const v of vectors.selection) {
      for (const e of v.editions) expect([v.name, e.id, valid(e.payload)]).toEqual([v.name, e.id, true]);
      const delegates = new Set(v.delegates);
      const result = requestedEdition(v.editions, v.owner_id, v.agent_id,
        { authority: e => authorAuthority(e.created_by_actor_id, v.owner_id, delegates), appliedEditionId: v.applied_edition_id });
      expect([v.name, {
        edition: result.edition?.id ?? '', path: result.path, rejected: result.rejected, conflicts: result.conflicts,
        ignored: result.ignored, baseline: result.baseline?.id ?? '', next: nextEdition(result),
      }]).toEqual([v.name, v.expected]);
    }
  });

  it('shows only the owner-written status per the shared forged-status vectors', () => {
    for (const v of vectors.status_selection)
      expect([v.name, currentStatus(v.rows, v.owner_id, v.agent_id)?.id ?? '']).toEqual([v.name, v.expected]);
  });

  it('requires the verified current workspace Chief of Staff for delegated edits', () => {
    const scope = { workspaceId: 'w', ownerNpub: 'owner', appNpub: 'app', currentVersionId: 'v2',
      members: new Map([['r', { kind: 'agent', npub: 'agent' }], ['s', { kind: 'human', npub: 'human' }]]) };
    const payload = { schema: 'ambulando.chief_of_staff.assignment', schema_version: 1, workspace_id: 'w',
      workspace_owner_npub: 'owner', app_npub: 'app', assigned_actor_id: 'r', assigned_npub: 'agent', assignment_revision: 2 };
    const head = { payload, verified: true, versionId: 'v2' };
    const resolve = value => ownerDelegates(value, scope);
    expect([...resolve(head)]).toEqual(['r']);
    expect(authorAuthority('o', 'o', resolve(null))).toBe('owner');
    expect(resolve([{ created_by_actor_id: 'o', grantee_id: 'r', can_read: true, can_write: true }]).size).toBe(0);
    for (const patch of [{ workspace_id: 'foreign' }, { workspace_owner_npub: 'other' }, { app_npub: 'other' },
      { assigned_actor_id: 'left' }, { assigned_npub: 'other' }, { assigned_actor_id: null },
      { assigned_actor_id: 's', assigned_npub: 'human' }, { assignment_revision: 0 }]) {
      expect(resolve({ ...head, payload: { ...payload, ...patch } }).size).toBe(0);
    }
    for (const patch of [{ verified: false }, { versionId: 'v1' }, { revoked_at: 'now' }, { deleted_at: 'now' }])
      expect(resolve({ ...head, ...patch }).size).toBe(0);
    expect(ownerDelegates(head, { ...scope, members: undefined }).size).toBe(0);
  });

  it('keeps routine consent grants independent of agent editing', () => {
    const grants = [
      { grantee_id: 'r', created_by_actor_id: 'o', can_read: true, can_write: true, deleted_at: null },
      { grantee_id: 'v', created_by_actor_id: 'o', can_read: true, can_write: false, deleted_at: null },
      { grantee_id: 'x', created_by_actor_id: 'w', can_read: true, can_write: true, deleted_at: null },
      { grantee_id: 'y', created_by_actor_id: 'o', can_read: true, can_write: true, deleted_at: '2026-12-20T00:00:00Z' },
    ];
    const members = new Set(['o', 'r', 'v', 'x', 'y']);
    const delegates = routineConsentDelegates(grants, 'o', members);
    expect([...delegates]).toEqual(['r']);
    // Membership is mandatory: no member set, no delegates (fail closed).
    expect(() => routineConsentDelegates(grants, 'o')).toThrow(/member/);
    expect(() => routineConsentDelegates(grants, 'o', ['o', 'r'])).toThrow(/member/);
    // A grantee who left the workspace is no longer a delegate.
    expect(routineConsentDelegates(grants, 'o', new Set(['o'])).size).toBe(0);
    expect([...routineConsentDelegates(grants, 'o', new Set(['o', 'r']))]).toEqual(['r']);
    expect(authorAuthority('o', 'o', delegates)).toBe('owner');
    expect(authorAuthority('r', 'o', delegates)).toBe('delegate');
    for (const other of ['v', 'x', 'y', 'z']) expect(authorAuthority(other, 'o', delegates)).toBe(null);
  });

  it('follows authoritative bases in the owner scope only', () => {
    const root = row(1, edition());
    const a = row(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), model_id: 'a' }));
    const moved = row(3, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), machine_binding_id: id(9) }));
    const foreign = row(4, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2) }), { owner_id: id(8) });
    const result = walk([moved, a, root, foreign]);
    expect([result.edition, result.root, result.ignored]).toEqual([a, root, [id(3)]]);
    expect(walk([a]).edition).toBe(null);
    const stale = row(3, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(1) }));
    expect(walk([root, a, stale]).edition).toBe(a);
    const orphan = row(4, edition({ kind: 'edit', revision_no: 1, base_edition_id: '' }), { created_by_actor_id: OWNER });
    expect(walk([root, orphan]).edition).toBe(root);
    expect(payloadDigest(root.payload)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('lets nothing reserve a revision, including the maximum integer', () => {
    const root = row(1, edition());
    const squat = [2, 3, 2147483647].map((revision_no, i) => row(5 + i, edition({ kind: 'edit', revision_no, base_edition_id: id(1),
      internet: 'always' }), { created_by_actor_id: DELEGATE }));
    const ownerEdit = row(9, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), name: 'Owner' }));
    // The delegate's earlier revision 2 loses to the owner's later sibling; wrong numbers are ignored.
    const result = walk([root, ...squat, ownerEdit]);
    expect(result.edition).toBe(ownerEdit);
    expect(result.conflicts).toEqual([{ id: id(5), base_edition_id: id(1), winner_id: id(9) }]);
    expect(result.ignored.sort()).toEqual([id(6), id(7)].sort());
    expect(nextEdition(result)).toEqual({ base_edition_id: id(9), revision_no: 3 });
    // Rows a revoked or foreign author left behind reserve nothing either.
    const revoked = e => (e.created_by_actor_id === OWNER ? 'owner' : null);
    const next = row(8, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(9) }));
    expect(walk([root, ...squat, ownerEdit, next], '', revoked).edition).toBe(next);
  });

  it('keeps the applied revision after revocation and rejects pending edits', () => {
    const root = row(1, edition());
    const appliedEdit = row(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), model_id: 'm' }), { created_by_actor_id: DELEGATE });
    const pending = row(3, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), model_id: 'p' }), { created_by_actor_id: DELEGATE });
    const revoked = e => (e.created_by_actor_id === OWNER ? 'owner' : null);
    const result = walk([root, appliedEdit, pending], id(2), revoked);
    expect([result.edition, result.baseline, result.rejected]).toEqual([appliedEdit, appliedEdit, [id(3)]]);
    // Without the applied anchor the revoked author's edits are rejected, never applied.
    expect(walk([root, appliedEdit, pending], '', revoked)).toMatchObject({ edition: root, rejected: [id(2)] });
    // The owner continues from the applied revision.
    const owner = row(4, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), model_id: 'o' }));
    expect(walk([root, appliedEdit, pending, owner], id(2), revoked).edition).toBe(owner);
    // Applied history beats a later owner sibling, so nothing rolls back.
    const sibling = row(5, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1) }));
    expect(walk([root, appliedEdit, sibling], id(2), revoked).path).toEqual([id(1), id(2)]);
  });

  it('measures delegated widening from the last owner-authorised settings', () => {
    const root = row(1, edition({ internet: 'off' }));
    const widen = row(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), internet: 'always' }), { created_by_actor_id: DELEGATE });
    let result = walk([root, widen], id(1));
    expect(result.baseline).toBe(root);
    expect(admission({ edition: result.edition, authority: 'delegate', offeredBindings: new Set(), baseline: result.baseline.payload }))
      .toBe('owner_approval_required');
    const narrow = row(3, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), internet: 'off', model_id: 'x' }), { created_by_actor_id: DELEGATE });
    result = walk([root, widen, narrow], id(1));
    expect(admission({ edition: result.edition, authority: 'delegate', offeredBindings: new Set(), baseline: result.baseline.payload })).toBe(null);
    const ownerOk = row(4, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), internet: 'always' }));
    const keep = row(5, edition({ kind: 'edit', revision_no: 4, base_edition_id: id(4), internet: 'always', model_id: 'y' }), { created_by_actor_id: DELEGATE });
    result = walk([root, widen, ownerOk, keep], id(1));
    expect([result.edition, result.baseline]).toEqual([keep, ownerOk]);
    expect(admission({ edition: keep, authority: 'delegate', offeredBindings: new Set(), baseline: ownerOk.payload })).toBe(null);
  });

  it('adopts existing agents and promotes backups without a second create', () => {
    const adopt = row(1, edition({ kind: 'adopt' }));
    const edit = row(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1) }));
    const late = row(3, edition({ kind: 'create', revision_no: 3, base_edition_id: id(2) }));
    expect(walk([adopt, edit, late])).toMatchObject({ edition: edit, root: adopt, ignored: [id(3)] });
    const delegated = row(4, edition({ kind: 'adopt' }), { created_by_actor_id: DELEGATE });
    expect(walk([delegated]).rejected).toEqual([id(4)]);
    const backup = row(1, edition({ kind: 'backup' }));
    const refresh = row(2, edition({ kind: 'backup', revision_no: 2, base_edition_id: id(1) }));
    expect(walk([backup, refresh]).edition).toBe(null);
    const promote = row(3, edition({ kind: 'promote', revision_no: 3, base_edition_id: id(2) }));
    const after = row(4, edition({ kind: 'edit', revision_no: 4, base_edition_id: id(3) }));
    const backupAfter = row(5, edition({ kind: 'backup', revision_no: 5, base_edition_id: id(4) }));
    expect(walk([backup, refresh, promote, after, backupAfter])).toMatchObject({ edition: after, root: promote, ignored: [id(5)] });
    const fresh = row(6, edition({ kind: 'promote', revision_no: 1, base_edition_id: '' }));
    expect(walk([backup, refresh, fresh]).edition).toBe(fresh);
  });

  it('admits each kind only with the authority it needs', () => {
    const offered = new Set([id(3)]);
    const baseline = edition();
    const check = (over, who, extra = {}) => admission({ edition: { payload: edition(over) }, authority: who,
      offeredBindings: offered, knownLocalAgent: false, baseline, ...extra });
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
    expect(check({ kind: 'edit', folders: [...baseline.folders, { path: '/new', mode: 'read_only' }] }, 'delegate')).toBe('owner_approval_required');
    expect(check({ kind: 'edit', folders: [{ path: '/agents/researcher', mode: 'read_only' }] }, 'delegate')).toBe(null);
    expect(check({ kind: 'edit', instructors: [...baseline.instructors, baseline.instructors[0].replace('vq', 'vr')] }, 'delegate'))
      .toBe('owner_approval_required');
    expect(check({ kind: 'edit' }, 'delegate', { baseline: null })).toBe('owner_approval_required');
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

  it('builds the exact consent event and enables only a current assignment of a reviewed edition', () => {
    expect(consentEvent(vectors.consent_event.input)).toEqual(vectors.consent_event.event);
    const pins = { channel_id: id(6), routine_id: id(1), version_id: id(2), decision_id: id(3), binding_id: id(4), payload_sha256: 'f'.repeat(64) };
    const consent = { ...pins, owner_id: OWNER, created_by_actor_id: DELEGATE, consent: 'ambulando.routine-trigger-consent.v1' };
    const assignment = { ...pins, current: true, edition_author_actor_id: OWNER };
    expect(consentEnables(consent, assignment, 'delegate', OWNER)).toBe(true);
    expect(consentEnables(consent, assignment, null, OWNER)).toBe(false);
    // No assignment yet, or no longer the current one: consent never creates or revives one.
    expect(consentEnables(consent, { ...assignment, current: false }, 'delegate', OWNER)).toBe(false);
    expect(consentEnables({ ...consent, owner_id: id(8) }, assignment, 'delegate', OWNER)).toBe(false);
    for (const key of Object.keys(pins)) expect(consentEnables(consent, { ...assignment, [key]: 'other' }, 'delegate', OWNER)).toBe(false);
    // No self-approval: a delegate cannot activate an edition it wrote; the owner's own consent equals a local enable.
    expect(consentEnables(consent, { ...assignment, edition_author_actor_id: DELEGATE }, 'delegate', OWNER)).toBe(false);
    expect(consentEnables({ ...consent, created_by_actor_id: OWNER }, assignment, 'owner', OWNER)).toBe(true);
  });

  it('deduplicates equal consents by author and exact pins', () => {
    const base = { owner_id: OWNER, created_by_actor_id: DELEGATE, channel_id: id(6), routine_id: id(1), version_id: id(2),
      decision_id: id(3), binding_id: id(4), payload_sha256: 'f'.repeat(64) };
    const at = (n, over = {}) => ({ ...base, id: id(n), created_at: `2026-12-20T00:00:0${n}Z`, ...over });
    const kept = dedupeConsents([at(3), at(1), at(2, { decision_id: id(9) }), at(4, { created_by_actor_id: OWNER })]);
    expect(kept.map(c => c.id)).toEqual([id(1), id(2), id(4)]);
  });

  it('counts only current workspace members as delegates per the shared vectors', () => {
    expect(vectors.delegates.map(v => v.name)).toEqual(expect.arrayContaining(['removed member keeps no active grant', 'member set missing']));
    for (const v of vectors.delegates) {
      const run = () => [...routineConsentDelegates(v.grants, v.owner_id, v.members === null ? undefined : new Set(v.members))].sort();
      if (v.expected === 'error') expect(run, v.name).toThrow(/member/);
      else expect([v.name, run()]).toEqual([v.name, [...v.expected].sort()]);
    }
  });

  it('deduplicates consents by exact assignment per the shared vectors', () => {
    expect(vectors.consent_dedup.length).toBe(10);
    for (const v of vectors.consent_dedup) expect([v.name, dedupeConsents(v.consents).map(c => c.id)]).toEqual([v.name, v.expected]);
  });
});
