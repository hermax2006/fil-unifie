import { all, run } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface AuditEntry {
  userId?: string | null;
  accountId?: string | null;
  action: string;
  ip?: string | null;
  meta?: Record<string, unknown>;
}

/** Journalise une action sensible sans jamais faire échouer la requête appelante. */
export async function logAudit(entry: AuditEntry): Promise<void> {
  try {
    await run(`
      INSERT INTO audit_log (id, user_id, account_id, action, ip, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, [
      randomBytes(12).toString('hex'),
      entry.userId ?? null,
      entry.accountId ?? null,
      entry.action,
      entry.ip ?? null,
      entry.meta ? JSON.stringify(entry.meta) : null,
      new Date().toISOString(),
    ]);
  } catch (err) {
    console.error('Audit log: écriture impossible', err);
  }
}

export interface AuditRow {
  id: string;
  user_id: string | null;
  account_id: string | null;
  action: string;
  ip: string | null;
  meta_json: string | null;
  created_at: string;
}

export async function listRecentAudit(limit = 100): Promise<AuditRow[]> {
  const safe = Math.min(Math.max(1, Math.floor(limit)), 500);
  return all<AuditRow>('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?', [safe]);
}

export async function purgeAudit(olderThanDays = 180): Promise<number> {
  const cutoff = new Date(Date.now() - Math.max(1, olderThanDays) * 24 * 60 * 60 * 1000).toISOString();
  const info = await run('DELETE FROM audit_log WHERE created_at < ?', [cutoff]);
  return info.changes;
}
