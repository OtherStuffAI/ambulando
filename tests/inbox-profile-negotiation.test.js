import { expect, it } from 'vitest';
import legacy from '../src/app-data/generated/ambulando-app-data.release.v5.2.json';
import { INBOX_COMPATIBILITY, INBOX_PROFILE, planInboxReadProfile, verifyInboxCapabilities } from '../src/app-data/inbox-protocol.js';
// Backend source7121b83 production-derived DRAFT, explicitly NOT approved.
// Read3 remains fixture-only; compatibility may retain read2 on exact storage3.
const draftDigest = '835d0fa72e64f168213251594d6dfe12c0a6b0e94b7f4a9290cda34617adadbc';
const draft = [
  ...INBOX_COMPATIBILITY,
  { readVersion: '3', readChecksum: draftDigest, storageVersion: '3', storageChecksum: draftDigest },
];
const discovery = (version, checksum) => ({ contract: 'app-data-v5', features: ['manifest_read_profiles_v1'], app_slug: 'ambulando', ready: true,
  manifest_version: '1', manifest_sha256: legacy.checksum, storage_manifest_version: version, storage_manifest_sha256: checksum,
  read_profile: { selection: 'x-nstack-app-data-manifest-version', version: '1', verified: true } });
const selected = pair => ({ contract: 'app-data-v5', features: ['manifest_read_profiles_v1'], app_slug: 'ambulando', ready: true,
  manifest_version: pair.readVersion, manifest_sha256: pair.readChecksum, storage_manifest_version: pair.storageVersion, storage_manifest_sha256: pair.storageChecksum,
  read_profile: { selection: 'x-nstack-app-data-manifest-version', version: pair.readVersion, verified: true }, tables: ['resource_view_states', 'file_resource_view_states'].map(name => ({ name, key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: true } })) });
it('discovers storage through legacy1 and selects only a supported explicit read/storage pair', () => {
  expect(planInboxReadProfile(discovery('2', INBOX_PROFILE.checksum))).toEqual(INBOX_COMPATIBILITY[0]);
  expect(planInboxReadProfile(discovery('2', INBOX_PROFILE.checksum), draft).readVersion).toBe('2');
  expect(planInboxReadProfile(discovery('3', draftDigest), draft).readVersion).toBe('3');
  expect(planInboxReadProfile(discovery('3', draftDigest))).toEqual(INBOX_COMPATIBILITY[1]);
  expect(() => planInboxReadProfile(discovery('3', 'changed'), draft)).toThrow();
});
it('holds existing frozen2 clients on storage3 even when their immutable read2 still exists', () => {
  for (const pair of draft.slice(1)) {
    expect(() => verifyInboxCapabilities(selected(pair), [INBOX_COMPATIBILITY[0]])).toThrow('inbox_profile_mismatch');
    expect(verifyInboxCapabilities(selected(pair), draft)).toBe(true);
  }
  expect(verifyInboxCapabilities(selected(INBOX_COMPATIBILITY[0]))).toBe(true);
  expect(verifyInboxCapabilities(selected(INBOX_COMPATIBILITY[1]))).toBe(true);
});
it('rejects blind newer-profile discovery, unverified binding and crossed digests', () => {
  expect(() => planInboxReadProfile({ ...discovery('2', INBOX_PROFILE.checksum), manifest_version: '3' }, draft)).toThrow();
  const caps = selected(draft[2]); caps.tables[0].binding.verified = false;
  expect(() => verifyInboxCapabilities(caps, draft)).toThrow('inbox_binding_unavailable');
  expect(() => verifyInboxCapabilities({ ...selected(draft[2]), manifest_sha256: INBOX_PROFILE.checksum }, draft)).toThrow();
});
