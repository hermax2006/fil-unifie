import { get, run } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface SessionRow {
  id: string;
  user_id: string;
  expires_at: string;
}

export async function createSession(userId: string, ttlDays = 7): Promise<SessionRow> {
  const id = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + ttlDays * 24 * 60 * 60 * 1000).toISOString();
  await run('INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', [id, userId, expiresAt]);
  return { id, user_id: userId, expires_at: expiresAt };
}

export async function getSession(sessionId: string): Promise<SessionRow | undefined> {
  const row = await get<SessionRow>('SELECT * FROM sessions WHERE id = ?', [sessionId]);
  if (!row) return undefined;
  if (new Date(row.expires_at) < new Date()) {
    await run('DELETE FROM sessions WHERE id = ?', [sessionId]);
    return undefined;
  }
  return row;
}

export async function deleteSession(sessionId: string): Promise<void> {
  await run('DELETE FROM sessions WHERE id = ?', [sessionId]);
}

export async function deleteSessionsForUser(userId: string): Promise<void> {
  await run('DELETE FROM sessions WHERE user_id = ?', [userId]);
}
