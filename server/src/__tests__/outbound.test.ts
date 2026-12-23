import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { get, run } from '../db/client.js';
import { createOutbound, markOutboundFailed, markOutboundSent, listOutboundForEvent, listOutboundForAccounts } from '../db/repos/outbound.repo.js';

const ids: string[] = [];

afterEach(async () => {
  for (const id of ids.splice(0)) {
    await run('DELETE FROM outbound_messages WHERE id = ?', [id]);
  }
});

describe('outbound_messages', () => {
  it('enregistre une réponse envoyée', async () => {
    const id = await createOutbound({
      accountId: 'acc-test',
      to: ['dest@example.com'],
      subject: 'Re: Test',
      body: 'Bonjour',
    });
    ids.push(id);
    await markOutboundSent(id, '<msg@example.com>');

    const row = await get<any>('SELECT status, provider_message_id FROM outbound_messages WHERE id = ?', [id]);
    expect(row.status).toBe('sent');
    expect(row.provider_message_id).toBe('<msg@example.com>');
  });

  it('liste l historique par événement et par compte', async () => {
    const eventId = `evt-${randomUUID()}`;
    // Compte unique : les tests tournent sur la vraie base, un run interrompu
    // peut laisser des lignes derrière lui.
    const accountId = `acc-list-${randomUUID()}`;
    const id = await createOutbound({ eventId, accountId, to: ['a@b.c'], subject: 'Re: X', body: 'ok' });
    ids.push(id);
    await markOutboundSent(id, '<m@example.com>');

    expect(await listOutboundForEvent(eventId)).toHaveLength(1);
    expect((await listOutboundForEvent(eventId))[0].status).toBe('sent');
    expect(await listOutboundForAccounts([accountId])).toHaveLength(1);
    expect(await listOutboundForAccounts(['autre-compte'])).toHaveLength(0);
  });

  it('enregistre un échec', async () => {
    const id = await createOutbound({ accountId: 'acc-test', to: ['dest@example.com'], body: 'Bonjour' });
    ids.push(id);
    await markOutboundFailed(id, 'SMTP refusé');

    const row = await get<any>('SELECT status, error FROM outbound_messages WHERE id = ?', [id]);
    expect(row.status).toBe('failed');
    expect(row.error).toBe('SMTP refusé');
  });
});
