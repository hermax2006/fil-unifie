import type { UnifiedEvent } from '@fil/shared';
import type { EventContent } from '../db/repos/events.repo.js';

const MAX_ITEMS = 30;
const MAX_BODY = 500;
const MAX_TOTAL = 14_000;

function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function lineOf(e: UnifiedEvent): string {
  const when = new Date(e.occurredAt).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
  const author = e.author?.name ? ` — ${e.author.name}` : '';
  const title = e.title ? ` | ${clip(e.title, 120)}` : '';
  return `- [${e.connector}] ${when}${author}${title} : ${clip(e.body, MAX_BODY)}`;
}

/** Contexte compact des non-lus pour le résumé (borné en nombre et en taille). */
export function buildSummaryPrompt(events: UnifiedEvent[]): { system: string; user: string; included: number } {
  const selected: string[] = [];
  let size = 0;
  for (const e of events.slice(0, MAX_ITEMS)) {
    const line = lineOf(e);
    if (size + line.length > MAX_TOTAL) break;
    selected.push(line);
    size += line.length;
  }
  return {
    system:
      'Tu résumes un fil de messages professionnel et personnel. Réponds en français, en 3 à 6 puces courtes. ' +
      'Regroupe par thème, signale ce qui demande une action ou une réponse, et n’invente aucune information. ' +
      'Pas de préambule, pas de conclusion.',
    user: `Voici les messages non lus :\n${selected.join('\n')}\n\nRésume-les.`,
    included: selected.length,
  };
}

/** Contexte d'un message pour proposer un brouillon de réponse. */
export function buildDraftPrompt(event: EventContent): { system: string; user: string } {
  const author = event.author?.name ? ` (${event.author.name})` : '';
  const title = event.title ? `Objet : ${event.title}\n` : '';
  return {
    system:
      'Tu rédiges un brouillon de réponse à un message. Réponds dans la même langue que le message. ' +
      'Ton professionnel, chaleureux et concis (3 à 6 phrases). N’invente aucun fait, aucun engagement, ' +
      'aucune date. Ne mets ni objet ni signature. Renvoie uniquement le texte de la réponse.',
    user: `Application : ${event.connector}${author}\n${title}Message :\n${clip(event.body, 3000)}`,
  };
}
