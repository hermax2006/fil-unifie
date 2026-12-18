import { db } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface AuditEntry {
  userId?: string | null;
  accountId?: string | null;
  action: string;
  ip?: string | null;
  meta?: Record<string, unknown>;
}

/** Journalise une action sensible sans jamais faire échouer la requête appelante. */
export function logAudit(entry: AuditEntry): void {
  try {
    db.prepare(`
      INSERT INTO audit_log (id, user_id, account_id, action, ip, meta_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomBytes(12).toString('hex'),
      entry.userId ?? null,
      entry.accountId ?? null,
      entry.action,
      entry.ip ?? null,
      entry.meta ? JSON.stringify(entry.meta) : null,
      new Date().toISOString(),
    );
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

export function listRecentAudit(limit = 100): AuditRow[] {
  const safe = Math.min(Math.max(1, Math.floor(limit)), 500);
  return db.prepare('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT ?').all(safe) as AuditRow[];
}

export function purgeAudit(olderThanDays = 180): number {
  const info = db.prepare("DELETE FROM audit_log WHERE created_at < datetime('now', ?)").run(`-${Math.max(1, olderThanDays)} days`);
  return info.changes;
}
