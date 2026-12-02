import { describe, expect, it } from 'vitest';
import fixture from '../src/e1/vendor/workspace-e1-fixture-subset.json';
import { createE1KeyStore } from '../src/e1/key-store.js';
import { resolveE1WriteMode } from '../src/e1/runtime.js';
import { isE1PilotEnabled } from '../src/e1/gate.js';
import { nip19 } from 'nostr-tools';

const C = fixture.constants;
const WS = C.workspace_uuid;
const ME = '1'.repeat(64);
const ME_NPUB = nip19.npubEncode(ME);
const ON = { VITE_E1_PILOT: '1' };
const OFF = {};

function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/../g).map((byte) => parseInt(byte, 16)));
}

let counter = 0;
async function storeWith(record) {
  const store = createE1KeyStore({ dbName: `e1-gate-${Date.now()}-${counter++}` });
  await store.unlock(ME);
  if (record === 'observed') await store.markEncryptedObserved(WS);
  if (record === 'keys') {
    await store.installVerifiedEpochKeys(WS, {
      active: { epoch: '2', key_id: C.epoch_2.key_id, policy_generation: '4' },
      epochs: [{ ...C.epoch_2, epoch_manifest_digest: 'a'.repeat(64), keyBytes: hexToBytes(C.epoch_2.key_hex) }],
    });
  }
  return store;
}

