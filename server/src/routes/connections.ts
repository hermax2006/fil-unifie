import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, attachUser, type AuthRequest } from '../auth/middleware.js';
import { createEndpoint, listEndpointsForAccount, revokeEndpoint, rotateEndpointSecret, rotateEndpointToken } from '../db/repos/endpoints.repo.js';
import { generatePathToken, hashPathToken } from '../webhooks/path-token.js';
import { generateWebhookSecret, encryptWebhookSecret } from '../webhooks/secret-manager.js';
import { findOrCreateAccountForUser } from '../db/repos/accounts.repo.js';
import { validateBody } from '../utils/validate.js';
import { registry } from '../connectors/registry.js';
import { updateConnection, setConnectionTokens, getConnection, createConnection, deleteConnection } from '../db/repos/connections.repo.js';
import { validateConnectorConfig } from '../connectors/schemas.js';
import { getSyncState, getLatestSyncRun } from '../db/repos/sync.repo.js';
import { listDeliveriesForEndpoint } from '../db/repos/webhook-deliveries.repo.js';
import { encryptToken } from '../crypto/tokens.js';
import { freshConnectionTokens } from '../oauth/tokens.js';
import { logAudit } from '../db/repos/audit.repo.js';

export const connectionsRouter = Router();

const isProd = process.env.NODE_ENV === 'production';

async function resolveAccountId(req: AuthRequest, bodyAccountId?: string): Promise<string | null> {
  if (req.userId) return (await findOrCreateAccountForUser(req.userId)).id;
  if (!isProd && bodyAccountId) return bodyAccountId;
  return null;
}

connectionsRouter.get('/webhook/endpoints', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, (req.query.accountId as string) || undefined);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const rows = (await listEndpointsForAccount(accountId)).map((r: any) => ({
    id: r.id,
    connectorId: r.connector_id,
    // Le jeton d'URL est haché : impossible de réafficher l'ancienne URL.
    url: null,
    active: !!r.active,
    createdAt: r.created_at,
  }));
  return res.json(rows);
});

connectionsRouter.get('/webhook/deliveries', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, (req.query.accountId as string) || undefined);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const endpointId = req.query.endpointId as string;
  if (!endpointId) return res.status(400).json({ error: 'endpointId requis' });
  // L'endpoint doit appartenir au compte demandé : sinon 404 (pas d'information).
  const owns = (await listEndpointsForAccount(accountId)).some((r: any) => r.id === endpointId);
  if (!owns) return res.status(404).json({ error: 'endpoint inconnu pour ce compte' });
  return res.json(await listDeliveriesForEndpoint(endpointId, 20));
});

const generateSchema = z.object({
  connectorId: z.string().min(1),
  accountId: z.string().optional(),
});

connectionsRouter.post('/webhook/generate', isProd ? requireAuth : attachUser, validateBody(generateSchema), async (req: AuthRequest, res) => {
  const { connectorId, accountId: bodyAccountId } = (req as any).validatedBody as z.infer<typeof generateSchema>;
  const accountId = await resolveAccountId(req, bodyAccountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis en dev sans auth' });
  if (!registry.get(connectorId)) return res.status(404).json({ error: 'connecteur inconnu' });

  const secret = generateWebhookSecret();
  const encrypted = encryptWebhookSecret(secret);
  const result = await createEndpoint(accountId, connectorId, encrypted);
  await logAudit({ userId: req.userId, accountId, action: 'webhook_endpoint_created', ip: req.ip, meta: { endpointId: result.id, connectorId } });
  const url = `${req.protocol}://${req.get('host')}/webhooks/w/${result.pathToken}`;
  return res.json({
    ok: true,
    url,
    pathToken: result.pathToken,
    secret, // Afficher une seule fois
    accountId,
    warning: 'Conservez ce secret en lieu sûr. Il ne sera plus affiché.',
  });
});

connectionsRouter.post('/webhook/endpoints/:id/revoke', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, req.body?.accountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const ok = await revokeEndpoint(id, accountId);
  if (!ok) return res.status(404).json({ error: 'endpoint introuvable' });
  await logAudit({ userId: req.userId, accountId, action: 'webhook_endpoint_revoked', ip: req.ip, meta: { endpointId: id } });
  return res.json({ ok: true });
});

