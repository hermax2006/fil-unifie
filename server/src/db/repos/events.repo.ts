import { all, get, run, transaction } from '../client.js';
import type { UnifiedEvent } from '@fil/shared';
import { createHash, randomUUID } from 'node:crypto';
import { deriveThreadId, resolveThreadId } from '../../utils/threads.js';

export function makeDedupKey(e: UnifiedEvent): string {
  const base = [
    e.connector,
    e.accountId,
    e.externalId ?? '',
    e.kind,
    e.url ?? '',
    e.title ?? '',
    e.body,
  ].join('|');
  return createHash('sha256').update(base).digest('hex');
}

export async function addEventRow(e: UnifiedEvent & { userId?: string | null; dedupKey?: string }): Promise<boolean> {
  const dedupKey = e.dedupKey ?? makeDedupKey(e);
  const cols = [
    'id', 'user_id', 'account_id', 'connector_id', 'connection_id', 'external_id', 'thread_id',
    'dedup_key', 'kind', 'author_json', 'title', 'body', 'url', 'occurred_at', 'received_at', 'read_at',
  ].join(', ');
  const markers = Array(16).fill('?').join(', ');
  try {
    await transaction(async (tx) => {
      await tx.run(
        `INSERT INTO events (${cols}) VALUES (${markers})`,
        [
          e.id, e.userId ?? null, e.accountId, e.connector, e.connectionId ?? null, e.externalId ?? null,
          e.threadId ?? deriveThreadId(e) ?? null,
          dedupKey, e.kind, e.author ? JSON.stringify(e.author) : null, e.title ?? null, e.body,
          e.url ?? null, e.occurredAt, e.receivedAt, e.readAt ?? null,
        ],
      );
      for (const [i, a] of (e.attachments ?? []).entries()) {
        const meta = a.mailbox || a.uid !== undefined || a.index !== undefined
          ? JSON.stringify({ mailbox: a.mailbox, uid: a.uid, index: a.index })
          : null;
        await tx.run(
          'INSERT INTO event_attachments (id, event_id, filename, content_type, size, meta_json) VALUES (?, ?, ?, ?, ?, ?)',
          [randomUUID(), e.id, a.filename, a.contentType ?? null, a.size ?? null, meta],
        );
      }
    });
    return true;
  } catch (err: any) {
    if (err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || err?.code === '23505') return false;
    throw err;
  }
}

export interface EventFilters {
  connector?: string;
  kind?: string;
  read?: 'all' | 'read' | 'unread';
  search?: string;
  /** Curseur de pagination : ne renvoie que les événements reçus avant cette date ISO. */
  before?: string;
}

