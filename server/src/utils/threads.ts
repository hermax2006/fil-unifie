import { createHash } from 'node:crypto';

export interface ThreadSource {
  connector: string;
  accountId?: string;
  connectionId?: string;
  externalId?: string;
  title?: string;
  author?: { id?: string };
  threadId?: string;
}

const SUBJECT_PREFIX = /^(?:re|fwd?|tr|sv|aw|vs|res)\s*:\s*/i;

/** Sujet normalisé pour regrouper les réponses d'un même échange mail. */
export function normalizeSubject(subject?: string): string {
  if (!subject) return '';
  let out = subject.trim();
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(SUBJECT_PREFIX, '').trim();
  }
  out = out.replace(/\s+/g, ' ').trim();
  if (!out || /^\(?sans objet\)?$/i.test(out)) return '';
  return out.toLowerCase();
}

/**
 * Identifiant de conversation IMAP : même boîte + même sujet normalisé.
 * Le sujet est haché pour garder une clé courte et sûre. Les messages sans
 * objet réel ne sont pas regroupés (sinon tous les « sans objet » fusionnent).
 */
export function imapThreadId(scope: string | undefined, subject?: string): string | undefined {
  const normalized = normalizeSubject(subject);
  if (!normalized) return undefined;
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 16);
  return `imap:${scope ?? 'default'}:${hash}`;
}

export function telegramThreadId(chatId: string, topicId?: string | number): string {
  return topicId !== undefined && topicId !== null && topicId !== ''
    ? `tg:${chatId}:${topicId}`
    : `tg:${chatId}`;
}

export function slackThreadId(channel: string, ts: string, threadTs?: string): string {
  return `slack:${channel}:${threadTs || ts}`;
}

/**
 * Clé de conversation d'un événement. Les événements récents la stockent en
 * base ; pour les anciennes lignes (thread_id NULL), on la recalcule à partir
 * des champs disponibles avec la même convention.
 */
export function deriveThreadId(e: ThreadSource): string | undefined {
  if (e.connector === 'imap') {
    return imapThreadId(e.connectionId ?? e.accountId, e.title);
  }
  if (e.connector === 'telegram') {
    const match = /^tg:([^:]+):/.exec(e.externalId ?? '');
    const chatId = match?.[1] ?? e.author?.id;
    return chatId ? telegramThreadId(chatId) : undefined;
  }
  if (e.connector === 'slack') {
    return e.externalId ? slackThreadIdFromExternal(e.externalId) : undefined;
  }
  return undefined;
}

function slackThreadIdFromExternal(externalId: string): string | undefined {
  const match = /^slack:([^:]+):(.+)$/.exec(externalId);
  return match ? `slack:${match[1]}:${match[2]}` : undefined;
}

export function resolveThreadId(e: ThreadSource): string | undefined {
  return e.threadId ?? deriveThreadId(e);
}
