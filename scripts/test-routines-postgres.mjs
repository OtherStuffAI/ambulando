// Run with Bun and PostgreSQL 16 binaries on PATH. Never accepts a DB URL.
// Use the real service layer below HTTP authentication, without signing.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID as id, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { nip19 } from 'nostr-tools';
import { validateManifest, ROUTINES_CONTRACT } from '../src/app-data/grammar.js';
import { routinesRelease } from '../src/app-data/compile.js';
import first from '../src/app-data/generated/ambulando-app-data.release.v5.2.json' with { type: 'json' };
import second from '../src/app-data/generated/ambulando-app-data.release.v5.3.json' with { type: 'json' };

const root = resolve(process.env.NSTACK_TOWER_REPO);
const tower = path => import(resolve(root, path));
Object.assign(process.env, {
  ADMIN_NPUB: nip19.npubEncode(randomBytes(32).toString('hex')),
  SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1', STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1',
  STORAGE_S3_ACCESS_KEY: 'fixture', STORAGE_S3_SECRET_KEY: 'fixture', DB_USER: 'fixture', DB_PASSWORD: 'fixture', GRAPH_ENABLED: 'false',
});
const { default: postgres } = await tower('node_modules/postgres/src/index.js');
const { ensureRuntimeSchema } = await tower('src/schema/ensure-runtime-schema.ts');
const { createCoreWorkspace } = await tower('src/services/core-workspaces.ts');
const { createCoreResource, replaceCoreResourceGrants } = await tower('src/app-data/core-authority.ts');
const { closeAppData } = await tower('src/app-data/connections.ts');
const service = await tower('src/app-data/service.ts');
const contract = await tower('src/apps/ambulando-routines/contract.ts');
const worker = await tower('src/apps/ambulando-routines/manifest.ts');
const engine = await tower('src/app-data/manifest.ts');
const release = routinesRelease();
for (const patch of [
  { resource_key: 'yes' }, { edit_session_required: true }, { revision_history: true }, { signed_envelopes: [] },
  { edit_session_required: 1 }, { resource_key: false }, { revision_history: 'yes' }, { unexpected: true },
]) {
  const m = structuredClone(release.manifest);
  Object.assign(m.tables.routines, patch);
  const accepts = fn => {
    try { fn(m); return true; } catch { return false; }
  };
  assert.equal(accepts(value => validateManifest(value, ROUTINES_CONTRACT)), accepts(engine.validateManifest), JSON.stringify(patch));
}
const successor = worker.routinesSuccessor(second.manifest);
assert.deepEqual(release.manifest, { ...successor, legacy_read_version: first.manifest_version });
for (const item of [first, second, release]) {
  engine.validateManifest(item.manifest);
  assert.equal(engine.digest(item.manifest), item.checksum);
  engine.verifyReadProfile(item.manifest, release.manifest);
}

mkdirSync('tmp/docs/handoffs', { recursive: true });
const directory = mkdtempSync(resolve('tmp/docs/handoffs/routines-pg-'));
const port = 50000 + Math.floor(Math.random() * 10000);
const password = randomBytes(24).toString('hex');
const admin = 'postgres://postgres:' + password + '@127.0.0.1:' + port + '/postgres';
const control = (...args) => execFileSync('pg_ctl', ['-D', directory + '/data', '-w', ...args], { stdio: 'inherit' });
let running = false;
try {
  const pwfile = directory + '/fixture-password';
  const data = directory + '/data';
  writeFileSync(pwfile, password + '\n', { mode: 0o600 });
  execFileSync('initdb', ['-D', data, '-U', 'postgres', '--auth=scram-sha-256', '--pwfile', pwfile, '--locale=C', '-E', 'UTF8']);
  control('-o', '-p ' + port + " -h 127.0.0.1 -k ''", '-l', directory + '/postgres.log', 'start');
  running = true;
  for (const mode of ['channel', 'core']) await fixture(mode);
} finally {
  if (running) control('stop', '-m', 'fast');
  rmSync(directory, { recursive: true });
}

