import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { run } from '../db/client.js';
import { addEventRow, getEventThread, listEvents } from '../db/repos/events.repo.js';
import {
  deriveThreadId,
  imapThreadId,
  normalizeSubject,
  resolveThreadId,
  slackThreadId,
  telegramThreadId,
} from '../utils/threads.js';
import { TelegramConnector } from '../connectors/telegram.connector.js';
import { SlackConnector } from '../connectors/slack.connector.js';

const userId = `test-${randomUUID()}`;
const otherUserId = `test-${randomUUID()}`;
const accountId = `acc-${userId}`;
const otherAccountId = `acc-${otherUserId}`;

beforeAll(async () => {
  const now = new Date().toISOString();
  for (const [uid, acc] of [[userId, accountId], [otherUserId, otherAccountId]]) {
    await run('INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [uid, `${uid}@test.local`, 'x', now, now]);
    await run('INSERT INTO accounts (id, user_id, name, created_at) VALUES (?, ?, ?, ?)', [acc, uid, 'test', now]);
  }
});

afterEach(async () => {
  await run('DELETE FROM events WHERE user_id IN (?, ?)', [userId, otherUserId]);
});

afterAll(async () => {
  await run('DELETE FROM accounts WHERE id IN (?, ?)', [accountId, otherAccountId]);
  await run('DELETE FROM users WHERE id IN (?, ?)', [userId, otherUserId]);
});

async function add(over: Record<string, unknown> = {}) {
  const id = randomUUID();
  await addEventRow({
    id,
    connector: 'imap',
    accountId,
    connectionId: 'conn-imap',
    kind: 'message',
    body: 'corps',
    occurredAt: '2026-01-01T09:00:00.000Z',
    receivedAt: '2026-01-01T09:00:00.000Z',
    userId,
    ...over,
  } as any);
  return id;
}

describe('clés de conversation', () => {
  it('normalise les préfixes de réponse/transfert', () => {
    expect(normalizeSubject('Re: Fwd:  Budget 2026 ')).toBe('budget 2026');
    expect(normalizeSubject('RE: RE: Budget 2026')).toBe('budget 2026');
    expect(normalizeSubject('(sans objet)')).toBe('');
    expect(normalizeSubject('  ')).toBe('');
  });

  it('regroupe les mails par boîte + sujet normalisé', () => {
    const a = imapThreadId('conn-1', 'Re: Budget 2026');
    expect(a).toBe(imapThreadId('conn-1', 'Budget 2026'));
    expect(a).not.toBe(imapThreadId('conn-2', 'Budget 2026'));
    expect(imapThreadId('conn-1', 'sans objet')).toBeUndefined();
  });

  it('construit les clés Telegram et Slack', () => {
    expect(telegramThreadId('5345')).toBe('tg:5345');
    expect(telegramThreadId('5345', 12)).toBe('tg:5345:12');
    expect(slackThreadId('C1', '10.1')).toBe('slack:C1:10.1');
    expect(slackThreadId('C1', '10.2', '10.1')).toBe('slack:C1:10.1');
  });

  it('dérive la clé des anciennes lignes sans thread_id', () => {
    expect(deriveThreadId({ connector: 'imap', connectionId: 'conn-1', title: 'Re: Budget 2026' }))
      .toBe(imapThreadId('conn-1', 'Budget 2026'));
    expect(deriveThreadId({ connector: 'telegram', externalId: 'tg:987654321:42' })).toBe('tg:987654321');
    expect(deriveThreadId({ connector: 'telegram', author: { id: '999' } })).toBe('tg:999');
    expect(deriveThreadId({ connector: 'slack', externalId: 'slack:C1:1700000000.000100' }))
      .toBe('slack:C1:1700000000.000100');
    expect(deriveThreadId({ connector: 'webhook', externalId: 'x' })).toBeUndefined();
    expect(resolveThreadId({ connector: 'telegram', threadId: 'tg:1:2', externalId: 'tg:1:99' })).toBe('tg:1:2');
  });

  it('les connecteurs Telegram et Slack posent le threadId', () => {
    const tg = new TelegramConnector();
    const tgEvents = tg.normalize({
      headers: {},
      rawBody: Buffer.from(''),
      body: {
        update_id: 1,
        message: {
          message_id: 5,
          date: 1700000000,
          chat: { id: 123, type: 'supergroup' },
          from: { id: 7, first_name: 'A' },
          text: 'hello',
          message_thread_id: 44,
        },
      },
    } as any, 'acc');
    expect(tgEvents[0].threadId).toBe('tg:123:44');

    const slack = new SlackConnector();
    const root = slack.normalize({
      headers: {},
      rawBody: Buffer.from(''),
      body: { type: 'event_callback', event: { type: 'message', channel: 'C1', user: 'U1', text: 'root', ts: '10.1' } },
    } as any, 'acc');
    expect(root[0].threadId).toBe('slack:C1:10.1');
    const reply = slack.normalize({
      headers: {},
      rawBody: Buffer.from(''),
      body: { type: 'event_callback', event: { type: 'message', channel: 'C1', user: 'U2', text: 'réponse', ts: '10.2', thread_ts: '10.1' } },
    } as any, 'acc');
    expect(reply[0].threadId).toBe('slack:C1:10.1');
    expect(reply[0].externalId).toBe('slack:C1:10.2');
  });
});

describe('conversations en base', () => {
  it('stocke et renvoie threadId dans le fil', async () => {
    const threadId = imapThreadId('conn-imap', 'Budget 2026');
    await add({ id: 't1', title: 'Budget 2026', threadId, receivedAt: '2026-01-01T10:00:00.000Z' });
    const events = await listEvents(10, userId, { connector: 'imap' });
    expect(events[0].threadId).toBe(threadId);
  });

  it('renvoie les messages d’un fil triés du plus ancien au plus récent', async () => {
    const threadId = imapThreadId('conn-imap', 'Projet');
    await add({ title: 'Re: Projet', body: 'deux', threadId, occurredAt: '2026-01-02T10:00:00.000Z', receivedAt: '2026-01-02T10:00:00.000Z' });
    const first = await add({ title: 'Projet', body: 'un', threadId, occurredAt: '2026-01-01T10:00:00.000Z', receivedAt: '2026-01-01T10:00:00.000Z' });
    await add({ title: 'Autre sujet', body: 'hors fil', threadId: imapThreadId('conn-imap', 'Autre sujet') });
    await add({ title: 'Projet', body: 'autre user', threadId, userId: otherUserId, accountId: otherAccountId });

    const thread = await getEventThread(first, userId);
    expect(thread.every((e) => e.threadId === threadId)).toBe(true);
    expect(thread.map((e) => e.body)).toEqual(['un', 'deux']);
    expect(thread.some((e) => e.id === first)).toBe(true);
  });

  it('rapproche les anciennes lignes sans thread_id stocké (IMAP et Telegram)', async () => {
    const old1 = await add({ title: 'Re: Facture', body: 'ancien 1', receivedAt: '2026-01-01T10:00:00.000Z' });
    const old2 = await add({ title: 'Facture', body: 'ancien 2', receivedAt: '2026-01-02T10:00:00.000Z' });
    await run('UPDATE events SET thread_id = NULL WHERE id IN (?, ?)', [old1, old2]);

    const thread = await getEventThread(old1, userId);
    expect(thread.map((e) => e.id).sort()).toEqual([old1, old2].sort());

    const tg1 = await add({ connector: 'telegram', connectionId: 'conn-tg', externalId: 'tg:555:1', body: 'salut', receivedAt: '2026-01-01T10:00:00.000Z' });
    const tg2 = await add({ connector: 'telegram', connectionId: 'conn-tg', externalId: 'tg:555:2', body: 'ça va', receivedAt: '2026-01-01T10:05:00.000Z' });
    await run('UPDATE events SET thread_id = NULL WHERE id IN (?, ?)', [tg1, tg2]);

    const tgThread = await getEventThread(tg1, userId);
    expect(tgThread.map((e) => e.body)).toEqual(['salut', 'ça va']);
  });

  it('renvoie le seul message quand il n’a pas de conversation', async () => {
    const id = await add({ connector: 'webhook', connectionId: null, title: 'Alerte', body: 'unique' });
    const thread = await getEventThread(id, userId);
    expect(thread.map((e) => e.id)).toEqual([id]);
    expect(await getEventThread('inconnu', userId)).toEqual([]);
  });
});