connectionsRouter.post('/webhook/endpoints/:id/rotate-secret', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, req.body?.accountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const secret = generateWebhookSecret();
  const encrypted = encryptWebhookSecret(secret);
  const ok = await rotateEndpointSecret(id, accountId, encrypted);
  if (!ok) return res.status(404).json({ error: 'endpoint introuvable ou inactif' });
  await logAudit({ userId: req.userId, accountId, action: 'webhook_secret_rotated', ip: req.ip, meta: { endpointId: id } });
  return res.json({ ok: true, secret, warning: 'Nouveau secret généré. Il ne sera plus affiché.' });
});

connectionsRouter.get('/connector-connections', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, (req.query.accountId as string) || undefined);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const { listConnections } = await import('../db/repos/connections.repo.js');
  const connections = await listConnections(accountId);
  const rows = await Promise.all(connections.map(async (c) => {
    const sync = await getSyncState(c.id);
    const latestRun = await getLatestSyncRun(c.id);
    // Un polling réussi (même sans nouvel événement) invalide une ancienne erreur.
    const run = latestRun && (!sync?.last_polled_at || latestRun.started_at >= sync.last_polled_at)
      ? latestRun
      : null;
    return {
      id: c.id,
      connectorId: c.connector_id,
      active: !!c.active,
      config: c.config_json ? JSON.parse(c.config_json) : null,
      hasTokens: !!c.encrypted_tokens_json,
      updatedAt: c.updated_at,
      lastPolledAt: sync?.last_polled_at ?? null,
      lastRun: run ? { status: run.status, at: run.finished_at ?? run.started_at, error: run.error } : null,
      // Vrai si la dernière synchro a échoué pour un problème d'authentification
      // (jeton expiré/révoqué) : l'UI propose alors de reconnecter le compte.
      needsReconnect: !!run && run.status === 'error' && /jeton|token|oauth|expir|révoqu|revoked|invalid_grant|unauthorized|401|authentif/i.test(run.error ?? ''),
    };
  }));
  return res.json(rows);
});

connectionsRouter.post('/connector-connections', isProd ? requireAuth : attachUser, validateBody(z.object({
  connectorId: z.string().min(1),
  config: z.record(z.any()).optional(),
  accountId: z.string().optional(),
})), async (req: AuthRequest, res) => {
  const { connectorId, config, accountId: bodyAccountId } = (req as any).validatedBody;
  const accountId = await resolveAccountId(req, bodyAccountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  if (!registry.get(connectorId)) return res.status(404).json({ error: 'connecteur inconnu' });

  // Validation Zod propre au connecteur (IMAP, RSS...).
  const check = validateConnectorConfig(connectorId, config);
  if (!check.ok) return res.status(400).json({ error: 'config invalide', details: check.details });

  // Plusieurs connexions par connecteur sont autorisées (ex. deux boîtes mail).
  const id = await createConnection(accountId, connectorId, config);
  return res.json({ ok: true, id });
});

// Supprime une connexion (sync_state/sync_runs sont purgés par cascade).
connectionsRouter.delete('/connector-connections/:id', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, (req.query.accountId as string) || undefined);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const ok = await deleteConnection(id, accountId);
  if (!ok) return res.status(404).json({ error: 'connexion introuvable' });
  await logAudit({ userId: req.userId, accountId, action: 'connection_deleted', ip: req.ip, meta: { connectionId: id } });
  return res.json({ ok: true });
});

