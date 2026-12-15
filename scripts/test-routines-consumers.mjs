// Offline contract vectors. No service, database, signing or release generation.
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { nip19 } from 'nostr-tools';
import { checksum } from '../src/app-data/grammar.js';
import { channelRoutinesDeclaration } from '../src/app-data/routines-channel.js';
import { freezeInboxRequest, inboxRequest, planInboxReadProfile, verifyInboxCapabilities, verifyInboxAttemptCompatibility,
  INBOX_COMPATIBILITY, INBOX_TABLES } from '../src/app-data/inbox-protocol.js';
import legacy from '../src/app-data/generated/ambulando-app-data.release.v5.2.json' with { type: 'json' };
import generic from '../src/app-data/generated/ambulando-app-data.release.v5.3.json' with { type: 'json' };
import inbox from '../tests/fixtures/routines-channel/shipped-3.json' with { type: 'json' };
import unsafe from '../tests/fixtures/routines-channel/shipped-4.json' with { type: 'json' };
import chief from '../tests/fixtures/routines-channel/shipped-5.json' with { type: 'json' };

// Tower configuration is evaluated on import, even for pure manifest checks.
const root = resolve(process.env.NSTACK_TOWER_REPO);
const appNpub = nip19.npubEncode('ab'.repeat(32));
Object.assign(process.env, {
  ADMIN_NPUB: appNpub, SUPERBASED_DIRECT_HTTPS_URL: 'https://127.0.0.1:1',
  STORAGE_S3_ENDPOINT_PUBLIC: 'http://127.0.0.1:1', STORAGE_S3_ACCESS_KEY: 'fixture',
  STORAGE_S3_SECRET_KEY: 'fixture', DB_USER: 'fixture', DB_PASSWORD: 'fixture', GRAPH_ENABLED: 'false',
});
const { verifyReadProfile, digest } = await import(resolve(root, 'src/app-data/manifest.ts'));
const { requireReadPair } = await import(resolve(root, 'src/app-data/read-profile.ts'));
const five = chief.manifest;
const draft = channelRoutinesDeclaration(five);
assert.ok(!('version' in draft));
// Fingerprint of the unnumbered declaration only. Never a wire manifest pin.
assert.equal(checksum(draft), 'e3aa91d3a329a512e8240c557cd47c77988cb6134f01a5e99b45e809f2b890db');
const header = 'x-nstack-app-data-manifest-version';
const scope = { baseUrl: 'https://offline.invalid', actorId: 'alice', appNpub,
  workspaceId: '11111111-1111-4111-8111-111111111111' };
const pin = manifest => ({ version: manifest.version, sha256: digest(manifest) });
const pair = (read, storage) => ({
  readVersion: String(read.version), readChecksum: digest(read),
  storageVersion: storage === draft ? 'unnumbered' : String(storage.version), storageChecksum: digest(storage),
});
function response(read, storage) {
  const p = pair(read, storage);
  return { contract: 'app-data-v5', app_slug: 'ambulando', ready: true,
    features: ['manifest_read_profiles_v1'], manifest_version: p.readVersion, manifest_sha256: p.readChecksum,
    storage_manifest_version: p.storageVersion, storage_manifest_sha256: p.storageChecksum,
    read_profile: { version: p.readVersion, selection: header, verified: true },
    tables: Object.entries(read.tables).map(([name, t]) => ({ name, key_scope: t.key_scope,
      policy_mode: t.policy.mode, binding: { state: 'active', verified: true } })) };
}

// Use the same runtime guards for each consumer's own projection. Never
// combine different consumer headers into a single discovery preference list.
function admit(read, storage, caps) {
  const expected = pair(read, storage);
  const selected = planInboxReadProfile(response(legacy.manifest, storage), [expected]);
  verifyInboxCapabilities(caps, [selected], response(read, storage).tables);
  verifyReadProfile(read, storage);
  if (storage === five) requireReadPair(caps, 'ambulando', pin(read), pin(five));
}
function replay(saved, current, read, storage, caps) {
  assert.equal(caps.generation, current.generation);
  admit(read, storage, caps);
  const from = pair(read, five), to = pair(read, storage);
  verifyInboxAttemptCompatibility(saved, to, [from, to], [[from, to]], current.scope);
  return saved.request;
}

// Tower stagedManifests UNION ALL preserves both heads even when identical.
// Regression vector for clients computing the snapshot before the first stage.
const heads = [scope.workspaceId, appNpub, five.version, five.version];
const base = digest(five);
assert.notEqual(digest([...heads, [base, base]]), digest([...heads, [base]]));

