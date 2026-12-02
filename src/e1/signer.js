import { E1_ERROR_CODES, E1_PROTOCOLS, E1Error, encodeJ, verifyE1EventEnvelope } from './sdk.js';

/**
 * E1 events are signed by the same identity that authenticates the request
 * (M[4] must equal the NIP-98 actor). The web client never sees a secret key
 * for NIP-07/bunker sessions, so signing goes through an injected signer:
 *
 *   { pubkeyHex: string, signEvent(template) => Promise<Event> }
 *
 * The SDK's `signE1Event` needs raw secret bytes; this builds the same exact
 * template (kind, single protocol tag, compact J content) and then re-verifies
 * the returned event with the SDK's uncached envelope verifier.
 */
export async function signE1EventWithSigner(signer, protocolTag, payload, createdAt) {
  const spec = E1_PROTOCOLS[protocolTag];
  if (!spec) throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Unknown E1 protocol tag ${protocolTag}`);
  if (!signer || typeof signer.signEvent !== 'function' || !/^[0-9a-f]{64}$/.test(signer.pubkeyHex || '')) {
    throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, 'No signer is available for this account');
  }
  if (!Number.isInteger(createdAt) || createdAt <= 0) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'createdAt must be positive integer unix seconds');
  }
  if (payload[0] !== spec.label || payload[1] !== spec.version) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, `Payload label/version mismatch for ${protocolTag}`);
  }
  const template = {
    kind: spec.kind,
    created_at: createdAt,
    tags: [['protocol', spec.tag]],
    content: encodeJ(payload),
    pubkey: signer.pubkeyHex,
  };
  const signed = await signer.signEvent(template);
  // Copy only NIP-01 fields so a signer cannot smuggle a cached verification flag.
  const event = signed && {
    id: signed.id,
    pubkey: signed.pubkey,
    created_at: signed.created_at,
    kind: signed.kind,
    tags: signed.tags,
    content: signed.content,
    sig: signed.sig,
  };
  if (!event || event.pubkey !== signer.pubkeyHex) {
    throw new E1Error(E1_ERROR_CODES.AUTHORITY_CHANGED, 'Signer returned a different identity than the active account');
  }
  if (event.content !== template.content || event.created_at !== createdAt || event.kind !== spec.kind) {
    throw new E1Error(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Signer altered the E1 event template');
  }
  verifyE1EventEnvelope(event, protocolTag);
  return event;
}
