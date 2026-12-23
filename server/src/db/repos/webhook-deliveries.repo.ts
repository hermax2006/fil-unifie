import { all, run } from '../client.js';
import { randomUUID } from 'node:crypto';

export interface DeliveryRow {
  id: string;
  endpointId: string;
  accountId: string;
  connectorId: string;
  status: 'accepted' | 'rejected';
  eventsCount: number;
  error?: string;
  sourceIp?: string;
  createdAt: string;
}

export async function recordDelivery(input: {
  endpointId: string;
  accountId: string;
  connectorId: string;
  status: 'accepted' | 'rejected';
  eventsCount?: number;
  error?: string;
  sourceIp?: string;
}): Promise<void> {
  await run(`
    INSERT INTO webhook_deliveries (id, endpoint_id, account_id, connector_id, status, events_count, error, source_ip, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, [
    randomUUID(),
    input.endpointId,
    input.accountId,
    input.connectorId,
    input.status,
    input.eventsCount ?? 0,
    input.error?.slice(0, 500) ?? null,
    input.sourceIp ?? null,
    new Date().toISOString(),
  ]);
}

export async function listDeliveriesForEndpoint(endpointId: string, limit = 20): Promise<DeliveryRow[]> {
  const rows = await all<any>(`
    SELECT * FROM webhook_deliveries
    WHERE endpoint_id = ?
    ORDER BY created_at DESC
    LIMIT ?
  `, [endpointId, limit]);
  return rows.map((r) => ({
    id: r.id,
    endpointId: r.endpoint_id,
    accountId: r.account_id,
    connectorId: r.connector_id,
    status: r.status,
    eventsCount: r.events_count ?? 0,
    error: r.error ?? undefined,
    sourceIp: r.source_ip ?? undefined,
    createdAt: r.created_at,
  }));
}

/** Garde l'historique raisonnable : purge au-delà de N jours. */
export async function purgeDeliveries(keepDays = 7): Promise<number> {
  const cutoff = new Date(Date.now() - keepDays * 24 * 60 * 60 * 1000).toISOString();
  const info = await run('DELETE FROM webhook_deliveries WHERE created_at < ?', [cutoff]);
  return info.changes;
}
