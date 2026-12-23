import { Router } from 'express';
import { registry } from '../connectors/registry.js';
import { secretFor } from '../config/index.js';
import { enqueueEvent } from '../queues/index.js';
import { resolveEndpoint } from './endpoint-resolver.js';
import { decryptWebhookSecret } from './secret-manager.js';
import { findAccountById } from '../db/repos/accounts.repo.js';
import { findActiveConnection } from '../db/repos/connections.repo.js';
import { freshConnectionTokens } from '../oauth/tokens.js';
import { recordDelivery } from '../db/repos/webhook-deliveries.repo.js';

/** IP source pour l'historique des livraisons. */
function sourceIp(req: { socket?: { remoteAddress?: string }; ip?: string }): string | undefined {
  return req.ip ?? req.socket?.remoteAddress ?? undefined;
}

export const webhooksRouter = Router();

/** Nouveau mode sécurisé : par point d'entrée unique (path_token) */
webhooksRouter.post('/w/:pathToken', async (req, res) => {
  const endpoint = await resolveEndpoint(req.params.pathToken);
  if (!endpoint || !endpoint.active) return void res.status(404).json({ error: 'point d\'entrée inconnu ou désactivé' });

  const connector = registry.get(endpoint.connector_id);
  if (!connector) return void res.status(404).json({ error: 'connecteur inconnu' });

  const wr = {
    headers: req.headers,
    rawBody: (req as any).rawBody as Buffer,
    body: req.body,
  };

  let secret: string | undefined = undefined;
  if (endpoint.secret_encrypted) {
    try {
      secret = decryptWebhookSecret(endpoint.secret_encrypted);
    } catch {
      return void res.status(500).json({ error: 'erreur de déchiffrement du secret' });
    }
  }

  if (!wr.rawBody || !connector.verifyWebhook(wr, secret)) {
    await recordDelivery({
      endpointId: endpoint.id,
      accountId: endpoint.account_id,
      connectorId: endpoint.connector_id,
      status: 'rejected',
      error: 'signature invalide',
      sourceIp: sourceIp(req),
    });
    return void res.status(401).json({ error: 'signature invalide' });
  }

  const handshake = connector.handshake(wr);
  if (handshake !== undefined) {
    await recordDelivery({
      endpointId: endpoint.id,
      accountId: endpoint.account_id,
      connectorId: endpoint.connector_id,
      status: 'accepted',
      sourceIp: sourceIp(req),
    });
    return void res.json(handshake);
  }

  let events = connector.normalize(wr, endpoint.account_id);
  // Enrichissement facultatif (ex. nom affiché Slack) : jamais bloquant.
  try {
    const connection = await findActiveConnection(endpoint.account_id, endpoint.connector_id);
    if (connection) {
      const tokens = await freshConnectionTokens(connection);
      events = await connector.enrich(events, { accountId: endpoint.account_id, tokens });
    }
  } catch {
    // On garde les événements normalisés tels quels.
  }
  const userId = (await findAccountById(endpoint.account_id))?.user_id ?? null;
  await Promise.all(events.map((event) => enqueueEvent(event, userId)));
  await recordDelivery({
    endpointId: endpoint.id,
    accountId: endpoint.account_id,
    connectorId: endpoint.connector_id,
    status: 'accepted',
    eventsCount: events.length,
    sourceIp: sourceIp(req),
  });
  res.status(200).json({ accepted: events.length });
});

/** Ancien mode (rétrocompatibilité) - à garder temporairement en dev uniquement */
webhooksRouter.post('/:connector/:accountId', async (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return void res.status(410).json({ error: 'cet endpoint est obsolète. Utiliser /webhooks/w/:path_token' });
  }

  const connector = registry.get(req.params.connector);
  if (!connector) return void res.status(404).json({ error: 'connecteur inconnu' });

  const wr = {
    headers: req.headers,
    rawBody: (req as any).rawBody as Buffer,
    body: req.body,
  };

  if (!wr.rawBody || !connector.verifyWebhook(wr, secretFor(connector.info.id))) {
    return void res.status(401).json({ error: 'signature invalide' });
  }

  const handshake = connector.handshake(wr);
  if (handshake !== undefined) return void res.json(handshake);

  const events = connector.normalize(wr, req.params.accountId);
  const userId = (await findAccountById(req.params.accountId))?.user_id ?? null;
  await Promise.all(events.map((event) => enqueueEvent(event, userId)));
  res.status(200).json({ accepted: events.length });
});

/*
 * ROUTEUR WEBHOOKS - EXPLICATION
 * ------------------------------
 * 1. /webhooks/w/:pathToken (NOUVEAU - SÉCURISÉ)
 *    - On résout l'endpoint via path_token (jamais d'accountId dans l'URL)
 *    - On récupère le connecteur depuis le registre
 *    - On déchiffre le secret et on vérifie la signature
 *    - On gère le handshake (ex: Slack URL verification)
 *    - On normalise en NouvelEvenement et on met en file
 * 
 * 2. /webhooks/:connector/:accountId (ANCIEN - RÉTROCOMPATIBLE)
 *    - Conservé uniquement en développement
 *    - Désactivé en production (410 Gone)
 *    - À supprimer une fois migration complète vers path_token
 */
