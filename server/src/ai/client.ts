import { config } from '../config/index.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** L'IA est disponible dès qu'une clé API compatible OpenAI est configurée. */
export function aiConfigured(): boolean {
  return !!config.aiApiKey;
}

/**
 * Appel générique « chat completions » (API compatible OpenAI).
 * Fonctionne avec OpenAI, Groq, OpenRouter, Ollama, etc. via AI_BASE_URL/AI_MODEL.
 */
export async function chat(
  messages: ChatMessage[],
  opts: { maxTokens?: number; temperature?: number } = {},
): Promise<string> {
  if (!config.aiApiKey) throw new Error('IA non configurée : renseigne AI_API_KEY');
  const res = await fetch(`${config.aiBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${config.aiApiKey}`,
    },
    body: JSON.stringify({
      model: config.aiModel,
      messages,
      max_tokens: opts.maxTokens ?? 512,
      temperature: opts.temperature ?? 0.3,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    const message = data?.error?.message ?? data?.message ?? `HTTP ${res.status}`;
    throw new Error(`IA : ${message}`);
  }
  const text = data?.choices?.[0]?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw new Error('IA : réponse vide');
  return text.trim();
}
