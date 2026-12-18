import { db } from '../client.js';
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
export function createPasswordResetToken(userId: string, ttlMinutes = 60): { token: string; expiresAt: string } {
  const token = randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + ttlMinutes * 60 * 1000).toISOString();
  // Un seul jeton actif à la fois par utilisateur.
  db.prepare('DELETE FROM password_reset_tokens WHERE user_id = ?').run(userId);
  db.prepare(`
    INSERT INTO password_reset_tokens (token_hash, user_id, expires_at, created_at)
    VALUES (?, ?, ?, ?)
  `).run(hashToken(token), userId, expiresAt, now.toISOString());
  return { token, expiresAt };
}

/** Renvoie l'utilisateur associé si le jeton est valide (non utilisé, non expiré). */
export function findValidPasswordReset(token: string): PasswordResetRow | undefined {
  if (!/^[a-f0-9]{64}$/i.test(token)) return undefined;
  const row = db.prepare('SELECT * FROM password_reset_tokens WHERE token_hash = ?').get(hashToken(token)) as PasswordResetRow | undefined;
  if (!row || row.used_at) return undefined;
  if (new Date(row.expires_at).getTime() < Date.now()) return undefined;
  return row;
}

/** Marque le jeton comme utilisé (à appeler dans la même transaction que le changement de mot de passe). */
export function consumePasswordReset(token: string): boolean {
  const info = db.prepare('UPDATE password_reset_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL').run(new Date().toISOString(), hashToken(token));
  return info.changes > 0;
}

export function purgeExpiredPasswordResets(): number {
  const info = db.prepare("DELETE FROM password_reset_tokens WHERE expires_at < datetime('now', '-1 day')").run();
  return info.changes;
}
