import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createOutbound, bumpOutboundAttempts, markOutboundFailed, listRetryableOutbound, markOutboundSent } from '../db/repos/outbound.repo.js';
import { retryPendingOutbound } from '../outbound/retry.js';
import { findOrCreateAccountForUser } from '../db/repos/accounts.repo.js';
import { createUser } from '../db/repos/users.repo.js';
import { addEventRow } from '../db/repos/events.repo.js';
import { all, get, run } from '../db/client.js';
import { randomUUID } from 'node:crypto';

/**
 * Attention : les tests partagent la base du serveur. On ne compare jamais
 * « tout le tableau » (l'utilisateur a peut-être des réponses en attente),
 * on cherche toujours NOS lignes par id, et on nettoie en afterAll.
 */
describe('Retry des réponses sortantes', () => {
  let accountId: string;
  let eventId: string;
  let userId: string;
  const ids: string[] = [];

  async function aged(id: string, minutesAgo: number) {
    await run('UPDATE outbound_messages SET created_at = ? WHERE id = ?', [new Date(Date.now() - minutesAgo * 60 * 1000).toISOString(), id]);
  }

  beforeAll(async () => {
    // Nettoyage des reliquats d'anciens runs de CE test uniquement :
    //  - comptes de test retry-*/repro-manual-*  -> leurs réponses sortantes
    //  - événements de test (external_id retry-test-*) -> avec user_id NULL ils
    //    pollueraient countUnread de tous les autres tests.
    await run(`DELETE FROM outbound_messages WHERE account_id IN (
        SELECT a.id FROM accounts a JOIN users u ON u.id = a.user_id
        WHERE u.email LIKE 'retry-%@test.local' OR u.email LIKE 'repro-manual-%'
      )`);
    await run(`DELETE FROM event_attachments WHERE event_id IN (
      SELECT id FROM events WHERE external_id LIKE 'retry-test-%' OR external_id LIKE 'repro-%@x'
    )`);
    await run(`DELETE FROM events WHERE external_id LIKE 'retry-test-%' OR external_id LIKE 'repro-%@x'`);
    const suffix = Date.now();
    const user = await createUser(`retry-${suffix}@test.local`, 'hash');
    userId = user.id;
    accountId = (await findOrCreateAccountForUser(user.id)).id;
    eventId = randomUUID();
    await addEventRow({
      id: eventId,
      connector: 'imap',
      accountId,
      // user_id explicite : un événement sans user compte comme non-lu pour tout le monde.
      userId,
      externalId: `retry-test-${suffix}@test.local`,
      kind: 'message',
      title: 'Test retry',
      body: 'corps',
      occurredAt: new Date().toISOString(),
      receivedAt: new Date().toISOString(),
    });
  });

  afterAll(async () => {
    // Nettoyage : on ne laisse rien de retentable derrière nous.
    if (ids.length) await run(`DELETE FROM outbound_messages WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    await run('DELETE FROM events WHERE id = ?', [eventId]);
    await run('DELETE FROM accounts WHERE user_id = ?', [userId]);
    await run('DELETE FROM users WHERE id = ?', [userId]);
  });

  it('les réponses récentes (< 2 min) ne sont pas reprises tout de suite', async () => {
    const id = await createOutbound({ eventId, connectionId: 'conn-x', accountId, to: ['a@b.c'], subject: 'Re: x', body: 'yo' });
    ids.push(id);
    expect((await listRetryableOutbound()).find((r) => r.id === id)).toBeUndefined();
  });

  it('une réponse échouée de plus de 2 min devient retentable, jusqu’à 3 essais', async () => {
    const id = await createOutbound({ eventId, connectionId: 'conn-x', accountId, to: ['a@b.c'], subject: 'Re: x', body: 'yo' });
    ids.push(id);
    await markOutboundFailed(id, 'SMTP indisponible');
    await aged(id, 10);

    expect((await listRetryableOutbound()).find((r) => r.id === id)).toBeDefined();

    // Connexion 'conn-x' inexistante : échec définitif, essais épuisés d'office.
    await retryPendingOutbound();
    const row = await get<any>('SELECT attempts, status FROM outbound_messages WHERE id = ?', [id]);
    expect(row.status).toBe('failed');
    expect(row.attempts).toBe(3);
    expect((await listRetryableOutbound()).find((r) => r.id === id)).toBeUndefined();
  });

  it('les envois réussis ne sont jamais retentés', async () => {
    const id = await createOutbound({ eventId, connectionId: 'conn-x', accountId, to: ['a@b.c'], subject: 'Re: x', body: 'yo' });
    ids.push(id);
    await markOutboundSent(id, 'msg-1');
    await aged(id, 30);
    expect((await listRetryableOutbound()).find((r) => r.id === id)).toBeUndefined();
  });
});
