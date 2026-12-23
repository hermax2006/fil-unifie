import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { all, run } from '../db/client.js';
import { createConnection, deleteConnection } from '../db/repos/connections.repo.js';

const userId = `test-${randomUUID()}`;
const accountId = `acc-${userId}`;
const ids: string[] = [];

beforeAll(async () => {
  const now = new Date().toISOString();
  await run('INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [userId, `${userId}@test.local`, 'x', now, now]);
  await run('INSERT INTO accounts (id, user_id, name, created_at) VALUES (?, ?, ?, ?)', [accountId, userId, 'test', now]);
});

afterAll(async () => {
  for (const id of ids.splice(0)) await deleteConnection(id, accountId);
  await run('DELETE FROM accounts WHERE id = ?', [accountId]);
  await run('DELETE FROM users WHERE id = ?', [userId]);
});

describe('plusieurs connexions par connecteur', () => {
  it('crée deux connexions IMAP distinctes puis les supprime', async () => {
    const id1 = await createConnection(accountId, 'imap', { host: 'imap.example.com', user: 'u1' });
    const id2 = await createConnection(accountId, 'imap', { host: 'imap2.example.com', user: 'u2' });
    ids.push(id1, id2);

    expect(id1).not.toBe(id2);
    const rows = await all<{ id: string }>('SELECT id FROM connector_connections WHERE account_id = ? AND connector_id = ?', [accountId, 'imap']);
    expect(rows.map((r) => r.id).sort()).toEqual([id1, id2].sort());

    expect(await deleteConnection(id1, accountId)).toBe(true);
    expect(await deleteConnection(id1, accountId)).toBe(false);
    const rest = await all('SELECT id FROM connector_connections WHERE id = ?', [id1]);
    expect(rest).toHaveLength(0);
  });
});
