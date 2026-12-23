import { all, get, run } from '../client.js';
import { randomBytes } from 'node:crypto';
import { generatePathToken, hashPathToken } from '../../webhooks/path-token.js';

export interface WebhookEndpointRow {
  id: string;
  account_id: string;
  connector_id: string;
  path_token: string;
  path_token_hash: string | null;
  secret_encrypted: string | null;
  secret_hash: string | null;
  active: number;
}

export async function createEndpoint(accountId: string, connectorId: string, secretEncrypted?: string | null) {
  // En dev, créer le compte + utilisateur s'ils n'existent pas pour faciliter les tests.
  const now = new Date().toISOString();
  const user = await get<{ id: string }>('SELECT id FROM users WHERE id = ?', ['dev']);
  if (!user) {
    await run(
      'INSERT INTO users (id, email, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING',
      ['dev', 'dev@local.test', 'x', now, now],
    );
  }
  const account = await get<{ id: string }>('SELECT id FROM accounts WHERE id = ?', [accountId]);
  if (!account) {
    await run(
      'INSERT INTO accounts (id, user_id, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING',
      [accountId, 'dev', accountId, now],
    );
  }

  const id = randomBytes(16).toString('hex');
  const rawToken = generatePathToken();
  const tokenHash = hashPathToken(rawToken);
  // path_token ne contient que l'empreinte (legacy), jamais le jeton secret.
  await run(`
    INSERT INTO webhook_endpoints (id, account_id, connector_id, path_token, path_token_hash, secret_encrypted, secret_hash, active, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL, 1, ?, ?)
  `, [id, accountId, connectorId, tokenHash, tokenHash, secretEncrypted ?? null, now, now]);
  return { id, pathToken: rawToken };
}

export async function findByPathToken(pathToken: string): Promise<WebhookEndpointRow | undefined> {
  return get<WebhookEndpointRow>(`
    SELECT id, account_id, connector_id, path_token, path_token_hash, secret_encrypted, secret_hash, active
    FROM webhook_endpoints
    WHERE path_token_hash = ? AND active = 1
  `, [hashPathToken(pathToken)]);
}

export async function listEndpointsForAccount(accountId: string) {
  return all(`
    SELECT id, account_id, connector_id, active, created_at, updated_at
    FROM webhook_endpoints
    WHERE account_id = ?
    ORDER BY created_at DESC
  `, [accountId]);
}

export async function revokeEndpoint(id: string, accountId: string): Promise<boolean> {
  const info = await run('UPDATE webhook_endpoints SET active = 0, updated_at = ? WHERE id = ? AND account_id = ?', [new Date().toISOString(), id, accountId]);
  return info.changes > 0;
}

export async function rotateEndpointSecret(id: string, accountId: string, secretEncrypted: string): Promise<boolean> {
  const info = await run(`
    UPDATE webhook_endpoints
    SET secret_encrypted = ?, updated_at = ?
    WHERE id = ? AND account_id = ? AND active = 1
  `, [secretEncrypted, new Date().toISOString(), id, accountId]);
  return info.changes > 0;
}

/** Remplace l'URL (jeton) d'un endpoint ; l'ancienne URL devient invalide. */
export async function rotateEndpointToken(id: string, accountId: string, tokenHash: string): Promise<boolean> {
  const info = await run(`
    UPDATE webhook_endpoints
    SET path_token = ?, path_token_hash = ?, updated_at = ?
    WHERE id = ? AND account_id = ? AND active = 1
  `, [tokenHash, tokenHash, new Date().toISOString(), id, accountId]);
  return info.changes > 0;
}
