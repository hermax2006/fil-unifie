import { get, run } from '../client.js';
import { createHash, randomBytes } from 'node:crypto';

export interface PasswordResetRow {
  token_hash: string;
  user_id: string;
  expires_at: string;
  used_at: string | null;
  created_at: string;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** Crée un jeton à usage unique (1 h) et renvoie le jeton en clair (jamais stocké tel quel). */
export async function createPasswordResetToken(userId: string, ttlMinutes = 60): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
  // Un seul jeton actif à la fois par utilisateur.
  await run('DELETE FROM password_reset_tokens WHERE user_id = ?', [userId]);
  await run(`
    INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `, [hashToken(token), userId, expiresAt, now.toISOString()]);
  return { token, expiresAt };
}

/** Renvoie le jeton si valide (non utilisé, non expiré). */
export async function findValidPasswordReset(token: string): Promise<PasswordResetRow | undefined> {
  if (!/^[a-f0-9]{64}$/i.test(token)) return undefined;
  const row = await get<PasswordResetRow>('SELECT * FROM password_reset_tokens WHERE token_hash = ?', [hashToken(token)]);
  if (!row || row.used_at) return undefined;
  if (new Date(row.expires_at).getTime() < Date.now()) return undefined;
  return row;
}

export async function consumePasswordReset(token: string): Promise<boolean> {
  const info = await run('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL', [new Date().toISOString(), hashToken(token)]);
  return info.changes > 0;
}

export async function purgeExpiredPasswordResets(): Promise<number> {
  const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const info = await run('DELETE FROM password_reset_tokens WHERE expires_at < ?', [cutoff]);
  return info.changes;
}
