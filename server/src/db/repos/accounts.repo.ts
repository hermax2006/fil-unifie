import { all, get, run } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface AccountRow {
  id: string;
  user_id: string;
  name: string;
  created_at: string;
}

export async function createAccount(userId: string, name = 'Mon compte'): Promise<AccountRow> {
  const id = randomBytes(16).toString('hex');
  const now = new Date().toISOString();
  await run('INSERT INTO accounts (id, user_id, name, created_at) VALUES (?, ?, ?, ?)', [id, userId, name, now]);
  return { id, user_id: userId, name, created_at: now };
}

export async function findOrCreateAccountForUser(userId: string, name = 'Mon compte'): Promise<AccountRow> {
  const existing = await get<AccountRow>('SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at ASC LIMIT 1', [userId]);
  if (existing) return existing;
  return createAccount(userId, name);
}

export async function findAccountById(id: string): Promise<AccountRow | undefined> {
  return get<AccountRow>('SELECT * FROM accounts WHERE id = ?', [id]);
}

export async function listAccountsForUser(userId: string): Promise<AccountRow[]> {
  return all<AccountRow>('SELECT * FROM accounts WHERE user_id = ? ORDER BY created_at ASC', [userId]);
}