connectionsRouter.patch('/connector-connections/:id', isProd ? requireAuth : attachUser, validateBody(z.object({
  active: z.boolean().optional(),
  config: z.record(z.any()).optional(),
  accountId: z.string().optional(),
})), async (req: AuthRequest, res) => {
  const { active, config, accountId: bodyAccountId } = (req as any).validatedBody;
  const accountId = await resolveAccountId(req, bodyAccountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const row = await getConnection(id, accountId);
  if (!row) return res.status(404).json({ error: 'connexion introuvable' });
  if (config !== undefined) {
    const check = validateConnectorConfig(row.connector_id, config);
    if (!check.ok) return res.status(400).json({ error: 'config invalide', details: check.details });
  }
  const ok = await updateConnection(id, accountId, { active, config });
  return res.json({ ok: true });
});

// Secrets/tokens (mot de passe IMAP, tokens OAuth...) : chiffrés avant stockage.
connectionsRouter.put('/connector-connections/:id/tokens', isProd ? requireAuth : attachUser, validateBody(z.object({
  tokens: z.record(z.any()),
  accountId: z.string().optional(),
})), async (req: AuthRequest, res) => {
  const { tokens, accountId: bodyAccountId } = (req as any).validatedBody;
  const accountId = await resolveAccountId(req, bodyAccountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
  const row = await getConnection(id, accountId);
  if (!row) return res.status(404).json({ error: 'connexion introuvable' });
  const hasPassword = typeof tokens?.pass === 'string' && !!tokens.pass.trim();
  const hasOAuth = tokens?.authType === 'oauth2' && typeof tokens?.accessToken === 'string';
  if (row.connector_id === 'imap' && !hasPassword && !hasOAuth) {
    return res.status(400).json({ error: 'mot de passe IMAP ou jeton OAuth requis (tokens.pass / tokens.accessToken)' });
  }
  const encrypted = encryptToken(JSON.stringify(tokens));
  await setConnectionTokens(id, accountId, encrypted);
  await logAudit({ userId: req.userId, accountId, action: 'connection_tokens_updated', ip: req.ip, meta: { connectionId: id } });
  return res.json({ ok: true });
});

// Régénère URL + secret d'un endpoint (l'ancienne URL et l'ancien secret sont invalidés).
connectionsRouter.post('/webhook/endpoints/:id/rotate', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, req.body?.accountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

  const rawToken = generatePathToken();
  const tokenHash = hashPathToken(rawToken);
  if (!(await rotateEndpointToken(id, accountId, tokenHash))) {
    return res.status(404).json({ error: 'endpoint introuvable ou inactif' });
  }

  const secret = generateWebhookSecret();
  await rotateEndpointSecret(id, accountId, encryptWebhookSecret(secret));

  await logAudit({ userId: req.userId, accountId, action: 'webhook_endpoint_rotated', ip: req.ip, meta: { endpointId: id } });
  const url = `${req.protocol}://${req.get('host')}/webhooks/w/${rawToken}`;
  return res.json({
    ok: true,
    url,
    pathToken: rawToken,
    secret,
    warning: 'Nouvelle URL et nouveau secret générés. Les anciens sont invalides.',
  });
});

// Teste la connexion/config sans polling ni écriture d'événements (ex. IMAP).
connectionsRouter.post('/connector-connections/:id/test', isProd ? requireAuth : attachUser, async (req: AuthRequest, res) => {
  const accountId = await resolveAccountId(req, req.body?.accountId);
  if (!accountId) return res.status(400).json({ error: 'accountId requis' });
  const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;

  const row = await getConnection(id, accountId);
  if (!row) return res.status(404).json({ error: 'connexion introuvable' });

  const connector = registry.get(row.connector_id);
  if (!connector?.test) return res.status(400).json({ error: 'test non supporté pour ce connecteur' });

  let config: Record<string, unknown> = {};
  if (row.config_json) {
    try { config = JSON.parse(row.config_json); } catch { config = {}; }
  }

  let tokens: Record<string, unknown> | null = null;
  try {
    tokens = await freshConnectionTokens(row);
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : 'tokens inutilisables' });
  }

  try {
    const result = await connector.test({ accountId, config, tokens });
    return res.json({ ok: true, result });
  } catch (err) {
    return res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});
