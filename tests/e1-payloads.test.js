import { describe, expect, it } from 'vitest';
import fixtures from './fixtures/e1-private-payloads-v1.json';
import { PAYLOAD_CODECS, PAYLOAD_KEYS, assertClearFieldsOnly } from '../src/e1/payloads.js';
import { decodeDocumentContent } from '../src/docs/stored-content.js';
import { extractVisibleAgentMentionPubkeys, npubToCanonicalHex } from '../src/e1/sdk.js';

const encoder = new TextEncoder();

describe('E1 private payload contract v1 (docs/contract/e1-private-payloads-v1.md)', () => {
  for (const family of ['message', 'task', 'document']) {
    it(`${family}: the published fixture decodes and re-encodes byte-identically`, () => {
      const codec = PAYLOAD_CODECS[family];
      const decoded = codec.decode(encoder.encode(fixtures[family]));
      expect(new TextDecoder().decode(codec.encode(decoded))).toBe(fixtures[family]);
      expect(Object.keys(JSON.parse(fixtures[family]))).toEqual(PAYLOAD_KEYS[family]);
    });

    it(`${family}: unknown versions, families and fields are refused without fallback`, () => {
      const codec = PAYLOAD_CODECS[family];
      const base = JSON.parse(fixtures[family]);
      for (const variant of [{ ...base, v: 2 }, { ...base, family: 'comment' }, { ...base, extra: 'x' }, (({ metadata: _m, ...rest }) => rest)(base)]) {
        expect(() => codec.decode(encoder.encode(JSON.stringify(variant)))).toThrow(expect.objectContaining({ code: 'unsupported_crypto_capability' }));
      }
      expect(() => codec.decode(new Uint8Array([0xff, 0xfe]))).toThrow();
    });
  }

  it('documents carry the existing document_content_v1 storage format', () => {
    const doc = PAYLOAD_CODECS.document.decode(encoder.encode(fixtures.document));
    expect(decodeDocumentContent(doc.body)).toMatchObject({ content: '# Launch plan\n\nShip on Friday.' });
  });

  it('explicit agent mentions are visible in the body and mirrored in structured mentions', () => {
    const message = PAYLOAD_CODECS.message.decode(encoder.encode(fixtures.message));
    const visible = extractVisibleAgentMentionPubkeys(message.body);
    expect(visible).toEqual(message.mentions.filter((m) => m.type === 'agent').map((m) => npubToCanonicalHex(m.npub)));
  });

  it('mentions follow one rule on encode and decode: agent|person with a canonical npub, never silently dropped', () => {
    const valid = JSON.parse(fixtures.message).mentions[0].npub;
    const invalid = [
      { type: 'agent', npub: valid.toUpperCase(), label: 'Bot' },
      { type: 'agent', npub: `${valid.slice(0, -1)}${valid.at(-1) === 'q' ? 'p' : 'q'}`, label: 'Bot' },
      { type: 'agent', npub: 'npub1operator', label: 'Bot' },
      { type: 'robot', npub: valid, label: 'Bot' },
      { type: 'person', label: 'No npub' },
      'not-an-object',
    ];
    for (const family of ['message', 'task', 'document']) {
      const codec = PAYLOAD_CODECS[family];
      const base = JSON.parse(fixtures[family]);
      for (const mention of invalid) {
        expect(() => codec.encode({ ...codec.decode(encoder.encode(fixtures[family])), mentions: [mention] }))
          .toThrow(expect.objectContaining({ code: 'invalid_e1_envelope', preserveDraft: true }));
        expect(() => codec.decode(encoder.encode(JSON.stringify({ ...base, mentions: [mention] }))))
          .toThrow(expect.objectContaining({ code: 'unsupported_crypto_capability' }));
      }
      expect(() => codec.decode(encoder.encode(JSON.stringify({ ...base, mentions: [{ type: 'agent', npub: valid, label: 'Bot', extra: 1 }] }))))
        .toThrow(expect.objectContaining({ code: 'unsupported_crypto_capability' }));
    }
  });

  it('clear request fields are exactly the ENC-03 route allowlist', () => {
    const allowed = {
      message: ['thread_id', 'create_thread', 'expected_policy_generation', 'expected_membership_revision', 'e1'],
      task: ['state', 'expected_policy_generation', 'expected_membership_revision', 'e1'],
      document: ['lease_token', 'expected_policy_generation', 'expected_membership_revision', 'e1'],
    };
    const forbidden = ['client_request_id', 'row_version', 'base_available', 'base_version_id', 'base_body_sha256_hex', 'body', 'title', 'summary', 'mentions', 'thread_title', 'metadata'];
    for (const [family, keys] of Object.entries(allowed)) {
      expect(() => assertClearFieldsOnly(family, Object.fromEntries(keys.map((key) => [key, 1])))).not.toThrow();
      for (const key of [...forbidden, ...Object.values(allowed).flat().filter((other) => !keys.includes(other))]) {
        expect(() => assertClearFieldsOnly(family, { e1: {}, [key]: 1 })).toThrow(expect.objectContaining({ code: 'plaintext_write_rejected' }));
      }
    }
  });
});
