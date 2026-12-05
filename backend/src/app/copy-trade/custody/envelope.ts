import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/*
 * Envelope encryption da W1 (decisão 2026-10-20) — PURO, sem KMS: recebe a
 * DEK já em claro. Quem obtém/decifra a DEK é o `KeyVault`.
 *
 * Formato: iv(12) | tag(16) | ciphertext, AES-256-GCM. A AAD amarra o blob à
 * carteira (`w1:<userId>:<walletId>:v<versão>`): copiar o ciphertext de uma
 * linha para outra falha na autenticação em vez de assinar com a chave errada.
 */

export const ENVELOPE_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;

export function envelopeAad(userId: string, walletId: string, version = ENVELOPE_VERSION): Buffer {
  return Buffer.from(`w1:${userId}:${walletId}:v${version}`, 'utf8');
}

export function seal(plaintext: Uint8Array, dek: Buffer, aad: Buffer): Buffer {
  assertDek(dek);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dek, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]);
}

/** Lança se o blob, a DEK ou a AAD não baterem (GCM autentica os três). */
export function open(blob: Buffer, dek: Buffer, aad: Buffer): Buffer {
  assertDek(dek);
  if (blob.length <= IV_BYTES + TAG_BYTES) throw new Error('envelope: blob too short');
  const iv = blob.subarray(0, IV_BYTES);
  const tag = blob.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ct = blob.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', dek, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]);
}

/** Zera um buffer com segredo assim que ele deixa de ser necessário. */
export function wipe(...bufs: Array<Uint8Array | null | undefined>): void {
  for (const b of bufs) b?.fill(0);
}

function assertDek(dek: Buffer): void {
  if (dek.length !== DEK_BYTES) throw new Error('envelope: DEK must be 32 bytes');
}
