import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHmac } from 'node:crypto';
import { WebhookConnector } from '../connectors/webhook.connector.js';
import { TelegramConnector } from '../connectors/telegram.connector.js';
import { SlackConnector } from '../connectors/slack.connector.js';
import type { WebhookRequest } from '../connectors/base.connector.js';

function wr(headers: Record<string, string>, body: unknown): WebhookRequest {
  const raw = Buffer.from(JSON.stringify(body ?? {}));
  return { headers, rawBody: raw, body };
}

describe('WebhookConnector', () => {
  const c = new WebhookConnector();
  it('verifies x-webhook-secret', () => {
    expect(c.verifyWebhook(wr({ 'x-webhook-secret': 'abc' }, {}), 'abc')).toBe(true);
    expect(c.verifyWebhook(wr({ 'x-webhook-secret': 'wrong' }, {}), 'abc')).toBe(false);
    expect(c.verifyWebhook(wr({}, {}), 'abc')).toBe(false);
  });
  it('normalizes payload', () => {
    const ev = c.normalize(wr({}, { kind: 'message', body: 'hi', author: 'me', title: 't' }), 'acc');
    expect(ev).toHaveLength(1);
    expect(ev[0].connector).toBe('webhook');
    expect(ev[0].accountId).toBe('acc');
    expect(ev[0].kind).toBe('message');
    expect(ev[0].body).toBe('hi');
    expect(ev[0].author?.name).toBe('me');
  });
  it('normalise les métadonnées de pièces jointes', () => {
    const ev = c.normalize(wr({}, {
      body: 'avec pièce jointe',
      attachments: [
        { filename: 'a.pdf', contentType: 'application/pdf', size: 1234 },
        { filename: 'b.png' },
        { size: 10 },
      ],
    }), 'acc');
    expect(ev[0].attachments).toEqual([
      { filename: 'a.pdf', contentType: 'application/pdf', size: 1234 },
      { filename: 'b.png', contentType: undefined, size: undefined },
      { filename: 'pièce jointe', contentType: undefined, size: 10 },
    ]);
  });
});

describe('TelegramConnector', () => {
  const c = new TelegramConnector();
  it('verifies telegram secret header', () => {
    expect(c.verifyWebhook(wr({ 'x-telegram-bot-api-secret-token': 'tok' }, {}), 'tok')).toBe(true);
    expect(c.verifyWebhook(wr({ 'x-telegram-bot-api-secret-token': 'x' }, {}), 'tok')).toBe(false);
  });
  it('normalizes message update', () => {
    const body = { message: { message_id: 1, date: 1700000000, text: 'hello', from: { id: 7, first_name: 'A' } } };
    const ev = c.normalize(wr({}, body), 'acc');
    expect(ev).toHaveLength(1);
    expect(ev[0].externalId).toBe('tg:7:1');
    expect(ev[0].body).toBe('hello');
    expect(ev[0].author?.name).toBe('A');
  });
});

describe('SlackConnector', () => {
  const c = new SlackConnector();
  it('verifies slack HMAC signature', () => {
    const secret = 'signing-secret';
    const ts = String(Math.floor(Date.now() / 1000));
    const body = { type: 'event_callback' };
    const raw = Buffer.from(JSON.stringify(body));
    const base = `v0:${ts}:${raw.toString('utf8')}`;
    const sig = 'v0=' + createHmac('sha256', secret).update(base).digest('hex');
    expect(c.verifyWebhook({ headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': sig }, rawBody: raw, body }, secret)).toBe(true);
    expect(c.verifyWebhook({ headers: { 'x-slack-request-timestamp': ts, 'x-slack-signature': 'v0=bad' }, rawBody: raw, body }, secret)).toBe(false);
  });
  it('handles url_verification handshake', () => {
    expect(c.handshake(wr({}, { type: 'url_verification', challenge: 'abc' }))).toEqual({ challenge: 'abc' });
  });

  const event = (e: Record<string, unknown>) => ({ type: 'event_callback', event: e });

  it('normalise un message de canal', () => {
    const ev = c.normalize(wr({}, event({ type: 'message', channel: 'C1', user: 'U1', text: 'salut', ts: '1700000000.000100' })), 'acc');
    expect(ev).toHaveLength(1);
    expect(ev[0].externalId).toBe('slack:C1:1700000000.000100');
    expect(ev[0].kind).toBe('message');
    expect(ev[0].body).toBe('salut');
    expect(ev[0].occurredAt).toBe('2023-11-14T22:13:20.000Z');
  });

  it('ignore les messages de bots et les sous-types', () => {
    expect(c.normalize(wr({}, event({ type: 'message', text: 'bot', bot_id: 'B1', channel: 'C1', ts: '1' })), 'acc')).toHaveLength(0);
    expect(c.normalize(wr({}, event({ type: 'message', text: 'edit', subtype: 'message_changed', channel: 'C1', ts: '1' })), 'acc')).toHaveLength(0);
  });

  it('classe les mentions comme telles', () => {
    const ev = c.normalize(wr({}, event({ type: 'app_mention', channel: 'C1', user: 'U1', text: '<@B1> coucou', ts: '1700000000.000200' })), 'acc');
    expect(ev[0]?.kind).toBe('mention');
  });

  it('enrichit le nom d’auteur via users.info', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      ok: true,
      user: { name: 'hermann', real_name: 'Hermann K', profile: { display_name: 'Hermann', real_name: 'Hermann K' } },
    }))));
    const ev = c.normalize(wr({}, event({ type: 'message', channel: 'C1', user: 'U0CRLHDSD5M', text: 'salut', ts: '1700000000.000300' })), 'acc');
    const [out] = await c.enrich(ev, { accountId: 'acc', tokens: { accessToken: 'xoxb-test' } });
    expect(out.author?.name).toBe('Hermann');
    vi.unstubAllGlobals();
  });
});
