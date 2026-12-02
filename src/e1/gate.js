import { createE1KeyStore } from './key-store.js';

// Isolated-pilot gate. Encryption is OFF unless the build explicitly sets
// VITE_E1_PILOT=1; production builds therefore keep the plaintext path
// byte-for-byte. Even when enabled, a workspace is only treated as encrypted
// after this device holds verified E1 state for it (or has observed encrypted
// rows from the server, which then refuses plaintext writes fail-closed).
// No auth imports here: this module also loads inside workers.
export function isE1PilotEnabled(env = import.meta.env) {
  return String(env?.VITE_E1_PILOT || '').trim() === '1';
}

let keyStore = null;

export function getE1KeyStore() {
  keyStore ||= createE1KeyStore();
  return keyStore;
}