for (const [release, table] of [[generic, INBOX_TABLES[0]], [inbox, 'capture_items'],
  [unsafe, 'cos_corrections'], [chief, 'cos_corrections']]) {
  const read = release.manifest;
  assert.equal(digest(read), release.checksum ?? release.manifest_sha256);
  for (const storage of [five, draft]) {
    const profile = pair(read, storage);
    const current = { scope, generation: 2 };
    const caps = { ...response(read, storage), generation: 2 };
    const id = 'offline-' + read.version;
    // Opaque mutation envelope for byte preservation, never submitted as valid row data.
    const request = inboxRequest({ ...scope, readProfile: profile }, 'tables/' + table + '/rows/item', 'POST',
      { client_mutation_id: id, expected_row_version: '0', data: { text: 'café' } });
    const saved = freezeInboxRequest(scope, pair(read, release === unsafe ? read : five), id, request);
    const bytes = JSON.stringify(saved);
    const retry = (attempt = JSON.parse(bytes), context = current, result = caps) =>
      replay(attempt, context, read, storage, result);
    if (release === unsafe) {
      assert.throws(() => verifyReadProfile(read, storage), /unsafe_read_profile/);
      assert.throws(() => admit(read, storage, caps), /inbox_storage_held/);
      assert.throws(() => verifyInboxCapabilities(caps, [profile]), /inbox_profile_mismatch/);
      assert.throws(() => verifyInboxAttemptCompatibility(saved, profile, [saved.profile, profile], [[saved.profile, profile]], scope));
      assert.throws(() => retry(), /inbox_storage_held/);
      continue;
    }
    const replayed = retry();
    assert.equal(JSON.stringify(replayed), JSON.stringify(request));
    // Mirror the single-row receipt preimage in Tower service.mutate.
    const receipt = req => digest([scope.workspaceId, appNpub, 'insert', table, 'item', JSON.parse(req.body)]);
    assert.equal(receipt(replayed), receipt(request));
    assert.notEqual(receipt(replayed), receipt({ ...request, body: request.body.replace('café', 'changed') }));
    const same = freezeInboxRequest(scope, profile, id, request);
    assert.deepEqual(retry(same), request);
    assert.equal(JSON.stringify(saved), bytes);
    for (const key of Object.keys(scope))
      assert.throws(() => retry(saved, { ...current, scope: { ...scope, [key]: 'other' } }));
    for (const patch of [{ generation: 1 }, { manifest_sha256: legacy.checksum }, { ready: false },
      { storage_manifest_sha256: legacy.checksum }, { storage_manifest_version: '4' }, { manifest_version: '4' },
      { read_profile: { ...caps.read_profile, verified: false } }, { tables: caps.tables.slice(1) }])
      assert.throws(() => retry(saved, current, { ...caps, ...patch }));
    const unverified = structuredClone(caps);
    unverified.tables[0].binding.verified = false;
    assert.throws(() => retry(saved, current, unverified));
    assert.throws(() => retry({ ...saved, request: { ...request, body: request.body + ' ' } }));
    const wrongPath = { ...request, path: request.path.replace(scope.workspaceId, 'other') };
    assert.throws(() => retry({ ...saved, request: wrongPath, requestDigest: freezeInboxRequest(scope, saved.profile, id, wrongPath).requestDigest }));
    assert.throws(() => retry({ ...saved, id: 'replanned' }));
    assert.throws(() => retry({ ...saved, profile: pair(unsafe.manifest, five) }));
    assert.throws(() => retry({ ...saved, request: { ...request, headers: { [header]: '4' } } }));
    assert.throws(() => retry(saved, current, { ...caps, features: [] }));
    assert.throws(() => retry(saved, current, { ...caps, read_profile: { ...caps.read_profile, selection: 'wrong' } }));
    if (storage === draft) {
      const matrix = [saved.profile, profile];
      assert.throws(() => verifyInboxAttemptCompatibility(saved, profile, matrix, [], scope));
      assert.throws(() => verifyInboxAttemptCompatibility(same, saved.profile, matrix, [[profile, saved.profile]], scope));
    }
    if (release === generic) {
      const discovery = response(legacy.manifest, storage);
      const matrix = [saved.profile, profile];
      assert.throws(() => planInboxReadProfile(discovery), /inbox_storage_held/);
      assert.deepEqual(planInboxReadProfile(discovery, matrix), profile);
      assert.ok(verifyInboxCapabilities(caps, matrix));
      assert.throws(() => verifyInboxCapabilities(unverified, matrix));
      assert.throws(() => verifyInboxAttemptCompatibility(same, profile, undefined, [], scope));
      assert.ok(verifyInboxAttemptCompatibility(same, profile, matrix, [], scope));
      const old = freezeInboxRequest(scope, INBOX_COMPATIBILITY[0], id, request);
      assert.throws(() => verifyInboxAttemptCompatibility(old, profile, [...INBOX_COMPATIBILITY, ...matrix], [], scope));
    }
  }
  console.log('read', read.version, release === unsafe ? 'unsafe, held' : 'compatible', 'on five and unnumbered draft');
}
