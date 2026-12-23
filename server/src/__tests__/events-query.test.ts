import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { all, run } from '../db/client.js';
import { addEventRow, countUnread, listEvents, markAllRead } from '../db/repos/events.repo.js';

const userId = `test-${randomUUID()}`;
const accountId = `acc-${userId}`;

beforeAll(async () => {
  const now = new Date().toISOString();
  await run('INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [userId, `${userId}@test.local`, 'x', now, now]);
  await run('INSERT INTO accounts (id, user_id, name, created_at) VALUES (?, ?, ?, ?)', [accountId, userId, 'test', now]);
});

async function add(over: Record<string, unknown>) {
  await addEventRow({
    id: randomUUID(),
    connector: 'webhook',
    accountId,
    kind: 'message',
    body: 'corps',
    occurredAt: '2026-01-01T09:00:00.000Z',
    receivedAt: '2026-01-01T09:00:00.000Z',
    userId,
    ...over,
  } as any);
}

afterEach(async () => {
  await run('DELETE FROM events WHERE user_id = ?', [userId]);
});

afterAll(async () => {
  await run('DELETE FROM accounts WHERE id = ?', [accountId]);
  await run('DELETE FROM users WHERE id = ?', [userId]);
});

describe('requêtes du fil', () => {
  it('recherche dans le titre, le corps et l’auteur', async () => {
    await add({ title: 'Rapport mensuel', body: 'chiffres', receivedAt: '2026-01-01T10:00:00.000Z' });
    await add({ title: 'Autre', body: 'contient alpha', receivedAt: '2026-01-01T11:00:00.000Z' });
    await add({ title: 'Message', body: 'rien', author: { name: 'Alice' }, receivedAt: '2026-01-01T12:00:00.000Z' });

    expect(await listEvents(10, userId, { search: 'rapport' })).toHaveLength(1);
    expect(await listEvents(10, userId, { search: 'alpha' })).toHaveLength(1);
    expect(await listEvents(10, userId, { search: 'alice' })).toHaveLength(1);
  });

  it('pagine avec le curseur before', async () => {
    await add({ body: 'un', receivedAt: '2026-01-01T10:00:00.000Z' });
    await add({ body: 'deux', receivedAt: '2026-01-01T11:00:00.000Z' });
    await add({ body: 'trois', receivedAt: '2026-01-01T12:00:00.000Z' });

    const page = await listEvents(10, userId, { before: '2026-01-01T11:30:00.000Z' });
    expect(page.map((e) => e.body)).toEqual(['deux', 'un']);
  });

  it('compte et marque tous les non-lus', async () => {
    await add({ body: 'a', receivedAt: '2026-01-01T10:00:00.000Z' });
    await add({ body: 'b', receivedAt: '2026-01-01T11:00:00.000Z' });

    expect(await countUnread(userId)).toBe(2);
    expect(await markAllRead(userId)).toBe(2);
    expect(await countUnread(userId)).toBe(0);
  });
});