async function fixture(mode) {
  const url = admin.replace(/postgres$/, mode);
  execFileSync('createdb', ['-h', '127.0.0.1', '-p', String(port), '-U', 'postgres', mode], { env: { ...process.env, PGPASSWORD: password } });
  const sql = postgres(url, { max: 8, onnotice() {} });
  try {
    const [server] = await sql`SHOW data_directory`;
    assert.equal(server.data_directory, directory + '/data');
    if (mode === 'channel') {
      const { splitSqlStatements } = await tower('src/schema/sql-statements.ts');
      const schema = file => Bun.file(resolve(root, 'src/schema', file)).text();
      for (const stmt of splitSqlStatements(await schema('001_init.sql'))) await sql.unsafe(stmt);
      await sql.unsafe(await schema('app-db-native-v1.sql'));
    }
    await ensureRuntimeSchema(sql);
    execFileSync('bun', ['--no-env-file', 'scripts/app-data-install.ts'], {
      cwd: root, env: { ...process.env, NSTACK_APP_DATA_INSTALL_URL: url },
    });
    await sql.unsafe(`ALTER ROLE nstack_app_owner LOGIN PASSWORD '${password}'; ALTER ROLE nstack_app_runtime LOGIN PASSWORD '${password}'`);
    process.env.NSTACK_APP_DATA_PROVISIONER_URL = url.replace('//postgres:', '//nstack_app_owner:');
    process.env.NSTACK_APP_DATA_RUNTIME_URL = url.replace('//postgres:', '//nstack_app_runtime:');
    await exercise(sql, mode);
  } finally {
    await closeAppData();
    await sql.end();
  }
}

