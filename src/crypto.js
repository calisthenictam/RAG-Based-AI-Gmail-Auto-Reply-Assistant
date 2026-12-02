// AES-GCM encryption for the Gmail refresh token stored in D1.
// The key lives only in the TOKEN_ENCRYPTION_KEY secret, so a database export alone
// cannot be used to read the mailbox.

import { bytesToBase64, base64ToBytes } from './text.js';

async function importKey(secret) {
  if (!secret || secret.length < 16) throw new Error('TOKEN_ENCRYPTION_KEY secret is missing or shorter than 16 characters');
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
  return crypto.subtle.importKey('raw', hash, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

export async function encryptString(secret, plaintext) {
  const key = await importKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)));
  return `${bytesToBase64(iv)}.${bytesToBase64(ct)}`;
}

export async function decryptString(secret, payload) {
  const key = await importKey(secret);
  const [ivB64, ctB64] = String(payload).split('.');
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: base64ToBytes(ivB64) }, key, base64ToBytes(ctB64));
  return new TextDecoder().decode(pt);
}

export function randomToken(bytes = 24) {
  return bytesToBase64(crypto.getRandomValues(new Uint8Array(bytes))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' })[c]);
}

/** Constant-time string comparison (for the admin token). */
export function safeEqual(a, b) {
  const x = new TextEncoder().encode(String(a));
  const y = new TextEncoder().encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