describe('E1 write-mode gate: expected encryption never falls through to plaintext', () => {
  it('the pilot flag is off unless explicitly set', () => {
    expect(isE1PilotEnabled({})).toBe(false);
    expect(isE1PilotEnabled({ VITE_E1_PILOT: 'true' })).toBe(false);
    expect(isE1PilotEnabled(ON)).toBe(true);
  });

  // Server statements (advisory). LEGACY: a Tower capability list without the E1 capability.
  const LEGACY = { capabilities: ['pg_chat', 'pg_workspace_sync'] };
  const SILENT = { capabilities: [] };
  const E1_STANDARD = { capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], pgDescriptor: { e1: { mode: 'standard' } } };
  const E1_NO_MODE = { capabilities: ['pg_workspace_sync', 'workspace_e1_v1'] };
  const E1_ENCRYPTED = { capabilities: ['pg_workspace_sync', 'workspace_e1_v1'], pgDescriptor: { e1: { mode: 'encrypted_active' } } };
  const NAMES = new Map([[LEGACY, 'legacy'], [SILENT, 'silent'], [E1_STANDARD, 'e1-standard'], [E1_NO_MODE, 'e1-no-mode'], [E1_ENCRYPTED, 'e1-encrypted'], [null, 'none']]);

  const cases = [
    // [record, server statement, flag, locked, expected]
    ['none', LEGACY, OFF, false, 'plaintext'],
    ['none', LEGACY, ON, false, 'plaintext'],
    ['none', LEGACY, ON, true, 'plaintext'],
    ['none', E1_STANDARD, ON, false, 'plaintext'],
    // Unknown never means plaintext: no statement, an empty list or an E1 server without a mode.
    ['none', null, OFF, false, 'e1_state_unknown'],
    ['none', null, ON, false, 'e1_state_unknown'],
    ['none', SILENT, ON, false, 'e1_state_unknown'],
    ['none', E1_NO_MODE, OFF, false, 'e1_state_unknown'],
    // Server-advertised encryption refuses immediately, in flag-off builds too.
    ['none', E1_ENCRYPTED, OFF, false, 'unsupported_crypto_capability'],
    ['none', E1_ENCRYPTED, ON, false, 'missing_epoch_key'],
    // Local expectation beats any later server omission or "standard" statement.
    ['observed', LEGACY, OFF, false, 'unsupported_crypto_capability'],
    ['observed', E1_STANDARD, ON, false, 'missing_epoch_key'],
    ['observed', LEGACY, ON, true, 'keyring_locked'],
    ['keys', LEGACY, OFF, false, 'unsupported_crypto_capability'],
    ['keys', LEGACY, OFF, true, 'unsupported_crypto_capability'],
    ['keys', LEGACY, ON, true, 'keyring_locked'],
    ['keys', null, ON, false, 'encrypted'],
    ['keys', LEGACY, ON, false, 'encrypted'],
  ];
  for (const [record, workspace, env, locked, expected] of cases) {
    it(`record=${record} server=${NAMES.get(workspace)} flag=${env === ON ? 'on' : 'off'} locked=${locked} -> ${expected}`, async () => {
      const store = await storeWith(record);
      if (locked) await store.lock();
      const run = resolveE1WriteMode({ workspaceId: WS, sessionNpub: ME_NPUB, workspace }, { env, store });
      if (expected === 'plaintext') return expect(await run).toEqual({ encrypted: false });
      if (expected === 'encrypted') return expect(await run).toMatchObject({ encrypted: true, keyring: store });
      await expect(run).rejects.toMatchObject({ code: expected, preserveDraft: true });
    });
  }

  it('a server-advertised encrypted mode becomes sticky: later omission or replay never re-enables plaintext', async () => {
    const store = await storeWith('none');
    await expect(resolveE1WriteMode({ workspaceId: WS, sessionNpub: ME_NPUB, workspace: E1_ENCRYPTED }, { env: OFF, store }))
      .rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    for (const workspace of [LEGACY, E1_STANDARD, SILENT, null]) {
      await expect(resolveE1WriteMode({ workspaceId: WS, sessionNpub: ME_NPUB, workspace }, { env: OFF, store }))
        .rejects.toMatchObject({ code: 'unsupported_crypto_capability' });
    }
    // Another identity on the same device has its own expectation.
    const other = nip19.npubEncode('2'.repeat(64));
    expect(await resolveE1WriteMode({ workspaceId: WS, sessionNpub: other, workspace: LEGACY }, { env: OFF, store })).toEqual({ encrypted: false });
  });

  it('locks persist across custody instances (tabs/workers) until explicitly unlocked', async () => {
    const dbName = `e1-gate-shared-${counter++}`;
    const tab = createE1KeyStore({ dbName });
    await tab.unlock(ME);
    await tab.installVerifiedEpochKeys(WS, {
      active: { epoch: '2', key_id: C.epoch_2.key_id, policy_generation: '4' },
      epochs: [{ ...C.epoch_2, epoch_manifest_digest: 'a'.repeat(64), keyBytes: hexToBytes(C.epoch_2.key_hex) }],
    });
    await tab.lock();
    const worker = createE1KeyStore({ dbName });
    expect(await worker.ensureIdentity(ME)).toBe(false);
    await expect(worker.withEpochKey(WS, '2', C.epoch_2.key_id, () => 'x')).rejects.toMatchObject({ code: 'keyring_locked' });
    await tab.unlock(ME);
    expect(await worker.ensureIdentity(ME)).toBe(true);
    expect(await worker.withEpochKey(WS, '2', C.epoch_2.key_id, (key) => key.length)).toBe(32);
  });

  it('no signed-in identity is unknown (refuses); a workspace without a Tower PG id cannot hold E1 records', async () => {
    const store = await storeWith('keys');
    await expect(resolveE1WriteMode({ workspaceId: WS, sessionNpub: '', workspace: LEGACY }, { env: ON, store }))
      .rejects.toMatchObject({ code: 'e1_state_unknown', preserveDraft: true });
    expect(await resolveE1WriteMode({ workspaceId: '', sessionNpub: ME_NPUB }, { env: ON, store })).toEqual({ encrypted: false });
  });
});

describe('E1 governance transport seam', () => {
  it('refuses every governance operation until the backend contract is confirmed', async () => {
    const { createUnavailableE1Transport, E1_TRANSPORT_OPERATIONS } = await import('../src/e1/transport.js');
    const transport = createUnavailableE1Transport();
    expect(E1_TRANSPORT_OPERATIONS.length).toBe(11);
    expect(E1_TRANSPORT_OPERATIONS).toContain('submitInstructionResend');
    for (const name of E1_TRANSPORT_OPERATIONS) {
      await expect(transport[name]('ws')).rejects.toMatchObject({ code: 'unsupported_crypto_capability', preserveDraft: true });
    }
  });
});
