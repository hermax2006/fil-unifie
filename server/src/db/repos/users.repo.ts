import { get, run } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
}

export async function createUser(email: string, passwordHash: string): Promise<UserRow> {
  const id = randomBytes(16).toString('hex');
  const now = new Date().toISOString();
  await run(`
    INSERT INTO users (id, email, password_hash, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
  `, [id, email.toLowerCase(), passwordHash, now, now]);
  return (await findUserById(id))!;
}

export async function findUserByEmail(email: string): Promise<UserRow | undefined> {
  return get<UserRow>('SELECT * FROM users WHERE email = ?', [email.toLowerCase()]);
}

export async function findUserById(id: string): Promise<UserRow | undefined> {
  return get<UserRow>('SELECT * FROM users WHERE id = ?', [id]);
}

export async function updateUserPassword(userId: string, passwordHash: string): Promise<boolean> {
  const info = await run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [passwordHash, new Date().toISOString(), userId]);
  return info.changes > 0;
}
