import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSummaryPrompt, buildDraftPrompt } from '../ai/prompts.js';

const baseEvent = {
  id: 'e1',
  connector: 'imap',
  title: 'Devis client',
  body: 'Peux-tu confirmer le prix pour 10 licences ?',
  author: { id: 'a@b.c', name: 'Alice' },
  occurredAt: '2026-12-03T09:00:00.000Z',
};

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Prompts IA', () => {
  it('borne et formate le résumé des non-lus', () => {
    const events = Array.from({ length: 40 }, (_, i) => ({
      ...baseEvent,
      id: `e${i}`,
      title: `Sujet ${i}`,
      body: `Message ${i}`,
    }));
    const prompt = buildSummaryPrompt(events as any);
    expect(prompt.included).toBeLessThanOrEqual(30);
    expect(prompt.user).toContain('[imap]');
    expect(prompt.user).toContain('Sujet 0');
    expect(prompt.system).toMatch(/français/i);
  });

  it('prépare un brouillon avec le contenu du message', () => {
    const prompt = buildDraftPrompt(baseEvent as any);
    expect(prompt.user).toContain('Devis client');
    expect(prompt.user).toContain('10 licences');
    expect(prompt.user).toContain('Alice');
    expect(prompt.system).toMatch(/même langue/i);
  });
});

describe('Client IA (compatible OpenAI)', () => {
  it('est disponible avec AI_API_KEY et appelle /chat/completions', async () => {
    vi.stubEnv('AI_API_KEY', 'test-key');
    vi.stubEnv('AI_BASE_URL', 'https://api.example.com/v1/');
    vi.stubEnv('AI_MODEL', 'modele-test');
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: '  Bonjour  ' } }],
    })));
    vi.stubGlobal('fetch', fetchMock);
    const { aiConfigured, chat } = await import('../ai/client.js');
    expect(aiConfigured()).toBe(true);
    await expect(chat([{ role: 'user', content: 'salut' }])).resolves.toBe('Bonjour');
    const [url, init] = fetchMock.mock.calls[0] as any;
    expect(url).toBe('https://api.example.com/v1/chat/completions');
    expect(JSON.parse(init.body).model).toBe('modele-test');
  });

  it('n’est pas disponible sans clé', async () => {
    vi.stubEnv('AI_API_KEY', '');
    vi.stubEnv('OPENAI_API_KEY', '');
    const { aiConfigured } = await import('../ai/client.js');
    expect(aiConfigured()).toBe(false);
  });

  it('remonte l’erreur du fournisseur', async () => {
    vi.stubEnv('AI_API_KEY', 'test-key');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ error: { message: 'quota dépassé' } }),
      { status: 429 },
    )));
    const { chat } = await import('../ai/client.js');
    await expect(chat([{ role: 'user', content: 'salut' }])).rejects.toThrow('quota dépassé');
  });
});
