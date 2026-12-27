import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImapConnector, formatUidCursor, parseUidCursor, replySubject } from '../connectors/imap.connector.js';
import { registry } from '../connectors/registry.js';

afterEach(() => vi.unstubAllGlobals());

describe('ImapConnector', () => {
  it('exige host, user puis tokens.pass', async () => {
    const connector = new ImapConnector();
    await expect(connector.poll({ accountId: 'a', config: {}, tokens: null }))
      .rejects.toThrow(/config\.host/);
    await expect(connector.poll({ accountId: 'a', config: { host: 'imap.example.com' }, tokens: null }))
      .rejects.toThrow(/config\.user/);
    await expect(connector.poll({ accountId: 'a', config: { host: 'imap.example.com', user: 'u' }, tokens: null }))
      .rejects.toThrow(/tokens\.pass/);
  });

  it('prépare le sujet de réponse sans empiler Re:', () => {
    expect(replySubject('Bonjour')).toBe('Re: Bonjour');
    expect(replySubject('Re: Bonjour')).toBe('Re: Bonjour');
    expect(replySubject('RE : Bonjour')).toBe('RE : Bonjour');
    expect(replySubject()).toBe('Re: (sans objet)');
  });

  it('refuse une réponse sans configuration SMTP', async () => {
    const connector = new ImapConnector();
    await expect(connector.reply({ accountId: 'a', config: {}, tokens: null, to: ['x@y.z'], body: 'hi' }))
      .rejects.toThrow(/SMTP/);
    await expect(connector.reply({ accountId: 'a', config: { host: 'imap.example.com', user: 'u' }, tokens: null, to: ['x@y.z'], body: 'hi' }))
      .rejects.toThrow(/mot de passe/);
  });

  it('sérialise et relit un curseur UID par dossier', () => {
    const cursor = formatUidCursor('123456', 42);
    expect(cursor).toBe('uid:123456:42');
    expect(parseUidCursor(cursor)).toEqual({ uidValidity: '123456', lastUid: 42 });
    expect(parseUidCursor(formatUidCursor('9', 0))).toEqual({ uidValidity: '9', lastUid: 0 });
  });

  it('ignore les anciens curseurs date et les curseurs invalides', () => {
    expect(parseUidCursor(undefined)).toBeUndefined();
    expect(parseUidCursor('2026-12-18T10:00:00.000Z')).toBeUndefined();
    expect(parseUidCursor('uid:')).toBeUndefined();
    expect(parseUidCursor('uid:abc')).toBeUndefined();
    expect(parseUidCursor('uid:abc:-1')).toBeUndefined();
    expect(parseUidCursor('uid:abc:1.5')).toBeUndefined();
    expect(parseUidCursor('uid::5')).toBeUndefined();
  });

  it('est disponible dans le registre', () => {
    expect(registry.get('imap')?.info.status).toBe('available');
  });

  it('répond via l’API Gmail (HTTPS) pour un compte Google OAuth', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ id: 'gmail-msg-123' }), { status: 200 });
    }));

    const connector = new ImapConnector();
    const result = await connector.reply({
      accountId: 'a',
      config: { host: 'imap.gmail.com', user: 'moi@gmail.com' },
      tokens: { authType: 'oauth2', provider: 'google', accessToken: 'jeton-test' },
      to: ['dest@example.com'],
      subject: 'Re: Test Gmail',
      body: 'Bonjour via API Gmail',
      inReplyTo: '<orig@example.com>',
      references: ['<orig@example.com>'],
    });

    expect(result.messageId).toBe('gmail-msg-123');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer jeton-test');
    const body = JSON.parse(String(calls[0].init?.body)) as { raw: string };
    const raw = Buffer.from(body.raw, 'base64url').toString('utf8');
    expect(raw).toContain('To: dest@example.com');
    expect(raw).toContain('In-Reply-To: <orig@example.com>');
    expect(raw).toContain('References: <orig@example.com>');
    expect(raw).toContain('Bonjour via API Gmail');
  });

  it('remonte une erreur lisible de l’API Gmail', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Invalid Credentials' } }), { status: 401 })));
    const connector = new ImapConnector();
    await expect(connector.reply({
      accountId: 'a',
      config: { host: 'imap.gmail.com', user: 'moi@gmail.com' },
      tokens: { authType: 'oauth2', provider: 'google', accessToken: 'mauvais' },
      to: ['dest@example.com'],
      body: 'test',
    })).rejects.toThrow(/Gmail API : Invalid Credentials/);
  });
});
