import { describe, expect, it } from 'vitest';
import vector from './fixtures/e1-invite-token-v1.json';
import capabilities from '../src/e1/pilot-capabilities-v1.json';
import { E1_PILOT_CAPABILITY_DIGEST, E1_PILOT_CAPABILITY_ROWS, decodeE1InviteToken, encodeE1InviteToken, inviteTokenFromHash } from '../src/e1/governance.js';
import { computeCapabilitySetDigest } from '../src/e1/sdk.js';

describe('wm-e1-invite v1 out-of-band token', () => {
  it('matches the shared synthetic vector exactly', () => {
    expect(encodeE1InviteToken(vector.token)).toBe(vector.encoded);
    expect(decodeE1InviteToken(vector.encoded)).toEqual(vector.token);
    expect(inviteTokenFromHash(vector.fragment)).toBe(vector.encoded);
    expect(new TextDecoder().decode(Uint8Array.from(atob(vector.encoded.replace(/-/g, '+').replace(/_/g, '/') + '=='.slice((vector.encoded.length + 2) % 4 || 2)), (c) => c.charCodeAt(0)))).toBe(vector.json);
  });

  for (const [name, encoded] of Object.entries(vector.named_negatives)) {
    it(`refuses ${name}`, () => {
      expect(() => decodeE1InviteToken(encoded)).toThrow(expect.objectContaining({ code: 'invalid_e1_envelope' }));
    });
  }

  it('accepts a loopback http origin for local pilots and an empty origin', () => {
    expect(decodeE1InviteToken(encodeE1InviteToken({ ...vector.token, tower_base_url: 'http://127.0.0.1:47911' })).tower_base_url).toBe('http://127.0.0.1:47911');
    expect(decodeE1InviteToken(encodeE1InviteToken({ ...vector.token, tower_base_url: '' })).tower_base_url).toBe('');
    expect(() => decodeE1InviteToken('A'.repeat(2049))).toThrow();
  });
});

describe('canonical pilot capability rows', () => {
  it('the recorded digest is the shared SDK digest of the declarative rows', async () => {
    expect(await computeCapabilitySetDigest(capabilities.rows)).toBe(capabilities.capability_set_digest);
    expect(E1_PILOT_CAPABILITY_DIGEST).toBe(capabilities.capability_set_digest);
    expect(E1_PILOT_CAPABILITY_ROWS).toEqual(capabilities.rows);
  });

  it('enables only the qualified families', () => {
    expect(capabilities.rows.filter((row) => row[5] === 'enabled').map((row) => row[1])).toEqual(['document', 'message', 'task']);
    expect(capabilities.rows.filter((row) => row[5] !== 'enabled').every((row) => row[5] === 'blocked' && row[4] === '0')).toBe(true);
  });
});
