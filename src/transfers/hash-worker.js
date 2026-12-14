import { createSHA256 } from 'hash-wasm';
import { bytesToHex } from '@noble/hashes/utils.js';

self.onmessage = async ({ data: { file, partBytes } }) => {
  try {
    const full = await createSHA256();
    const parts = [];
    for (let start = 0; start < file.size; start += partBytes) {
      const bytes = new Uint8Array(await file.slice(start, start + partBytes).arrayBuffer());
      full.update(bytes);
      parts.push(bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))));
    }
    self.postMessage({ digest: full.digest('hex'), parts });
  } catch {
    self.postMessage(null);
  }
};