export async function listEvents(limit = 100, userId?: string, filters: EventFilters = {}): Promise<UnifiedEvent[]> {
  const where: string[] = [];
  const params: any[] = [];

  if (userId) {
    where.push('(user_id = ? OR user_id IS NULL)');
    params.push(userId);
  }
  if (filters.connector) {
    where.push('connector_id = ?');
    params.push(filters.connector);
  }
  if (filters.kind) {
    where.push('kind = ?');
    params.push(filters.kind);
  }
  if (filters.read === 'read') where.push('read_at IS NOT NULL');
  if (filters.read === 'unread') where.push('read_at IS NULL');
  if (filters.search) {
    where.push('(LOWER(title) LIKE LOWER(?) OR LOWER(body) LIKE LOWER(?) OR LOWER(author_json) LIKE LOWER(?))');
    const like = `%${filters.search}%`;
    params.push(like, like, like);
  }
  if (filters.before) {
    where.push('received_at < ?');
    params.push(filters.before);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await all<any>(`
    SELECT id, connector_id as connector, account_id as "accountId", connection_id as "connectionId",
           external_id as "externalId", thread_id as "threadId", kind, author_json, title, body, url,
           occurred_at as "occurredAt", received_at as "receivedAt", read_at as "readAt"
    FROM events
    ${whereSql}
    ORDER BY received_at DESC
    LIMIT ?
  `, [...params, limit]);

  return mapEventRows(rows);
}

const EVENT_SELECT = `
  SELECT id, connector_id as connector, account_id as "accountId", connection_id as "connectionId",
         external_id as "externalId", thread_id as "threadId", kind, author_json, title, body, url,
         occurred_at as "occurredAt", received_at as "receivedAt", read_at as "readAt"
  FROM events
`;

/** Transforme les lignes SQL en événements partagés (avec leurs pièces jointes). */
async function mapEventRows(rows: any[]): Promise<UnifiedEvent[]> {
  const attachmentsByEvent = new Map<string, { filename: string; contentType?: string; size?: number }[]>();
  if (rows.length > 0) {
    const placeholders = rows.map(() => '?').join(',');
    const attachments = await all<any>(`
      SELECT event_id as "eventId", filename, content_type as "contentType", size
      FROM event_attachments
      WHERE event_id IN (${placeholders})
      ORDER BY id ASC
    `, rows.map((r) => r.id));

    for (const att of attachments) {
      const list = attachmentsByEvent.get(att.eventId) ?? [];
      list.push({
        filename: att.filename,
        contentType: att.contentType ?? undefined,
        size: att.size ?? undefined,
      });
      attachmentsByEvent.set(att.eventId, list);
    }
  }

  return rows.map((r) => {
    let author: { id?: string; name: string } | undefined;
    try { author = r.author_json ? JSON.parse(r.author_json) : undefined; } catch { author = undefined; }
    const threadId = r.threadId ?? deriveThreadId({
      connector: r.connector,
      accountId: r.accountId,
      connectionId: r.connectionId ?? undefined,
      externalId: r.externalId ?? undefined,
      title: r.title ?? undefined,
      author,
    });
    return {
      id: r.id,
      connector: r.connector,
      accountId: r.accountId,
      connectionId: r.connectionId ?? undefined,
      externalId: r.externalId ?? undefined,
      threadId: threadId ?? undefined,
      kind: r.kind,
      author,
      title: r.title ?? undefined,
      body: r.body,
      url: r.url ?? undefined,
      attachments: attachmentsByEvent.get(r.id),
      occurredAt: r.occurredAt,
      receivedAt: r.receivedAt,
      readAt: r.readAt ?? undefined,
    };
  });
}

/**
 * Messages d'une même conversation, triés du plus ancien au plus récent.
 * Les anciennes lignes sans thread_id stocké sont rapprochées via la clé dérivée.
 */
export async function getEventThread(id: string, userId?: string, limit = 200): Promise<UnifiedEvent[]> {
  const targetRows = userId
    ? await all<any>(`${EVENT_SELECT} WHERE id = ? AND (user_id = ? OR user_id IS NULL)`, [id, userId])
    : await all<any>(`${EVENT_SELECT} WHERE id = ?`, [id]);
  const [target] = await mapEventRows(targetRows);
  if (!target) return [];
  const threadId = resolveThreadId(target);
  if (!threadId) return [target];

  const where = ['connector_id = ?', 'account_id = ?', '(thread_id = ? OR thread_id IS NULL)'];
  const params: any[] = [target.connector, target.accountId, threadId];
  if (target.connectionId) {
    where.push('connection_id = ?');
    params.push(target.connectionId);
  }
  if (userId) {
    where.push('(user_id = ? OR user_id IS NULL)');
    params.push(userId);
  }
  const rows = await all<any>(`
    ${EVENT_SELECT}
    WHERE ${where.join(' AND ')}
    ORDER BY occurred_at ASC, received_at ASC
    LIMIT ?
  `, [...params, limit]);
  const events = await mapEventRows(rows);
  const filtered = events.filter((e) => resolveThreadId(e) === threadId);
  return filtered.some((e) => e.id === id) ? filtered : [...filtered, target];
}

export async function markEventRead(id: string, userId?: string): Promise<boolean> {
  const now = new Date().toISOString();
  const info = userId
    ? await run('UPDATE events SET read_at = COALESCE(read_at, ?) WHERE id = ? AND (user_id = ? OR user_id IS NULL)', [now, id, userId])
    : await run('UPDATE events SET read_at = COALESCE(read_at, ?) WHERE id = ?', [now, id]);
  return info.changes > 0;
}

export async function countUnread(userId?: string): Promise<number> {
  const row = userId
    ? await get<{ c: number }>('SELECT COUNT(*) as c FROM events WHERE read_at IS NULL AND (user_id = ? OR user_id IS NULL)', [userId])
    : await get<{ c: number }>('SELECT COUNT(*) as c FROM events WHERE read_at IS NULL');
  return Number(row?.c ?? 0);
}

/** Non-lus par connecteur : pour le menu radial (badges par app). */
export async function countUnreadByConnector(userId?: string): Promise<Record<string, number>> {
  const rows = userId
    ? await all<{ connector: string; c: number }>('SELECT connector_id as connector, COUNT(*) as c FROM events WHERE read_at IS NULL AND (user_id = ? OR user_id IS NULL) GROUP BY connector_id', [userId])
    : await all<{ connector: string; c: number }>('SELECT connector_id as connector, COUNT(*) as c FROM events WHERE read_at IS NULL GROUP BY connector_id');
  return Object.fromEntries(rows.map((r) => [r.connector, Number(r.c)]));
}

/** Nombre total d'événements (vues « Tout » et compteurs de la sidebar). */
export async function countEvents(userId?: string): Promise<number> {
  const row = userId
    ? await get<{ c: number }>('SELECT COUNT(*) as c FROM events WHERE user_id = ? OR user_id IS NULL', [userId])
    : await get<{ c: number }>('SELECT COUNT(*) as c FROM events');
  return Number(row?.c ?? 0);
}

export async function markAllRead(userId?: string): Promise<number> {
  const now = new Date().toISOString();
  const info = userId
    ? await run('UPDATE events SET read_at = ? WHERE read_at IS NULL AND (user_id = ? OR user_id IS NULL)', [now, userId])
    : await run('UPDATE events SET read_at = ? WHERE read_at IS NULL', [now]);
  return info.changes;
}

/*
 * REPOSITORY ÉVÉNEMENTS
 * ---------------------
 * - makeDedupKey() : génère une clé unique pour éviter les doublons
 *   (basée sur connecteur, compte, identifiant externe, contenu...)
 * - addEventRow() : insère en BDD, retourne false si doublon (UNIQUE sur dedup_key)
 * - listEvents() : récupère les événements, filtrable par utilisateur
 */


export interface EventForReply {
  id: string;
  accountId: string;
  connector: string;
  connectionId?: string;
  externalId?: string;
  title?: string;
  author?: { id?: string; name: string };
  /** Métadonnées des pièces jointes (pour le téléchargement à la demande). */
  attachments?: { filename: string; contentType?: string; size?: number; mailbox?: string; uid?: number; index?: number }[];
  userId?: string;
}

export interface EventContent {
  id: string;
  connector: string;
  title?: string;
  body: string;
  author?: { id?: string; name: string };
  occurredAt: string;
}

/** Contenu d'un événement (pour l'IA : résumé/brouillon) avec contrôle d'accès. */
export async function getEventContent(id: string, userId?: string): Promise<EventContent | undefined> {
  const row = userId
    ? await get<any>(`
        SELECT id, connector_id as connector, title, body, author_json, occurred_at as "occurredAt"
        FROM events WHERE id = ? AND (user_id = ? OR user_id IS NULL)
      `, [id, userId])
    : await get<any>(`
        SELECT id, connector_id as connector, title, body, author_json, occurred_at as "occurredAt"
        FROM events WHERE id = ?
      `, [id]);
  if (!row) return undefined;
  let author: { id?: string; name: string } | undefined;
  try { author = row.author_json ? JSON.parse(row.author_json) : undefined; } catch { author = undefined; }
  return { id: row.id, connector: row.connector, title: row.title ?? undefined, body: row.body ?? '', author, occurredAt: row.occurredAt };
}

/** Récupère un événement avec les champs nécessaires pour y répondre. */
export async function getEventForReply(id: string, userId?: string): Promise<EventForReply | undefined> {
  const row = userId
    ? await get<any>(`
        SELECT id, account_id as "accountId", connector_id as connector, connection_id as "connectionId",
               external_id as "externalId", title, author_json, user_id as "userId"
        FROM events WHERE id = ? AND (user_id = ? OR user_id IS NULL)
      `, [id, userId])
    : await get<any>(`
        SELECT id, account_id as "accountId", connector_id as connector, connection_id as "connectionId",
               external_id as "externalId", title, author_json, user_id as "userId"
        FROM events WHERE id = ?
      `, [id]);
  if (!row) return undefined;
  // Les métadonnées des PJ sont dans la table event_attachments (pas dans events).
  const attRows = await all<any>(
    'SELECT filename, content_type, size, meta_json FROM event_attachments WHERE event_id = ? ORDER BY id',
    [id],
  );
  return {
    id: row.id,
    accountId: row.accountId,
    connector: row.connector,
    connectionId: row.connectionId ?? undefined,
    externalId: row.externalId ?? undefined,
    title: row.title ?? undefined,
    author: row.author_json ? JSON.parse(row.author_json) : undefined,
    attachments: attRows.map((a) => {
      const meta = a.meta_json ? JSON.parse(a.meta_json) as { mailbox?: string; uid?: number; index?: number } : {};
      return {
        filename: a.filename,
        contentType: a.content_type ?? undefined,
        size: a.size ?? undefined,
        ...meta,
      };
    }),
    userId: row.userId ?? undefined,
  };
}
