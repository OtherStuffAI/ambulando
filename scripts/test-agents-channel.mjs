// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Installs the shipped storages 1-6 and the Agents storage 7 on a disposable
// cluster through the real App Data service layer (below HTTP authentication).
// Usage: NSTACK_TOWER_REPO=<tower checkout> bun --no-env-file scripts/test-agents-channel.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID as id, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { consentEvent } from '../src/app-data/agents-contract.js';
import { checksum } from '../src/app-data/grammar.js';
import inbox from '../tests/fixtures/routines-channel/shipped-3.json' with { type: 'json' };
import chief from '../tests/fixtures/routines-channel/shipped-4.json' with { type: 'json' };
import five from '../tests/fixtures/routines-channel/shipped-5.json' with { type: 'json' };
import six from '../tests/fixtures/routines-channel/shipped-6.json' with { type: 'json' };
import seven from '../tests/fixtures/agents-channel/release-7.json' with { type: 'json' };
import first from '../src/app-data/generated/ambulando-app-data.release.v5.2.json' with { type: 'json' };
import second from '../src/app-data/generated/ambulando-app-data.release.v5.3.json' with { type: 'json' };

const root = resolve(process.env.NSTACK_TOWER_REPO);
const tower = path => import(resolve(root, path));
const { default: postgres } = await tower('node_modules/postgres/src/index.js');
Object.assign(process.env, {
  ADMIN_NPUB: nip19.npubEncode(randomBytes(32).toString('hex')),
  SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1', STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1',
  STORAGE_S3_ACCESS_KEY: 'fixture', STORAGE_S3_SECRET_KEY: 'fixture', DB_USER: 'fixture', DB_PASSWORD: 'fixture', GRAPH_ENABLED: 'false',
});
const { ensureRuntimeSchema } = await tower('src/schema/ensure-runtime-schema.ts');
const { closeAppData } = await tower('src/app-data/connections.ts');
const service = await tower('src/app-data/service.ts');
const { digest } = await tower('src/app-data/manifest.ts');
const { requireReadPair } = await tower('src/app-data/read-profile.ts');
const { supportsDeviceProfile, executionSubject } = await tower('src/apps/execution-profiles.ts');

mkdirSync('tmp/docs/handoffs', { recursive: true });
const directory = mkdtempSync(resolve('tmp/docs/handoffs/agents-channel-'));
const port = 50000 + Math.floor(Math.random() * 10000);
const password = randomBytes(24).toString('hex');
const admin = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
const control = (...args) => execFileSync('pg_ctl', ['-D', directory + '/data', '-w', ...args], { stdio: 'inherit' });
let running = false;
try {
  const pwfile = directory + '/fixture-password';
  writeFileSync(pwfile, password + '\n', { mode: 0o600 });
  execFileSync('initdb', ['-D', directory + '/data', '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', pwfile, '--locale=C', '-E', 'UTF8']);
  control('-o', '-p ' + port + " -h 127.0.0.1 -k ''", '-l', directory + '/postgres.log', 'start');
  running = true;
  await fixture();
} finally {
  if (running) control('stop', '-m', 'fast');
  rmSync(directory, { recursive: true });
}

