// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Installs the shipped storages 1-6 and the Agents storage 7 on a disposable
// cluster through the real App Data service layer (below HTTP authentication).
// Usage: NSTACK_TOWER_REPO=<tower checkout> bun --no-env-file scripts/test-agents-channel.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID as id, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { finalizeEvent, generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { admission, authorAuthority, consentEvent, currentStatus, dedupeConsents, modelUsable, nextEdition, offeredBindings, ownerDelegates, requestedEdition }
  from '../src/app-data/agents-contract.js';
import { checksum } from '../src/app-data/grammar.js';
import inbox from '../tests/fixtures/routines-channel/shipped-3.json' with { type: 'json' };
import chief from '../tests/fixtures/routines-channel/shipped-4.json' with { type: 'json' };
import five from '../tests/fixtures/routines-channel/shipped-5.json' with { type: 'json' };
import six from '../tests/fixtures/routines-channel/shipped-6.json' with { type: 'json' };
import seven from '../tests/fixtures/agents-channel/release-7.json' with { type: 'json' };
import first from '../src/app-data/generated/ambulando-app-data.release.v5.2.json' with { type: 'json' };
import second from '../src/app-data/generated/ambulando-app-data.release.v5.3.json' with { type: 'json' };

const unavailableError = { code: 'unavailable', status: 404 };
const root = resolve(process.env.NSTACK_TOWER_REPO);
const tower = path => import(resolve(root, path));
const { default: postgres } = await tower('node_modules/postgres/src/index.js');
Object.assign(process.env, {
  ADMIN_NPUB: nip19.npubEncode(randomBytes(32).toString('hex')),
  SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1', STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1',
  STORAGE_S3_ACCESS_KEY: 'fixture', STORAGE_S3_SECRET_KEY: 'fixture', DB_USER: 'fixture', DB_PASSWORD: 'fixture', GRAPH_ENABLED: 'false',
  // Unreachable default; the platform pool is set to the disposable cluster below.
  DB_HOST: '127.0.0.1', DB_PORT: '1', GRAPH_DB_HOST: '127.0.0.1', GRAPH_DB_PORT: '1',
});
const { ensureRuntimeSchema } = await tower('src/schema/ensure-runtime-schema.ts');
const { closeAppData } = await tower('src/app-data/connections.ts');
const { setDb } = await tower('src/db.ts');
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
  setDb(sql);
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
    const storage = await tower('src/services/storage.ts');
    storage.enableInMemoryStorageForTest();
    try { await exercise(sql); } finally { storage.resetInMemoryStorageForTest(); }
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
      VALUES(${key('tower')},${key('service')},${key('owner')},${app},'Agents fixture',${owner}) RETURNING id`;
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
  // Rollout: an enrolled machine signs exactly the approved digest, before staging, after staging and after approval.
  const { manageDevices, deviceRequest } = await tower('src/app-data/execution-devices.ts');
  const { executionDigest } = await tower('src/app-data/execution.ts');
  const machine = generateSecretKey(), machineHex = getPublicKey(machine), machineNpub = nip19.npubEncode(machineHex);
  const now = () => Math.floor(Date.now() / 1000);
  const { nonce } = await manageDevices(manager, { intent: { action: 'challenge' } });
  const enroll = { action: 'enroll', device_suite: 'nostr-v1', public_key: machineHex, name: 'Fixture Mac', nonce,
    verified_fingerprint: createHash('sha256').update(Buffer.from(machineHex, 'hex')).digest('hex') };
  const enrolled = await manageDevices(manager, { intent: enroll,
    proof: finalizeEvent({ kind: 27236, created_at: now(), tags: [], content: executionDigest(manager, key('tower'), enroll) }, machine) });
  const machineBinding = enrolled.devices.find(d => d.signer_npub === machineNpub).binding_id;
  const report = (sha, model_ids) => {
    const intent = { binding_id: machineBinding, nonce: randomBytes(32).toString('hex'), manifest_sha256: sha, path: 'models', body: { model_ids } };
    return deviceRequest(workspace, app, { intent, proof: finalizeEvent({ kind: 27236, created_at: now(), tags: [],
      content: digest(['nstack.device.v1', key('tower'), workspace, app, machineNpub, intent]) }, machine) });
  };
  const listed = async () => (await manageDevices(manager, { intent: { action: 'list' } })).devices;
  await report(six.manifest_sha256, ['claude_code/claude-opus-5-5']);
  await assert.rejects(report(seven.manifest_sha256, ['pi']), unavailableError);
  await service.stage(manager, { manifest: seven.manifest, expected_manifest_version: 6 });
  // Staging approves nothing: the machine still signs storage 6 only.
  await report(six.manifest_sha256, ['claude_code/claude-sonnet-5-5']);
  await assert.rejects(report(seven.manifest_sha256, ['pi']), unavailableError);
  // Staging permanently reserves version 7: the same release is idempotent, any other candidate is refused.
  await service.stage(manager, { manifest: seven.manifest, expected_manifest_version: 6 });
  const other7 = structuredClone(seven.manifest);
  other7.tables.agent_status.columns.payload.max_bytes += 1;
  await assert.rejects(service.stage(manager, { manifest: other7, expected_manifest_version: 6 }), e => e.status === 409);
  await assert.rejects(service.approve(manager, { manifest_version: 7 }), /manifest_digest_mismatch/);
  await assert.rejects(service.approve(manager, { manifest_version: 7, manifest_sha256: digest(other7) }), /manifest_digest_mismatch/);
  await service.approve(manager, { manifest_version: 7, manifest_sha256: seven.manifest_sha256 });
  // After approval the same machine must sign storage 7; its storage 6 signature fails closed.
  await assert.rejects(report(six.manifest_sha256, ['pi']), unavailableError);
  const upgradedReport = await report(seven.manifest_sha256, ['claude_code/claude-sonnet-5-5', 'pi']);
  assert.deepEqual((await listed()).find(d => d.binding_id === machineBinding).model_ids, upgradedReport.model_ids);
  // A revoked machine can no longer report and its models disappear.
  const stray = await manageDevices(manager, { intent: { action: 'challenge' } });
  const revokedKey = generateSecretKey(), secondHex = getPublicKey(revokedKey);
  const enrollSecond = { ...enroll, public_key: secondHex, name: 'Revoked Mac', nonce: stray.nonce,
    verified_fingerprint: createHash('sha256').update(Buffer.from(secondHex, 'hex')).digest('hex') };
  const secondBinding = (await manageDevices(manager, { intent: enrollSecond, proof: finalizeEvent({ kind: 27236, created_at: now(), tags: [],
    content: executionDigest(manager, key('tower'), enrollSecond) }, revokedKey) })).devices.find(d => d.signer_npub === nip19.npubEncode(secondHex)).binding_id;
  await manageDevices(manager, { intent: { action: 'revoke', binding_id: secondBinding } });
  const revokedReport = intent => deviceRequest(workspace, app, { intent, proof: finalizeEvent({ kind: 27236, created_at: now(), tags: [],
    content: digest(['nstack.device.v1', key('tower'), workspace, app, nip19.npubEncode(secondHex), intent]) }, revokedKey) });
  await assert.rejects(revokedReport({ binding_id: secondBinding, nonce: randomBytes(32).toString('hex'), manifest_sha256: seven.manifest_sha256,
    path: 'models', body: { model_ids: ['pi'] } }), unavailableError);
  const revokedRow = (await listed()).find(d => d.binding_id === secondBinding);
  assert.deepEqual([revokedRow.revoked, revokedRow.model_ids, revokedRow.models_reported_at], [true, null, null]);
  console.log('Rollout: machine signs only the approved digest across stage (6) and approve (7); version 7 reserved by staging; revoked machine refused');
  for (const header of [6, 7]) requireReadPair(await service.capabilities(ctx('writer', header)), 'ambulando',
    header === 6 ? pin(six) : pin(seven), pin(seven));
  assert.deepEqual((await service.read(v6('writer'), 'routine_editions', routineEdition)).row, before.row);
  await assert.rejects(service.read(v6('owner'), 'agent_editions', id()), /unavailable|unknown_table|not_found/);
  console.log('Storage 7 installed over 6; v6 profile and routine rows unchanged');

  const as = role => ctx(role, 7);
  const write = (role, table, rowKey, data, kind = 'insert', version = '0') => service.mutate(as(role), table, rowKey,
    { client_mutation_id: id(), expected_row_version: version, ...(kind === 'delete' ? {} : { data }) }, kind);
  const insert = (role, table, rowKey, data) => write(role, table, rowKey, data);
  const read = (role, table, rowKey) => service.read(as(role), table, rowKey);
  const unavailable = { code: 'unavailable', status: 404 };
  const agentId = id(), binding = id();
  const payload = (over = {}) => ({ schema: 'ambulando.agent-edition.v1', agent_id: agentId, revision_no: 1, kind: 'create',
    base_edition_id: '', home_workspace_id: workspace, machine_binding_id: binding, name: 'Researcher', harness: 'claude_code',
    model_id: 'claude-opus-5-5', instructors: [key('owner')], internet: 'off', folders: [], template: { ref: 'ambulando-agent', version: '1' }, ...over });
  const edition = (over = {}, owner_id = owner) => {
    const p = payload(over);
    return { owner_id, agent_id: p.agent_id, payload: p };
  };

  // The owner starts alone: no agent_grants row, no delegate and no offer exist yet. Owner create and owner status
  // need neither, and nothing becomes visible to other members.
  assert.equal((await service.query(as('owner'), 'agent_grants', {})).rows.length, 0);
  const solo = id(), soloAgent = id();
  await insert('owner', 'agent_editions', solo, edition({ agent_id: soloAgent }));
  await insert('owner', 'agent_status', id(), { owner_id: owner, agent_id: soloAgent, payload: { schema: 'ambulando.agent-status.v1',
    agent_id: soloAgent, machine_binding_id: binding, requested_edition_id: solo, requested_revision_no: 1, applied_edition_id: '',
    applied_revision_no: 0, state: 'awaiting_local_approval', reason: '', agent_npub: '' } });
  const soloRows = (await service.query(as('owner'), 'agent_editions', { where: [{ column: 'owner_id', op: 'eq', value: owner }, { column: 'agent_id', op: 'eq', value: soloAgent }] })).rows;
  const soloChain = requestedEdition(soloRows, owner, soloAgent, { authority: e => authorAuthority(e.created_by_actor_id, owner, new Set()) });
  assert.equal(soloChain.edition.id, solo);
  assert.equal(admission({ edition: soloChain.edition, authority: 'owner', offeredBindings: new Set(), knownLocalAgent: false,
    baseline: soloChain.baseline.payload }), null);
  for (const role of ['delegate', 'reader', 'writer']) await assert.rejects(read(role, 'agent_editions', solo), unavailable);

  const members = new Map((await sql`SELECT a.id, a.kind, a.npub FROM flightdeck_pg_workspace_memberships m
    JOIN flightdeck_pg_actors a ON a.id=m.actor_id WHERE m.workspace_id=${ws.id}`).map(r => [r.id, r]));
  const operation = { workspaceId: ws.id, ownerNpub: key('owner'), appNpub: app, members };

  const head = { verified: true, payload: {
    schema: 'ambulando.chief_of_staff.assignment', schema_version: 1, assignment_revision: 1,
    workspace_id: ws.id, workspace_owner_npub: key('owner'), app_npub: app,
    assigned_actor_id: actors.delegate.id, assigned_npub: key('delegate') } };
  const chief_of_staff = { kind: 'assignment', schema_version: 1, workspace_id: ws.id, app_npub: app };
  const [assignmentChannel] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id,metadata)
    VALUES(${ws.id},${scope.id},'Assignment','channel',${owner},${sql.json({ system_key: 'ambulando.chief_of_staff', chief_of_staff })}) RETURNING *`;
  Object.assign(head.payload, { updated_by_actor_id: owner, updated_by_npub: key('owner') });
  const bytes = new TextEncoder().encode(JSON.stringify({ envelope_version: 1, encryption: { mode: 'none' }, payload: head.payload }));
  const [object] = await sql`INSERT INTO v4_storage_objects(owner_npub,created_by_npub,content_type,storage_path,completed_at,size_bytes,sha256_hex)
    VALUES(${key('owner')},${key('owner')},'application/vnd.ambulando.chief-of-staff-assignment+json',${id()},now(),${bytes.length},${createHash('sha256').update(bytes).digest('hex')}) RETURNING *`;
  await (await tower('src/services/storage.ts')).writeAuthorizedStorageBytes(object, bytes);
  const file = await (await tower('src/services/flightdeck-pg-api.ts')).createFlightDeckPgFile({
    workspaceId: ws.id, channel: assignmentChannel, actorId: owner, storageObjectId: object.id, metadata: { chief_of_staff } }, sql);
  head.versionId = operation.currentVersionId = file.current_version_id;
  const delegates = ownerDelegates(head, operation);
  assert.deepEqual([...delegates], [actors.delegate.id]);
  const withoutDelegate = new Map(members);
  withoutDelegate.delete(actors.delegate.id);
  assert.equal(ownerDelegates(head, { ...operation, members: withoutDelegate }).size, 0);

  // Machine offer: written by the owner session only; the Chief of Staff reads it, nobody else does.
  const offer = id();
  const offerPayload = { schema: 'ambulando.agent-machine.v1', binding_id: binding, label: 'Mac mini', offered: true,
    model_ids: ['claude_code/claude-opus-5-5', 'claude_code/claude-sonnet-5-5', 'pi'], models_reported_at: '2026-12-20T00:00:00.000Z' };
  await insert('owner', 'agent_machines', offer, { owner_id: owner, binding_id: binding, payload: offerPayload });
  assert.equal((await read('delegate', 'agent_machines', offer)).row.binding_id, binding);
  for (const role of ['reader', 'writer']) await assert.rejects(read(role, 'agent_machines', offer), unavailable);
  await assert.rejects(insert('delegate', 'agent_machines', id(), { owner_id: owner, binding_id: id(), payload: { ...offerPayload, binding_id: id() } }), unavailable);
  await assert.rejects(write('delegate', 'agent_machines', offer, { payload: { ...offerPayload, label: 'x' } }, 'update', '1'), unavailable);
  await assert.rejects(insert('writer', 'agent_machines', id(), { owner_id: owner, binding_id: binding, payload: offerPayload }), unavailable);
  // The designation covers only the workspace owner's offers.
  await insert('writer', 'agent_machines', id(), { owner_id: actors.writer.id, binding_id: id(), payload: offerPayload });
  const offers = (await service.query(as('delegate'), 'agent_machines', {})).rows;
  assert.equal(offers.length, 1);
  assert.deepEqual([...offeredBindings(offers, owner)], [binding]);

  // Editions: immutable, closed, owner or current Chief of Staff only. Nothing is unique, so nothing can be reserved.
  const created = id();
  await insert('owner', 'agent_editions', created, edition());
  for (const role of ['reader', 'writer']) { // channel.read / channel.write alone grant nothing here
    await assert.rejects(read(role, 'agent_editions', created), unavailable);
    await assert.rejects(insert(role, 'agent_editions', id(), edition({ kind: 'edit', revision_no: 2, base_edition_id: created })), unavailable);
  }
  for (const bad of [{ purpose: 'x' }, { nsec: 'x' }, { harness: 'autopilot' }, { internet: 'forever' }, { revision_no: 2147483648 }])
    await assert.rejects(insert('owner', 'agent_editions', id(), edition(bad)), /bad_json|invalid/);
  await assert.rejects(write('owner', 'agent_editions', created, edition({ name: 'x' }), 'update', '1'), /immutable_history|unavailable/);
  const edit = id();
  await insert('delegate', 'agent_editions', edit, edition({ kind: 'edit', revision_no: 2, base_edition_id: created, model_id: 'claude-sonnet-5-5' }));
  // Squatting attempts: a widening next revision, the maximum integer, a wrong number and a foreign-scope row.
  const third = id();
  await insert('delegate', 'agent_editions', third, edition({ kind: 'edit', revision_no: 3, base_edition_id: edit, internet: 'always' }));
  const maxInt = id(), wrong = id();
  await insert('delegate', 'agent_editions', maxInt, edition({ kind: 'edit', revision_no: 2147483647, base_edition_id: edit }));
  await insert('delegate', 'agent_editions', wrong, edition({ kind: 'edit', revision_no: 3, base_edition_id: created }));
  await insert('writer', 'agent_editions', id(), edition({ kind: 'edit', revision_no: 3, base_edition_id: edit, internet: 'always' }, actors.writer.id));
  // The owner's sibling of an applied revision is still accepted by the engine.
  const sibling = id();
  await insert('owner', 'agent_editions', sibling, edition({ kind: 'edit', revision_no: 2, base_edition_id: created, name: 'Sibling' }));
  const history = async (role, agent = agentId) => (await service.query(as(role), 'agent_editions', { where: [{ column: 'owner_id', op: 'eq', value: owner },
    { column: 'agent_id', op: 'eq', value: agent }], order: [{ column: 'id', direction: 'asc' }], limit: 200 })).rows;
  const authorityFrom = set => e => authorAuthority(e.created_by_actor_id, owner, set);
  // The machine applied the delegate's revision 2; the delegate's widening revision 3 is requested but not applicable.
  let requested = requestedEdition(await history('delegate'), owner, agentId, { authority: authorityFrom(delegates), appliedEditionId: edit });
  assert.deepEqual(requested.path, [created, edit, third]);
  assert.equal(requested.baseline.id, edit);
  assert.ok(requested.ignored.includes(maxInt) && requested.ignored.includes(wrong));
  // The owner's sibling of the applied edition is a surfaced conflict, never applied.
  assert.deepEqual(requested.conflicts, [{ id: sibling, base_edition_id: created, winner_id: edit }]);
  assert.deepEqual(nextEdition(requested), { base_edition_id: third, revision_no: 4 });
  assert.equal(admission({ edition: requested.edition, authority: 'delegate', offeredBindings: offeredBindings(offers, owner),
    knownLocalAgent: true, baseline: requested.baseline.payload }), 'owner_approval_required');
  assert.ok(!modelUsable(offerPayload.model_ids, 'claude_code', ''));
  assert.ok(modelUsable(offerPayload.model_ids, 'claude_code', requested.edition.payload.model_id));
  // None of that blocks the owner's next edit, which wins over the delegate's earlier sibling.
  const ownerThird = id();
  await insert('owner', 'agent_editions', ownerThird, edition({ kind: 'edit', revision_no: 3, base_edition_id: edit, model_id: 'claude-opus-5-5' }));
  requested = requestedEdition(await history('owner'), owner, agentId, { authority: authorityFrom(delegates), appliedEditionId: edit });
  assert.equal(requested.edition.id, ownerThird);
  assert.deepEqual(requested.conflicts.map(c => [c.id, c.winner_id]), [[sibling, edit], [third, ownerThird]]);
  assert.deepEqual(nextEdition(requested), { base_edition_id: ownerThird, revision_no: 4 });
  assert.equal(admission({ edition: requested.edition, authority: 'owner', offeredBindings: new Set(), knownLocalAgent: true,
    baseline: requested.baseline.payload }), null);
  // A delegate edit still pending when the designation is revoked (checked after revocation below).
  const pending = id();
  await insert('delegate', 'agent_editions', pending, edition({ kind: 'edit', revision_no: 4, base_edition_id: ownerThird, model_id: 'claude-sonnet-5-5' }));
  // While still authorised, the grantee also tries to squat the maximum revision on the current head.
  const grantSquat = id();
  await insert('delegate', 'agent_editions', grantSquat, edition({ kind: 'edit', revision_no: 2147483647, base_edition_id: ownerThird }));

  // Migration of an agent the machine already hosts: owner-only adopt, revision 1, no create.
  const adopted = id(), existing = id();
  await insert('owner', 'agent_editions', adopted, edition({ agent_id: existing, kind: 'adopt', harness: 'pi', model_id: '' }));
  await insert('delegate', 'agent_editions', id(), edition({ agent_id: existing, kind: 'adopt', harness: 'pi', model_id: '' }));
  const adopt = requestedEdition(await history('owner', existing), owner, existing, { authority: authorityFrom(delegates) });
  assert.equal(adopt.root.id, adopted);
  assert.equal(adopt.rejected.length, 1);
  assert.equal(admission({ edition: adopt.root, authority: 'owner', offeredBindings: new Set(), knownLocalAgent: true, baseline: null }), null);
  assert.equal(admission({ edition: adopt.root, authority: 'delegate', offeredBindings: new Set(), knownLocalAgent: true, baseline: null }), 'owner_required');

  // Status: only the owner session writes it, so grantees cannot spoof it.
  const status = { schema: 'ambulando.agent-status.v1', agent_id: agentId, machine_binding_id: binding, requested_edition_id: third,
    requested_revision_no: 3, applied_edition_id: edit, applied_revision_no: 2, state: 'blocked', reason: 'owner_approval_required', agent_npub: key('delegate') };
  const statusRow = id();
  await insert('owner', 'agent_status', statusRow, { owner_id: owner, agent_id: agentId, payload: status });
  await assert.rejects(insert('delegate', 'agent_status', id(), { owner_id: owner, agent_id: agentId, payload: { ...status, state: 'applied' } }), unavailable);
  await assert.rejects(insert('writer', 'agent_status', id(), { owner_id: owner, agent_id: agentId, payload: status }), unavailable);
  await assert.rejects(insert('owner', 'agent_status', id(), { owner_id: owner, agent_id: agentId, payload: { ...status, state: 'running' } }), /bad_json|invalid/);
  await insert('writer', 'agent_status', id(), { owner_id: actors.writer.id, agent_id: agentId, payload: { ...status, state: 'applied' } });
  const statuses = (await service.query(as('delegate'), 'agent_status', { where: [{ column: 'owner_id', op: 'eq', value: owner },
    { column: 'agent_id', op: 'eq', value: agentId }], order: [{ column: 'id', direction: 'asc' }] })).rows;
  assert.equal(currentStatus(statuses, owner, agentId).id, statusRow);
  await assert.rejects(read('reader', 'agent_status', statusRow), unavailable);

  // Trigger consent: the server verifies the author's signature over exact pins.
  const consentRow = (signer, over = {}, signed = {}) => {
    const rowId = id();
    const pins = { owner_id: owner, channel_id: channel.id, routine_id: proposal.routine_id, version_id: routineEdition, decision_id: id(),
      binding_id: proposal.assigned_device_id, payload_sha256: digest(proposal), ...over };
    const template = consentEvent({ workspaceId: workspace, appNpub: app, recordId: rowId, ownerId: pins.owner_id, channelId: pins.channel_id,
      routineId: pins.routine_id, versionId: pins.version_id, decisionId: pins.decision_id, bindingId: pins.binding_id,
      payloadSha256: pins.payload_sha256, ...signed });
    const proof = JSON.stringify(finalizeEvent({ ...template, created_at: Math.floor(Date.now() / 1000) }, secrets[signer]));
    return { rowId, data: { ...pins, consent: template.content, proof } };
  };
  const denied = consentRow('delegate');
  await assert.rejects(insert('delegate', 'routine_trigger_consents', denied.rowId, denied.data), unavailable);
  // Routine consent only: an owner-only grants row. Only its grantor sees or revokes it; no self-grant.
  const grant = id();
  await assert.rejects(insert('owner', 'agent_grants', id(), { grantee_id: owner, can_read: true, can_write: true }), /self_grant/);
  await assert.rejects(insert('delegate', 'agent_grants', id(), { grantee_id: actors.delegate.id, can_read: true, can_write: true }), /self_grant/);
  await insert('owner', 'agent_grants', grant, { grantee_id: actors.delegate.id, can_read: true, can_write: true });
  for (const role of ['delegate', 'reader', 'writer']) await assert.rejects(read(role, 'agent_grants', grant), unavailable);
  // Legacy grants must never disclose another member's agent records.
  await insert('writer', 'agent_grants', id(), { grantee_id: actors.delegate.id, can_read: true, can_write: true });
  const grants = (await service.query(as('owner'), 'agent_grants', {})).rows;
  assert.equal(ownerDelegates(grants, operation).size, 0);
  for (const signer of ['owner', 'delegate']) {
    const { rowId, data } = consentRow(signer);
    await insert(signer, 'routine_trigger_consents', rowId, data);
    const row = (await read('owner', 'routine_trigger_consents', rowId)).row;
    assert.equal(row.created_by_actor_id, actors[signer].id);
    // No new disclosure to channel readers.
    for (const role of ['reader', 'writer']) await assert.rejects(read(role, 'routine_trigger_consents', rowId), unavailable);
  }
  { // Equal consents on stored rows: exactly one per author and exact assignment; another decision is kept.
    const decision = id(), other = id();
    const written = [];
    for (const d of [decision, decision, other]) {
      const { rowId, data } = consentRow('delegate', { decision_id: d });
      await insert('delegate', 'routine_trigger_consents', rowId, data);
      written.push(rowId);
    }
    const stored = [];
    for (const d of [decision, other]) stored.push(...(await service.query(as('owner'), 'routine_trigger_consents', { where: [
      { column: 'owner_id', op: 'eq', value: owner }, { column: 'decision_id', op: 'eq', value: d }] })).rows);
    assert.equal(stored.length, 3);
    const kept = dedupeConsents(stored).map(c => c.id).sort();
    const first = stored.filter(c => c.decision_id === decision).sort((x, y) => x.created_at.localeCompare(y.created_at) || x.id.localeCompare(y.id))[0].id;
    assert.deepEqual(kept, [first, written[2]].sort());
  }
  { // Signed by someone else than the NIP-98 author.
    const { rowId, data } = consentRow('owner');
    await assert.rejects(insert('delegate', 'routine_trigger_consents', rowId, data), /invalid_signed_envelope/);
  }
  for (const signed of [{ decisionId: id() }, { channelId: other.id }, { ownerId: actors.writer.id }, { payloadSha256: 'f'.repeat(64) }, { workspaceId: id() }]) {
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
  for (const role of ['reader', 'writer']) { // No explicit grant from the owner.
    const { rowId, data } = consentRow(role);
    await assert.rejects(insert(role, 'routine_trigger_consents', rowId, data), unavailable);
  }

  // Consent replaces only the local activation step. It is not edition review:
  // no decision exists, and a consenting delegate (or the owner) cannot record a
  // routine decision without a live routine_assignments grant.
  const decisions = await service.query(as('owner'), 'routine_decisions',
    { where: [{ column: 'version_id', op: 'eq', value: routineEdition }], order: [{ column: 'version_id', direction: 'asc' }] });
  assert.equal(decisions.rows.length, 0);
  for (const role of ['owner', 'delegate'])
    await assert.rejects(service.mutate(as(role), 'routine_decisions', id(), { client_mutation_id: id(), expected_row_version: '0',
      container_id: channel.id, data: { grant_id: id(), version_id: routineEdition, payload_sha256: digest(proposal) } }, 'insert'), unavailable);
  assert.deepEqual((await service.read(v6('writer'), 'routine_editions', routineEdition)).row, before.row);

  // No self-approval: even with an explicit v6 review assignment, the delegate cannot
  // approve its own routine edition, while approving someone else's is unchanged.
  const reviewer = id();
  await service.mutate(as('owner'), 'routine_assignments', reviewer, { client_mutation_id: id(), expected_row_version: '0',
    container_id: channel.id, data: { grantee_id: actors.delegate.id } }, 'insert');
  const own = id(), ownProposal = { ...proposal, routine_id: id(), version_id: own };
  await service.mutate(as('delegate'), 'routine_editions', own, { client_mutation_id: id(), expected_row_version: '0',
    container_id: channel.id, data: { payload: ownProposal } }, 'insert');
  const decide = (version, payload) => service.mutate(as('delegate'), 'routine_decisions', id(), { client_mutation_id: id(),
    expected_row_version: '0', container_id: channel.id, data: { grant_id: reviewer, version_id: version, payload_sha256: digest(payload) } }, 'insert');
  await assert.rejects(decide(own, ownProposal), unavailable);
  await decide(routineEdition, proposal);
  await service.mutate(as('owner'), 'routine_assignments', reviewer, { client_mutation_id: id(), expected_row_version: '1' }, 'delete');

  // Revocation invalidates pending edits even while the storage grant remains.
  const after = ownerDelegates(head, { ...operation, currentVersionId: id() });
  await sql`UPDATE flightdeck_pg_files SET archived_at=now() WHERE id=${file.id}`;
  await assert.rejects(read('delegate', 'agent_editions', edit), unavailable);
  await assert.rejects(read('delegate', 'agent_machines', offer), unavailable);
  await assert.rejects(insert('delegate', 'agent_editions', id(), edition({ kind: 'edit', revision_no: 5, base_edition_id: pending })), unavailable);
  assert.equal((await read('owner', 'agent_editions', edit)).row.created_by_actor_id, actors.delegate.id);

  await write('owner', 'agent_grants', grant, undefined, 'delete', '1');
  assert.equal(after.size, 0);
  // No rollback: the applied delegate revision stays on the path. Unapplied delegate edits are rejected.
  requested = requestedEdition(await history('owner'), owner, agentId, { authority: authorityFrom(after), appliedEditionId: ownerThird });
  assert.deepEqual(requested.path, [created, edit, ownerThird]);
  assert.deepEqual(requested.rejected.sort(), [third, pending].sort()); // both unapplied delegate edits
  assert.equal(requested.edition.id, ownerThird);
  // The revoked grantee's maximum-revision row reserves nothing: the next save comes from the valid chain head, the
  // owner can write the same numbers the grantee used, and the owner's edit becomes the requested edition.
  assert.ok(requested.ignored.includes(grantSquat) && !requested.path.includes(grantSquat));
  assert.deepEqual(nextEdition(requested), { base_edition_id: ownerThird, revision_no: 4 });
  const ownerFourth = id();
  await insert('owner', 'agent_editions', ownerFourth, edition({ kind: 'edit', revision_no: 4, base_edition_id: ownerThird, name: 'Owner after revoke' }));
  await insert('owner', 'agent_editions', id(), edition({ kind: 'edit', revision_no: 2147483647, base_edition_id: ownerThird }));
  requested = requestedEdition(await history('owner'), owner, agentId, { authority: authorityFrom(after), appliedEditionId: ownerThird });
  assert.equal(requested.edition.id, ownerFourth);
  assert.ok(requested.rejected.includes(pending) && requested.ignored.includes(grantSquat));
  assert.deepEqual(nextEdition(requested), { base_edition_id: ownerFourth, revision_no: 5 });
  assert.deepEqual((await service.read(v6('writer'), 'routine_editions', routineEdition)).row, before.row);
  console.log('Agents storage 7: private editions without reservations, Chief of Staff assignment and revocation, machine offers, owner status, adoption and signed trigger consents passed');
}
