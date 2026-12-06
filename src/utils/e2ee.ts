import type { DecryptedPIIFields } from '../types/paygo';

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

// Deterministic salt derived from project context for PBKDF2 key derivation
const VAULT_SALT = ENCODER.encode('korapay-paygo-e2ee-vault-v1');

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export async function deriveVaultKey(passphrase: string): Promise<{ key: CryptoKey; fingerprint: string }> {
  const material = await window.crypto.subtle.importKey(
    'raw',
    ENCODER.encode(passphrase),
    { name: 'PBKDF2' },
    false,
    ['deriveKey', 'deriveBits']
  );

  const key = await window.crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: VAULT_SALT,
      iterations: 120000,
      hash: 'SHA-256',
    },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );

  const fpBits = await window.crypto.subtle.digest('SHA-256', ENCODER.encode(`fp:${passphrase}`));
  const fpBytes = new Uint8Array(fpBits).slice(0, 6);
  const fingerprint = Array.from(fpBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .toUpperCase();

  return { key, fingerprint };
}

export async function encryptBorrowerPII(
  fields: DecryptedPIIFields,
  passphrase: string
): Promise<{ encryptedPayload: string; iv: string; keyFingerprint: string }> {
  const { key, fingerprint } = await deriveVaultKey(passphrase);
  const ivBytes = window.crypto.getRandomValues(new Uint8Array(12));
  const plaintext = ENCODER.encode(JSON.stringify(fields));

  const ciphertextBuffer = await window.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: ivBytes },
    key,
    plaintext
  );

  return {
    encryptedPayload: toBase64(new Uint8Array(ciphertextBuffer)),
    iv: toBase64(ivBytes),
    keyFingerprint: fingerprint,
  };
}

export async function decryptBorrowerPII(
  encryptedPayload: string,
  iv: string,
  passphrase: string
): Promise<DecryptedPIIFields> {
  const { key } = await deriveVaultKey(passphrase);
  const ivBytes = fromBase64(iv);
  const cipherBytes = fromBase64(encryptedPayload);

  const plainBuffer = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: ivBytes as unknown as BufferSource },
    key,
    cipherBytes as unknown as BufferSource
  );

  const json = DECODER.decode(plainBuffer);
  return JSON.parse(json) as DecryptedPIIFields;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await window.crypto.subtle.digest('SHA-256', ENCODER.encode(input));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, 24);
}

export function maskNationalId(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
}

export function maskPhoneNumber(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 4) return '****';
  return `${clean.slice(0, Math.min(4, clean.length - 4))}****${clean.slice(-4)}`;
}
