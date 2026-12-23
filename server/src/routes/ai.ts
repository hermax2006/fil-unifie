import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, attachUser, type AuthRequest } from '../auth/middleware.js';
import { listEvents, getEventContent } from '../db/events.store.js';
import { validateBody } from '../utils/validate.js';
import { aiConfigured, chat } from '../ai/client.js';
import { buildSummaryPrompt, buildDraftPrompt } from '../ai/prompts.js';

export const aiRouter = Router();
const isProd = process.env.NODE_ENV === 'production';

aiRouter.get('/ai/available', (_req, res) => {
  res.json({ available: aiConfigured() });
});

const summarySchema = z.object({
  connector: z.string().min(1).max(64).optional(),
});

/** Résumé des non-lus (tout le fil ou une app). */
aiRouter.post('/ai/summary', isProd ? requireAuth : attachUser, validateBody(summarySchema), async (req: AuthRequest, res) => {
  if (!aiConfigured()) return void res.status(503).json({ error: 'IA non configurée (AI_API_KEY)' });
  const { connector } = (req as any).validatedBody as z.infer<typeof summarySchema>;
  const events = await listEvents(60, req.userId, { read: 'unread', connector });
  if (events.length === 0) return void res.json({ summary: null, count: 0 });

  try {
    const prompt = buildSummaryPrompt(events);
    const summary = await chat(
      [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      { maxTokens: 2000, temperature: 0.2 },
    );
    return void res.json({ summary, count: prompt.included });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return void res.status(502).json({ error: message });
  }
});

/** Brouillon de réponse pour un événement (l'utilisateur relit avant d'envoyer). */
aiRouter.post('/ai/draft/:eventId', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  if (!aiConfigured()) return void res.status(503).json({ error: 'IA non configurée (AI_API_KEY)' });
  const id = Array.isArray(req.params.eventId) ? req.params.eventId[0] : req.params.eventId;
  const event = await getEventContent(id, req.userId);
  if (!event) return void res.status(404).json({ error: 'événement introuvable' });

  try {
    const prompt = buildDraftPrompt(event);
    const draft = await chat(
      [
        { role: 'system', content: prompt.system },
        { role: 'user', content: prompt.user },
      ],
      { maxTokens: 1200, temperature: 0.4 },
    );
    return void res.json({ draft });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return void res.status(502).json({ error: message });
  }
});