async function fixture() {
  const url = admin.replace(/postgres$/, 'agents');
  execFileSync('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', 'agents'], { env: { ...process.env, PGPASSWORD: password } });
  const sql = postgres(url, { max: 8, onnotice() {} });
  try {
    const { splitSqlStatements } = await tower('src/schema/sql-statements.ts');
    const schema = file => Bun.file(resolve(root, 'src/schema', file)).text();
    for (const stmt of splitSqlStatements(await schema('001_init.sql'))) await sql.unsafe(stmt);
    await sql.unsafe(await schema('app-db-native-v1.sql'));
    await ensureRuntimeSchema(sql);
    execFileSync('bun', ['--no-env-file', 'scripts/app-data-install.ts'], { cwd: root, env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url } });
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD '${password}'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD '${password}'`);
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = url.replace('//postgres:', '//nstack_app_owner:');
    process.env.NSTACK_APP_DATA_RUNTIME_URL = url.replace('//postgres:', '//nstack_app_runtime:');
    await exercise(sql);
  } finally {
    await closeAppData();
    await sql.end();
  }
}

async function exercise(sql) {
  const actors = {}, secrets = {};
  for (const label of ['owner', 'delegate', 'writer', 'reader', 'service', 'app', 'routing', 'tower']) {
    secrets[label] = generateSecretKey();
    const key = nip19.npubEncode(getPublicKey(secrets[label]));
    const kind = label === 'delegate' ? 'agent' : 'human';
    [actors[label]] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${key},${kind}) RETURNING id,npub`;
  }
  const key = label => actors[label].npub;
  const app = key('app');
  const owner = actors.owner.id;
  const [ws] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${key('tower')},${key('service')},${key('owner')},${key('routing')},'Agents fixture',${owner}) RETURNING id`;
  for (const role of ['owner', 'delegate', 'writer', 'reader'])
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id)
      VALUES(${ws.id},${actors[role].id},'member',${owner}) ON CONFLICT DO NOTHING`;
  await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${key('owner')},${app},'fixture',${key('owner')})`;
  const [scope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${ws.id},'Test','project',${owner}) RETURNING id`;
  const channels = [];
  for (const name of ['Agents', 'Other'])
    channels.push((await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${ws.id},${scope.id},${name},'channel',${owner}) RETURNING id`)[0]);
  const [channel, other] = channels;
  await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
    VALUES(${ws.id},'actor',${owner},'workspace','workspace.manage',${owner})`;
  for (const c of channels)
    for (const [role, permission] of [['owner', 'channel.grants.manage'], ['owner', 'channel.write'], ['delegate', 'channel.write'], ['writer', 'channel.write'],
      ...['owner', 'delegate', 'writer', 'reader'].map(r => [r, 'channel.read'])])
      await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
        VALUES(${ws.id},'actor',${actors[role].id},'channel',${c.id},${permission},${owner})`;
  const workspace = ws.id;
  const ctx = (role, readVersion) => ({ actor: key(role), workspace, app, readVersion });
  const manager = ctx('owner');
  await service.registration(manager);
  const pin = item => ({ version: item.manifest.version, sha256: item.checksum ?? item.manifest_sha256 });
  for (const item of [first, second, inbox, chief, five, six]) {
    const { version, sha256 } = pin(item);
    assert.equal(digest(item.manifest), sha256);
    await service.stage(manager, { manifest: item.manifest, expected_manifest_version: version - 1 });
    await service.approve(manager, { manifest_version: version, manifest_sha256: sha256 });
  }

  // A v6 routine edition written before the successor stays readable and unchanged.
  const v6 = role => ctx(role, 6);
  const routineEdition = id();
  const proposal = { routine_id: id(), version_id: routineEdition, version_no: 1, assigned_device_id: id(),
    name: 'Briefing', summary: 's', inputs_json: '[]', outputs_json: '[]', permissions: [], max_concurrent_runs: 1,
    missed_schedule: 'catch_up_once', steps: [], triggers: [{ trigger_key: 'morning', kind: 'schedule', config_json: '{}' }] };
  await service.mutate(v6('writer'), 'routine_editions', routineEdition,
    { client_mutation_id: id(), expected_row_version: '0', container_id: channel.id, data: { payload: proposal } }, 'insert');
  const before = await service.read(v6('writer'), 'routine_editions', routineEdition);

  // Successor: exact digest, additive over exactly 6, and Tower accepts both device profiles.
  assert.equal(digest(seven.manifest), seven.manifest_sha256);
  assert.equal(checksum(seven.manifest), seven.manifest_sha256);
  assert.ok(supportsDeviceProfile('ambulando', 6, six.manifest_sha256));
  assert.ok(supportsDeviceProfile('ambulando', 7, seven.manifest_sha256));
  assert.ok(!supportsDeviceProfile('ambulando', 7, six.manifest_sha256));
  const subject = (v, sha) => { const { eligible, ...rest } = executionSubject('ambulando', v, sha, 'routine_decisions');
    return { ...rest, eligible: ['active', 'paused', 'archived'].flatMap(state => ['assign', 'claim', 'complete'].map(a => eligible({ state }, a))) }; };
  assert.deepEqual(subject(7, seven.manifest_sha256), subject(6, six.manifest_sha256));
  assert.equal(executionSubject('ambulando', 7, six.manifest_sha256, 'routine_decisions'), undefined);
  await service.stage(manager, { manifest: seven.manifest, expected_manifest_version: 6 });
  await assert.rejects(service.approve(manager, { manifest_version: 7 }), /manifest_digest_mismatch/);
  await service.approve(manager, { manifest_version: 7, manifest_sha256: seven.manifest_sha256 });
  for (const header of [6, 7]) requireReadPair(await service.capabilities(ctx('writer', header)), 'ambulando',
    header === 6 ? pin(six) : pin(seven), pin(seven));
  assert.deepEqual((await service.read(v6('writer'), 'routine_editions', routineEdition)).row, before.row);
  await assert.rejects(service.read(v6('owner'), 'agent_editions', id()), /unavailable|unknown_table|not_found/);
  console.log('Storage 7 installed over 6; v6 profile and routine rows unchanged');

  const as = role => ctx(role, 7);
  const insert = (role, table, rowKey, data, c = channel.id) => service.mutate(as(role), table, rowKey,
    { client_mutation_id: id(), expected_row_version: '0', container_id: c, data }, 'insert');
  const payload = (over = {}) => ({ schema: 'ambulando.agent-edition.v1', agent_id: agentId, revision_no: 1, kind: 'create',
    base_edition_id: '', home_workspace_id: workspace, machine_binding_id: binding, name: 'Researcher', harness: 'claude_code',
    model_id: 'claude-opus-5-5', instructors: [key('owner')], internet: 'off', folders: [], template: { ref: 'ambulando-agent', version: '1' }, ...over });
  const agentId = id(), binding = id();

  // Editions: immutable, closed, channel-write only.
  const created = id();
  await insert('owner', 'agent_editions', created, { payload: payload() });
  await assert.rejects(insert('reader', 'agent_editions', id(), { payload: payload() }), /unavailable/);
  for (const bad of [{ purpose: 'x' }, { nsec: 'x' }, { harness: 'autopilot' }, { internet: 'forever' }])
    await assert.rejects(insert('owner', 'agent_editions', id(), { payload: payload(bad) }), /bad_json|invalid/);
  await assert.rejects(service.mutate(as('owner'), 'agent_editions', created,
    { client_mutation_id: id(), expected_row_version: '1', data: { payload: payload({ name: 'x' }) } }, 'update'), /unavailable/);

  // Explicit delegation: only a channel.grants.manage holder, never self, channel-scoped and revocable.
  const delegation = id();
  await assert.rejects(insert('writer', 'agent_delegations', id(), { grantee_id: actors.delegate.id }), /unavailable/);
  await assert.rejects(insert('delegate', 'agent_delegations', id(), { grantee_id: actors.delegate.id }), /unavailable/);
  await assert.rejects(insert('owner', 'agent_delegations', id(), { grantee_id: owner }), /self_grant/);
  await insert('owner', 'agent_delegations', delegation, { grantee_id: actors.delegate.id });
  await assert.rejects(insert('owner', 'agent_delegations', id(), { grantee_id: actors.delegate.id }), /active_grant_exists/);
  const live = await service.read(as('reader'), 'agent_delegations', delegation);
  assert.equal(live.row.grantee_id, actors.delegate.id);
  await assert.rejects(service.read(as('reader'), 'routine_assignments', delegation), /unavailable/);
  const edit = id();
  await insert('delegate', 'agent_editions', edit, { payload: payload({ kind: 'edit', revision_no: 2, base_edition_id: created, model_id: 'claude-sonnet-5-5' }) });
  assert.equal((await service.read(as('reader'), 'agent_editions', edit)).row.created_by_actor_id, actors.delegate.id);

  // Status rows: owner session writes; bounded closed payload.
  const status = { schema: 'ambulando.agent-status.v1', agent_id: agentId, machine_binding_id: binding, requested_edition_id: edit,
    requested_revision_no: 2, applied_edition_id: created, applied_revision_no: 1, state: 'applied', reason: '', agent_npub: key('delegate') };
  await insert('owner', 'agent_status', id(), { agent_id: agentId, payload: status });
  await assert.rejects(insert('owner', 'agent_status', id(), { agent_id: agentId, payload: { ...status, state: 'running' } }), /bad_json|invalid/);

  // Trigger consent: the server verifies the author's signature over exact pins.
  const consentRow = (signer, over = {}, signed = {}) => {
    const rowId = id();
    const pins = { routine_id: proposal.routine_id, version_id: routineEdition, decision_id: id(), binding_id: proposal.assigned_device_id,
      payload_sha256: digest(proposal), ...over };
    const template = consentEvent({ workspaceId: workspace, appNpub: app, recordId: rowId, channelId: channel.id,
      routineId: pins.routine_id, versionId: pins.version_id, decisionId: pins.decision_id, bindingId: pins.binding_id,
      payloadSha256: pins.payload_sha256, ...signed });
    const proof = JSON.stringify(finalizeEvent({ ...template, created_at: Math.floor(Date.now() / 1000) }, secrets[signer]));
    return { rowId, data: { ...pins, consent: template.content, proof } };
  };
  for (const signer of ['owner', 'delegate']) {
    const { rowId, data } = consentRow(signer);
    await insert(signer, 'routine_trigger_consents', rowId, data);
    const row = (await service.read(as('reader'), 'routine_trigger_consents', rowId)).row;
    assert.equal(row.created_by_actor_id, actors[signer].id);
  }
  { // Signed by someone else than the NIP-98 author.
    const { rowId, data } = consentRow('owner');
    await assert.rejects(insert('delegate', 'routine_trigger_consents', rowId, data), /invalid_signed_envelope/);
  }
  for (const signed of [{ decisionId: id() }, { channelId: other.id }, { payloadSha256: 'f'.repeat(64) }, { workspaceId: id() }]) {
    const { rowId, data } = consentRow('owner', {}, signed);
    await assert.rejects(insert('owner', 'routine_trigger_consents', rowId, data), /signed_envelope_binding_mismatch/);
  }
  { // Another row key than the one signed.
    const { data } = consentRow('owner');
    await assert.rejects(insert('owner', 'routine_trigger_consents', id(), data), /signed_envelope_binding_mismatch/);
  }
  { // Wrong consent text.
    const { rowId, data } = consentRow('owner');
    await assert.rejects(insert('owner', 'routine_trigger_consents', rowId, { ...data, consent: 'enable' }), /bad_text|invalid/);
  }
  { // Read-only members cannot record consent.
    const { rowId, data } = consentRow('reader');
    await assert.rejects(insert('reader', 'routine_trigger_consents', rowId, data), /unavailable/);
  }

  // Consent replaces only the local activation step. It is not edition review:
  // no decision exists, and a consenting delegate (or the owner) cannot record a
  // routine decision without a live routine_assignments grant.
  const decisions = await service.query(as('owner'), 'routine_decisions',
    { where: [{ column: 'version_id', op: 'eq', value: routineEdition }], order: [{ column: 'version_id', direction: 'asc' }] });
  assert.equal(decisions.rows.length, 0);
  for (const role of ['owner', 'delegate'])
    await assert.rejects(insert(role, 'routine_decisions', id(),
      { grant_id: id(), version_id: routineEdition, payload_sha256: digest(proposal) }), { code: "unavailable", status: 404 });
  assert.deepEqual((await service.read(v6('writer'), 'routine_editions', routineEdition)).row, before.row);

  // Revoking the delegation leaves history; consumers re-check it live.
  await service.mutate(as('owner'), 'agent_delegations', delegation, { client_mutation_id: id(), expected_row_version: '1' }, 'delete');
  await assert.rejects(service.read(as('reader'), 'agent_delegations', delegation), /unavailable/);
  assert.equal((await service.read(as('reader'), 'agent_editions', edit)).row.id, edit);
  assert.deepEqual((await service.read(v6('writer'), 'routine_editions', routineEdition)).row, before.row);
  console.log('Agents storage 7: editions, explicit delegation, status and signed trigger consents passed');
}
