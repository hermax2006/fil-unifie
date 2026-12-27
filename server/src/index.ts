import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config/index.js';
import { assertSecureConfig } from './config/validate.js';
import { apiRouter } from './routes/api.js';
import { aiRouter } from './routes/ai.js';
import { webhooksRouter } from './webhooks/router.js';
import { authRouter } from './routes/auth.js';
import { connectionsRouter } from './routes/connections.js';
import { oauthRouter } from './routes/oauth.js';
import { closeDb, migrate } from './db/client.js';
import { startPoller, stopPoller } from './queues/poller.js';
import { startQueue, stopQueue } from './queues/index.js';
import { startOutboundRetry, stopOutboundRetry } from './outbound/retry.js';
import { mountQueueDashboard } from './queues/dashboard.js';
import { webhookLimiter, apiLimiter } from './middleware/rate-limit.js';

assertSecureConfig();
await migrate();

const app = express();
if (config.isProd) app.set('trust proxy', 1);

// En-têtes de sécurité de base (complétés par le reverse proxy TLS).
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=()');
  if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

app.use(cors({
  origin(origin, cb) {
    if (!origin) return cb(null, true); // curl/server-to-server
    if (config.allowedOrigins.includes(origin)) return cb(null, true);
    // En dev on accepte localhost et 127.0.0.1 sur n'importe quel port (Vite, etc.).
    if (!config.isProd && /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin)) return cb(null, true);
    return cb(new Error('CORS: origine non autorisée'));
  },
  credentials: true,
}));

// On garde le corps brut : indispensable pour vérifier les signatures (Slack, etc.).
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { (req as any).rawBody = buf; },
}));
app.use(cookieParser());

// Journal léger : requêtes lentes ou en erreur (sans bruit sur chaque hit).
app.use((req, res, next) => {
  const started = Date.now();
  res.on('finish', () => {
    const ms = Date.now() - started;
    if (res.statusCode >= 500 || ms > 3000) {
      console.warn(`[http] ${req.method} ${req.originalUrl} -> ${res.statusCode} (${ms} ms)`);
    }
  });
  next();
});

app.use('/auth', oauthRouter);
app.use('/auth', authRouter);
app.use('/api/connections', apiLimiter, connectionsRouter);
app.use('/api', apiLimiter, aiRouter);
app.use('/api', apiLimiter, apiRouter);
app.use('/webhooks', webhookLimiter, webhooksRouter);
mountQueueDashboard(app);

// Hébergement « tout-en-un » (ex. Render) : si le client a été compilé à côté,
// le serveur sert aussi le SPA et son fallback. Avec nginx/Docker, client/dist
// n'existe pas dans l'image serveur : rien ne change.
const serverDir = path.dirname(fileURLToPath(import.meta.url));
const clientDist = process.env.CLIENT_DIST
  ? path.resolve(process.env.CLIENT_DIST)
  : path.resolve(serverDir, '../../client/dist');
const clientIndex = path.join(clientDist, 'index.html');
if (process.env.SERVE_CLIENT !== 'false' && fs.existsSync(clientIndex)) {
  const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
  const isBackendPath = (p: string) => /^\/(?:api|auth|webhooks|admin)(?:\/|$)/.test(p);

  app.use((req, res, next) => {
    if (!isBackendPath(req.path)) res.setHeader('Content-Security-Policy', CSP);
    next();
  });
  app.use(express.static(clientDist, {
    index: false,
    maxAge: '1h',
    setHeaders(res, filePath) {
      if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-cache');
    },
  }));
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (isBackendPath(req.path)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(clientIndex);
  });
  console.log(`Client statique servi depuis ${clientDist}`);
}

app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (err?.message?.startsWith('CORS:')) return res.status(403).json({ error: err.message });
  console.error(err);
  res.status(500).json({ error: 'erreur serveur' });
});

app.listen(config.port, '0.0.0.0', () => {
  console.log(`Serveur sur http://localhost:${config.port}`);
  if (process.env.NODE_ENV !== 'test') {
    void startQueue();
    startPoller();
    startOutboundRetry();
  }
});

async function shutdown() {
  stopPoller();
  stopOutboundRetry();
  await stopQueue();
  await closeDb();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

/*
 * POINT D'ENTRÉE DU SERVEUR
 * ------------------------
 * 1. On exécute les migrations SQLite au démarrage
 * 2. On configure Express (JSON avec rawBody pour vérifier signatures HMAC)
 * 3. On monte les routes : /auth, /api, /webhooks
 * 4. Le serveur écoute sur le port configuré
 */