async function exercise(sql, mode) {
  const actors = {};
  for (const label of ['owner', 'writer', 'approver', 'reader', 'service', 'app', 'routing', 'tower']) {
    const key = nip19.npubEncode(randomBytes(32).toString('hex'));
    [actors[label]] = await sql`INSERT INTO flightdeck_pg_actors(npub,kind) VALUES(${key},'human') RETURNING id,npub`;
  }
  const key = label => actors[label].npub;
  const workspace = id(), app = key('app');
  const ctx = (label = 'owner', ws = workspace, readVersion = 3) => ({ workspace: ws, app, actor: key(label), readVersion });
  const request = (item, prior) => ({ manifest: item.manifest, manifest_sha256: item.checksum,
    expected_version: prior?.manifest_version ?? 0, expected_sha256: prior?.checksum ?? null });
  const upgrade = request(release, second);
  if (mode === 'channel') {
    const [legacy] = await sql`INSERT INTO flightdeck_pg_workspaces(tower_service_npub,workspace_service_npub,workspace_owner_npub,app_npub,name,created_by_actor_id)
      VALUES(${key('tower')},${key('service')},${key('owner')},${key('routing')},'Channel fixture',${actors.owner.id}) RETURNING id`;
    for (const role of ['owner', 'writer', 'approver', 'reader']) {
      await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role,created_by_actor_id)
        VALUES(${legacy.id},${actors[role].id},'member',${actors.owner.id}) ON CONFLICT DO NOTHING`;
    }
    await sql`INSERT INTO workspace_apps(workspace_owner_npub,app_npub,app_name,created_by_npub) VALUES(${key('owner')},${app},'fixture',${key('owner')})`;
    const owner = actors.owner.id;
    const [scope] = await sql`INSERT INTO flightdeck_pg_scopes(workspace_id,name,kind,created_by_actor_id) VALUES(${legacy.id},'Test','project',${owner}) RETURNING id`;
    const [channel] = await sql`INSERT INTO flightdeck_pg_channels(workspace_id,scope_id,name,kind,created_by_actor_id) VALUES(${legacy.id},${scope.id},'Test','channel',${owner}) RETURNING id`;
    await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,permission,created_by_actor_id)
      VALUES(${legacy.id},'actor',${owner},'workspace','workspace.manage',${owner})`;
    for (const [role, permission] of [['writer','channel.write'], ['approver','channel.manage'], ['reader','channel.read']]) {
      await sql`INSERT INTO flightdeck_pg_permission_grants(workspace_id,principal_type,principal_actor_id,resource_type,resource_channel_id,permission,created_by_actor_id)
        VALUES(${legacy.id},'actor',${actors[role].id},'channel',${channel.id},${permission},${owner})`;
    }
    const { authorizeFlightDeckPgOperation } = await tower('src/services/flightdeck-pg-authorization.ts');
    for (const [role, allowed] of [['writer', 'channel.write'], ['approver', 'channel.manage'], ['reader', 'channel.read']]) {
      for (const permission of ['channel.write', 'channel.manage', 'channel.read', 'resource.manage']) {
        const decision = await authorizeFlightDeckPgOperation({
          actorNpub: key(role), appNpub: key('routing'), workspaceId: legacy.id, permission,
          resource: { type: 'channel', channelId: channel.id },
        }, sql);
        assert.equal(decision.allowed, permission === allowed, role + ' ' + permission);
      }
    }
    const channelOwner = ctx('owner', legacy.id);
    await service.registration(channelOwner);
    for (const item of [first, second]) {
      await service.stage(channelOwner, { manifest: item.manifest, expected_manifest_version: item.manifest_version - 1 });
      await service.approve(channelOwner, { manifest_version: item.manifest_version });
    }
    for (const role of ['owner', 'writer', 'approver', 'reader']) {
      const actor = ctx(role, legacy.id);
      await assert.rejects(service.install(actor, upgrade), role === 'owner' ? /installation_requires_core_workspace/ : /unavailable/);
      await assert.rejects(service.stage(actor, { manifest: release.manifest, expected_manifest_version: 2 }),
        role === 'owner' ? /unregistered_verb_alias/ : /unavailable/);
    }
    assert.equal((await sql`SELECT version FROM nstack_app.manifests WHERE workspace_id=${legacy.id} AND version=3`).length, 0);
    console.log('Channel roles denied, no staging or activation');
    return;
  }
  await createCoreWorkspace(key('owner'), key('service'), { workspace_id: workspace, name: 'Core' }, sql);
  for (const label of ['writer', 'approver', 'reader']) {
    await sql`INSERT INTO flightdeck_pg_workspace_memberships(workspace_id,actor_id,role) VALUES(${workspace},${actors[label].id},'member')`;
  }
  const base = { appNpub: app, workspaceId: workspace };
  const insert = (actor, table, row, data, container = null) =>
    service.mutate(actor, table, row, contract.insertRow(base, table, row, data, container, id()).body, 'insert');
  await service.install(ctx(), request(first));
  const oldId = id();
  await insert(ctx('owner', workspace, 1), 'resource_view_states', oldId,
    { resource_type: 'task', resource_id: id(), scope_id: id(), channel_id: id(), viewed_activity_version: '7' });
  await service.install(ctx(), request(second, first));
  const oldRow = () => service.read(ctx('owner', workspace, 2), 'resource_view_states', oldId);
  const before = await oldRow();
  await service.previewInstallation(ctx(), { manifest: release.manifest });
  for (const label of ['writer', 'approver']) await assert.rejects(service.install(ctx(label), upgrade), /unavailable/);
  await assert.rejects(service.install(ctx(), { ...upgrade, expected_version: 1 }), /installation_conflict/);
  await service.install(ctx(), upgrade);
  await assert.rejects(service.install(ctx(), request({ ...release, manifest: successor, checksum: engine.digest(successor) }, second)),
    /installation_conflict/);
  assert.equal((await service.install(ctx(), upgrade)).replayed, true);
  assert.deepEqual(await oldRow(), before);
  for (const version of [0, 1, 2, 3]) {
    const caps = await service.capabilities(ctx('owner', workspace, version));
    assert.equal(caps.ready, true);
    assert.equal(caps.manifest_sha256, [first, first, second, release][version].checksum);
  }
  console.log('Real releases 1 → 2 → 3, legacy reads, stale base, owner, replay and row preservation passed');
  const invalid = structuredClone(release);
  invalid.manifest.version++;
  delete invalid.manifest.tables.run_jobs.columns.fence.monotonic;
  invalid.checksum = engine.digest(invalid.manifest);
  await assert.rejects(service.install(ctx(), request(invalid, release)), /non_additive/);
  assert.deepEqual(await oldRow(), before);
  assert.equal((await service.capabilities(ctx())).manifest_sha256, release.checksum);
  const deviceId = id(), routineId = id(), versionId = id(), stepId = id(), approvalId = id();
  const row = async (table, key) => (await service.read(ctx(), table, key)).row;
  await insert(ctx(), 'devices', deviceId, { name: 'Fixture', platform: 'mac' });
  const device = await row('devices', deviceId);
  assert.deepEqual([device.max_agent_jobs, device.max_function_jobs, device.reserved_interactive,
    device.max_queued_jobs, device.max_runs_per_routine, device.missed_schedule], [10, 5, 2, 500, 1, 'catch_up_once']);
  await assert.rejects(service.read(ctx('writer'), 'devices', deviceId), /unavailable/);
  const settings = { max_agent_jobs: 15, max_function_jobs: 3, reserved_interactive: 1, max_queued_jobs: 100,
    max_runs_per_routine: 2, missed_schedule: 'skip' };
  const edit = contract.updateRow(base, 'devices', deviceId, device.row_version, settings, id());
  await service.mutate(ctx(), 'devices', deviceId, edit.body, 'update');
  const saved = await row('devices', deviceId);
  for (const [field, value] of Object.entries(settings)) assert.equal(saved[field], value);
  const created = await createCoreResource(ctx(), routineId, { expected_revision: '0' }, sql);
  const grant = (revision, write) => replaceCoreResourceGrants(ctx(), routineId, {
    expected_revision: revision,
    grants: ['writer', 'approver', 'reader'].map(label => ({
      principal_type: 'actor', principal_id: actors[label].id, read: true,
      write: label === 'writer' || label === 'approver' && write, manage: label === 'approver',
    })),
  }, sql);
  const initial = await grant(created.resource.revision, false);
  await assert.rejects(insert(ctx('reader'), 'routines', routineId, { name: 'Test' }, routineId), /unavailable/);
  await insert(ctx('writer'), 'routines', routineId, { name: 'Test' }, routineId);
  await service.batch(ctx('writer'), contract.planProposal(base, {
    routineId, versionId, versionNo: 1, assignedDeviceId: deviceId, summary: 'Review',
    steps: [{ id: stepId, step_key: 'review', kind: 'agent', title: 'Review' }], triggers: [],
  }, id()).body);
  const proposal = {
    routine: await row('routines', routineId), version: await row('routine_versions', versionId),
    steps: [await row('routine_steps', stepId)], triggers: [], approvalId,
  };
  const approve = label => service.batch(ctx(label), contract.planApproval(base, proposal, id()).body);
  await assert.rejects(approve('writer'), /unavailable/);
  await assert.rejects(approve('approver'), /unavailable/);
  await assert.rejects(row('routine_approvals', approvalId), /unavailable/);
  assert.equal((await row('routines', routineId)).active_approval_id, null);
  await grant(initial.resource.revision, true);
  await approve('approver');
  const approval = await row('routine_approvals', approvalId);
  assert.equal(approval.created_by_actor_id, actors.approver.id);
  console.log('Device defaults, private reads, writer denial, manage-only rollback and explicit write + manage approval passed');
  const executable = { ...proposal, routine: await row('routines', routineId), deviceId, approval };
  const jobId = id(), nowIso = new Date().toISOString();
  const occurrence = jobId => service.batch(ctx('writer'), contract.planOccurrence(base, executable, {
    occurrenceId: id(), runId: id(), trigger_key: 'now', trigger_kind: 'manual', occurrence_key: 'once',
    occurredAt: nowIso, nowIso, jobs: [{ id: jobId, kind: 'agent', step_key: 'review' }],
  }, id()).body);
  await occurrence(jobId);
  await assert.rejects(occurrence(id()), { code: '23505', constraint_name: 'trigger_occurrences_routine_id_trigger_key_occurrence_key_key' });
  const job = await row('run_jobs', jobId);
  const claim = deviceId => contract.planClaim(base, job, { deviceId, workerId: id(), nowMs: Date.now(), leaseMs: 60000 }, id());
  assert.throws(() => claim(id()), /wrong_device/);
  const results = await Promise.all(Array.from({ length: 8 }, () =>
    service.mutate(ctx('writer'), 'run_jobs', jobId, claim(deviceId).plan.body, 'update')));
  assert.equal(results.filter(r => r.status === 'committed').length, 1);
  assert.equal(results.filter(r => r.conflict).length, 7);
  console.log('One of eight claims won, seven stale claims rejected');
}
