import { all, get, run } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface SyncStateRow {
  connection_id: string;
  resource: string;
  cursor: string | null;
  last_polled_at: string | null;
  updated_at: string;
}

export interface SyncRunRow {
  id: string;
  connection_id: string;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'ok' | 'error';
  events_count: number;
  error: string | null;
}

export async function getSyncState(connectionId: string, resource = 'default'): Promise<SyncStateRow | undefined> {
  return get<SyncStateRow>('SELECT * FROM sync_state WHERE connection_id = ? AND resource = ?', [connectionId, resource]);
}

/** Tous les états d'une connexion (un par ressource : dossiers IMAP...). */
export async function listSyncStates(connectionId: string): Promise<SyncStateRow[]> {
  return all<SyncStateRow>('SELECT * FROM sync_state WHERE connection_id = ?', [connectionId]);
}

/** Enregistre le curseur et la date du dernier polling réussi. */
export async function saveSyncState(
  connectionId: string,
  cursor: string | null,
  lastPolledAt: string,
  resource = 'default',
): Promise<void> {
  const now = new Date().toISOString();
  await run(`
    INSERT INTO sync_state (connection_id, resource, cursor, last_polled_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(connection_id, resource) DO UPDATE SET
      cursor = excluded.cursor,
      last_polled_at = excluded.last_polled_at,
      updated_at = excluded.updated_at
  `, [connectionId, resource, cursor, lastPolledAt, now]);
}

export async function startSyncRun(connectionId: string, startedAt = new Date().toISOString()): Promise<string> {
  const id = randomBytes(12).toString('hex');
  await run(`
    INSERT INTO sync_runs (id, connection_id, started_at, status)
    VALUES (?, ?, ?, 'running')
  `, [id, connectionId, startedAt]);
  return id;
}

export async function finishSyncRun(
  id: string,
  status: 'ok' | 'error',
  eventsCount = 0,
  error?: string,
): Promise<void> {
  await run(`
    UPDATE sync_runs
    SET finished_at = ?, status = ?, events_count = ?, error = ?
    WHERE id = ?
  `, [new Date().toISOString(), status, eventsCount, error ?? null, id]);
}

export async function getLatestSyncRun(connectionId: string): Promise<SyncRunRow | undefined> {
  return get<SyncRunRow>('SELECT * FROM sync_runs WHERE connection_id = ? ORDER BY started_at DESC LIMIT 1', [connectionId]);
}

/** Purge l'historique au-delà de N jours. */
export async function purgeSyncRuns(olderThanDays = 30): Promise<number> {
  const cutoff = new Date(Date.now() - olderThanDays * 24 * 60 * 60 * 1000).toISOString();
  const info = await run('DELETE FROM sync_runs WHERE started_at < ?', [cutoff]);
  return info.changes;
}
