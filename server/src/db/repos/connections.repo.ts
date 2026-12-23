import { all, get, run } from '../client.js';
import { randomBytes } from 'node:crypto';

export interface ConnectorConnectionRow {
  id: string;
  account_id: string;
  connector_id: string;
  active: number;
  config_json: string | null;
  encrypted_tokens_json: string | null;
  created_at: string;
  updated_at: string;
}

/** Crée une nouvelle connexion ; plusieurs connexions par connecteur sont autorisées. */
export async function createConnection(accountId: string, connectorId: string, config?: unknown): Promise<string> {
  const id = randomBytes(16).toString('hex');
  const now = new Date().toISOString();
  await run(
    'INSERT INTO connector_connections (id, account_id, connector_id, active, config_json, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)',
    [id, accountId, connectorId, config ? JSON.stringify(config) : null, now, now],
  );
  return id;
}

export async function deleteConnection(id: string, accountId: string): Promise<boolean> {
  const info = await run('DELETE FROM connector_connections WHERE id = ? AND account_id = ?', [id, accountId]);
  return info.changes > 0;
}

export async function listConnections(accountId: string): Promise<ConnectorConnectionRow[]> {
  return all<ConnectorConnectionRow>('SELECT * FROM connector_connections WHERE account_id = ? ORDER BY created_at DESC', [accountId]);
}

export async function setConnectionActive(id: string, accountId: string, active: boolean): Promise<boolean> {
  const info = await run('UPDATE connector_connections SET active = ?, updated_at = ? WHERE id = ? AND account_id = ?', [active ? 1 : 0, new Date().toISOString(), id, accountId]);
  return info.changes > 0;
}

export async function setConnectionTokens(id: string, accountId: string, encryptedTokensJson: string | null): Promise<boolean> {
  const info = await run('UPDATE connector_connections SET encrypted_tokens_json = ?, updated_at = ? WHERE id = ? AND account_id = ?', [encryptedTokensJson, new Date().toISOString(), id, accountId]);
  return info.changes > 0;
}

export interface PollingConnectionRow extends ConnectorConnectionRow {
  user_id: string;
}

/** Connexions actives, avec le propriétaire (pour attribuer les événements). */
export async function listActiveConnectionsForPolling(): Promise<PollingConnectionRow[]> {
  return all<PollingConnectionRow>(`
    SELECT cc.*, a.user_id
    FROM connector_connections cc
    JOIN accounts a ON a.id = cc.account_id
    WHERE cc.active = 1
    ORDER BY cc.updated_at ASC
  `);
}

export async function updateConnection(
  id: string,
  accountId: string,
  patch: { active?: boolean; config?: unknown },
): Promise<boolean> {
  const fields: string[] = [];
  const params: unknown[] = [];
  if (patch.active !== undefined) {
    fields.push('active = ?');
    params.push(patch.active ? 1 : 0);
  }
  if (patch.config !== undefined) {
    fields.push('config_json = ?');
    params.push(patch.config === null ? null : JSON.stringify(patch.config));
  }
  if (fields.length === 0) return false;
  fields.push('updated_at = ?');
  params.push(new Date().toISOString(), id, accountId);
  const info = await run(`UPDATE connector_connections SET ${fields.join(', ')} WHERE id = ? AND account_id = ?`, params as any[]);
  return info.changes > 0;
}

export async function getConnection(id: string, accountId: string): Promise<ConnectorConnectionRow | undefined> {
  return get<ConnectorConnectionRow>('SELECT * FROM connector_connections WHERE id = ? AND account_id = ?', [id, accountId]);
}

/** Connexion active d'un type donné pour un compte (ex. IMAP pour répondre). */
export async function findActiveConnection(accountId: string, connectorId: string): Promise<ConnectorConnectionRow | undefined> {
  return get<ConnectorConnectionRow>(`
    SELECT * FROM connector_connections
    WHERE account_id = ? AND connector_id = ? AND active = 1
    ORDER BY updated_at DESC
    LIMIT 1
  `, [accountId, connectorId]);
}
