import { describe, expect, it } from 'vitest';
import vectors from './fixtures/workspace-sync-encryption-v1-vectors.json';
import {
  SyncEncError, b64urlDecode, b64urlEncode, bytesToHex, canonicalEnvelopeJson, envelopeDigestHex, hexToBytes,
  importWorkspaceKey, openBlob, openEnvelope, openEnvelopeJson, parseSyncEnvelope, rawSecretNip44, sealBlob,
  sealBlobWithNonceForVectors, sealEnvelope, sealEnvelopeWithNonceForVectors, syncAad, syncSignedBody,
  unwrapWorkspaceKey, wrapKeyPlaintext, wrapWorkspaceKey, hasSyncBlobMagic, parseSyncBlobHeader,
} from '../src/crypto/sync-encryption.js';

const key = () => importWorkspaceKey(hexToBytes(vectors.workspace_key_epoch_1_hex));
const msgAad = { workspaceId: vectors.workspace_id, type: 'message', context: vectors.message.context };
const dec = new TextDecoder();

describe('workspace-sync-encryption-v1 cross-client vectors', () => {
  it('derives the contract AAD byte for byte', () => {
    const aad = syncAad({ ...msgAad, epoch: 1 });
    expect(dec.decode(aad)).toBe(vectors.message.aad_utf8);
    expect(bytesToHex(aad)).toBe(vectors.message.aad_hex);
  });

  it('reproduces the contract envelope with the vector nonce and opens it', async () => {
    const envelope = await sealEnvelopeWithNonceForVectors(await key(), 1, vectors.message.plaintext_utf8, msgAad,
      hexToBytes(vectors.message.nonce_hex));
    expect(envelope).toEqual(vectors.message.envelope);
    expect(canonicalEnvelopeJson(envelope)).toBe(vectors.message.canonical_envelope_json);
    expect(await envelopeDigestHex(envelope)).toBe(vectors.message.envelope_sha256);
    expect(await syncSignedBody(envelope)).toBe(vectors.message.signed_body);
    expect(dec.decode(await openEnvelope(await key(), vectors.message.envelope, msgAad))).toBe(vectors.message.plaintext_utf8);
    expect((await openEnvelopeJson(await key(), vectors.message.envelope, msgAad)).body).toContain('VECTOR-MARKER hello é 🙂');
  });

  it('rejects the negative AADs (wrong epoch, wrong type) and other bindings', async () => {
    const k = await key();
    const open = (aad) => openEnvelope(k, vectors.message.envelope, aad);
    await expect(open({ ...msgAad, type: 'doc' })).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    await expect(open({ ...msgAad, workspaceId: '6f1f7c2e-3b4a-4c5d-8e9f-0a1b2c3d4e50' })).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    await expect(open({ ...msgAad, context: `${vectors.channel_id}:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeee0` })).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    const wrongEpoch = { ...vectors.message.envelope, epoch: 2 };
    await expect(open(msgAad)).resolves.toBeTruthy();
    await expect(openEnvelope(k, wrongEpoch, msgAad)).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    expect(bytesToHex(syncAad({ ...msgAad, epoch: 2 }))).toBe(vectors.negative.wrong_epoch_aad_hex);
    expect(bytesToHex(syncAad({ ...msgAad, epoch: 1, type: 'doc' }))).toBe(vectors.negative.wrong_type_aad_hex);
    const tampered = { ...vectors.message.envelope, ct: `${vectors.message.envelope.ct.slice(0, -2)}AA` };
    await expect(openEnvelope(k, tampered, msgAad)).rejects.toBeInstanceOf(SyncEncError);
  });

  it('reproduces and opens the file blob vector', async () => {
    const k = await key();
    const aad = { workspaceId: vectors.workspace_id, objectId: vectors.object_id };
    const blob = await sealBlobWithNonceForVectors(k, 1, new TextEncoder().encode(vectors.file_blob.plaintext_utf8), aad,
      hexToBytes(vectors.message.nonce_hex));
    expect(bytesToHex(blob)).toBe(vectors.file_blob.blob_hex);
    expect(hasSyncBlobMagic(blob)).toBe(true);
    expect(parseSyncBlobHeader(blob).epoch).toBe(1);
    const opened = await openBlob(k, blob, aad);
    expect(dec.decode(opened.bytes)).toBe(vectors.file_blob.plaintext_utf8);
    await expect(openBlob(k, blob, { ...aad, objectId: vectors.channel_id })).rejects.toMatchObject({ code: 'sync_decrypt_failed' });
    await expect(openBlob(k, blob.slice(1), aad)).rejects.toMatchObject({ code: 'invalid_sync_blob' });
  });

  it('opens the NIP-44 key wrap for bob and rejects mismatched bindings', async () => {
    const wrap = vectors.key_wrap;
    const bob = rawSecretNip44(hexToBytes(vectors.bob.secret_key_hex));
    const raw = await unwrapWorkspaceKey({ decrypt: bob.decrypt, wrapperNpub: vectors.alice.npub, workspaceId: vectors.workspace_id, epoch: 1, wrappedKey: wrap.wrapped_key });
    expect(bytesToHex(raw)).toBe(vectors.workspace_key_epoch_1_hex);
    await expect(unwrapWorkspaceKey({ decrypt: bob.decrypt, wrapperNpub: vectors.alice.npub, workspaceId: vectors.workspace_id, epoch: 2, wrappedKey: wrap.wrapped_key }))
      .rejects.toMatchObject({ code: 'invalid_wrapped_key' });
    await expect(unwrapWorkspaceKey({ decrypt: bob.decrypt, wrapperNpub: vectors.alice.npub, workspaceId: vectors.channel_id, epoch: 1, wrappedKey: wrap.wrapped_key }))
      .rejects.toMatchObject({ code: 'invalid_wrapped_key' });
    const alice = rawSecretNip44(hexToBytes(vectors.alice.secret_key_hex), hexToBytes(wrap.nip44_nonce_hex));
    const rewrapped = await wrapWorkspaceKey({ encrypt: alice.encrypt, recipientNpub: vectors.bob.npub, workspaceId: vectors.workspace_id, epoch: 1, keyBytes: hexToBytes(vectors.workspace_key_epoch_1_hex) });
    expect(rewrapped).toBe(wrap.wrapped_key);
    expect(wrapKeyPlaintext(vectors.workspace_id, 1, hexToBytes(vectors.workspace_key_epoch_1_hex))).toBe(wrap.plaintext_utf8);
  });

  it('production seal uses a fresh nonce each time and never repeats ciphertext', async () => {
    const k = await key();
    const a = await sealEnvelope(k, 1, '{"v":1}', msgAad);
    const b = await sealEnvelope(k, 1, '{"v":1}', msgAad);
    expect(a.nonce).not.toBe(b.nonce);
    expect(a.ct).not.toBe(b.ct);
    expect(parseSyncEnvelope(a).epoch).toBe(1);
  });

  it('enforces canonical base64url and exact envelope keys', () => {
    expect(() => b64urlDecode('AA==')).toThrow(SyncEncError);
    expect(() => b64urlDecode('AB')).toThrow(SyncEncError); // non-zero trailing bits
    expect(b64urlEncode(b64urlDecode(vectors.message.envelope.ct))).toBe(vectors.message.envelope.ct);
    expect(() => parseSyncEnvelope({ ...vectors.message.envelope, extra: 1 })).toThrow(SyncEncError);
    expect(() => parseSyncEnvelope({ ...vectors.message.envelope, epoch: 0 })).toThrow(SyncEncError);
  });
});
