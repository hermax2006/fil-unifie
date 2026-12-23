import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

/**
 * Décode TOKEN_ENC_KEY : 64 caractères hexadécimaux (openssl rand -hex 32)
 * ou base64 correspondant à 32 octets (openssl rand -base64 32).
 */
export function parseTokenKey(raw: string | undefined): Buffer {
  const value = raw?.trim();
  if (!value) throw new Error('TOKEN_ENC_KEY manquante (64 hex ou base64 de 32 octets).');
  let buf: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(value)) {
    buf = Buffer.from(value, 'hex');
  } else {
    buf = Buffer.from(value, 'base64');
  }
  if (buf.length !== 32) {
    throw new Error('TOKEN_ENC_KEY invalide : 32 octets attendus (64 caractères hex ou base64).');
  }
  return buf;
}

export function isValidTokenKey(raw: string | undefined): boolean {
  try {
    parseTokenKey(raw);
    return true;
  } catch {
    return false;
  }
}

/** Chiffrement AES-256-GCM des tokens OAuth avant stockage. */
function key(): Buffer {
  return parseTokenKey(process.env.TOKEN_ENC_KEY);
}

/** Retourne base64( iv[12] | tag[16] | texte chiffré ). */
export function encryptToken(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
}

export function decryptToken(payload: string): string {
  const buf = Buffer.from(payload, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8');
}
