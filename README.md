# Fil unifié

Un fil unique qui rassemble les messages et notifications de plusieurs applications.

## Structure

```
fil-unifie/
├── shared/           Types partagés (UnifiedEvent, ConnectorInfo), dossier unique
├── client/           React + Vite (fil, catalogue ; voix à venir dans src/voice)
└── server/src/
    ├── config/       Variables d'env et config
    ├── crypto/       Chiffrement AES-256-GCM des tokens
    ├── db/           SQLite (WAL) ou PostgreSQL + migrations + repositories
    ├── connectors/   Un module par app + base.connector + registry
    ├── webhooks/     Réception, vérification de signature, mise en file
    ├── sse/          Flux temps réel
    ├── auth/         Sessions (cookie httpOnly) + middlewares
    ├── oauth/        OAuth Google / Microsoft / Slack (PKCE-free, state anti-CSRF)
    ├── routes/       Routes API Express
    ├── utils/        Validation, dates, divers
    └── queues/       File + traitement (en mémoire, BullMQ plus tard)
```

## Démarrer

```bash
npm install
npm run dev:server     # http://localhost:4000
npm run dev:client     # http://localhost:5173 (dans un autre terminal)
```

## Base de données (SQLite ou PostgreSQL)

Par défaut, l'app utilise SQLite (`server/data/fil-unifie.sqlite`). Pour passer sur PostgreSQL
(recommandé en production), crée une base puis :

```bash
DB_DRIVER=postgres DATABASE_URL=postgresql://user:password@localhost:5432/fil_unifie npm run dev:server
```

Le schéma PostgreSQL est créé automatiquement au démarrage (`db/schema-pg.sql`, verrou advisory
pour supporter plusieurs instances). Les tests tournent sur SQLite temporaire par défaut ; pour
les valider contre PostgreSQL : `TEST_DB_DRIVER=postgres DATABASE_URL=postgresql://… npm test -w server`.

## Tester sans aucune app connectée

Avec le serveur lancé, envoie un événement via le webhook générique
(en local, le secret par défaut est `dev-secret`) :

```bash
curl -X POST http://localhost:4000/webhooks/webhook/moi \
  -H "Content-Type: application/json" \
  -H "x-webhook-secret: dev-secret" \
  -d '{"title":"Test","body":"Mon premier événement","author":"Moi"}'
```

Il apparaît dans le fil du client en direct.

## Connexions OAuth (recommandé, optionnel)

Sans identifiants OAuth, l'app propose le mot de passe d'application (Gmail/Outlook) ou le
webhook manuel. Avec, les boutons « Se connecter avec … » apparaissent dans l'assistant et
les réglages.

| Fournisseur | Variables | Redirect URI | Scopes |
|---|---|---|---|
| Google (Gmail) | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | `http://localhost:4000/auth/google/callback` | `https://mail.google.com/` (API Gmail activée, scope ajouté dans *Data Access*) |
| Google (Agenda) | idem | `http://localhost:4000/auth/google/calendar/callback` | `calendar.readonly` |
| Microsoft / Outlook | `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET` | `http://localhost:4000/auth/microsoft/callback` | `IMAP.AccessAsUser.All`, `SMTP.Send`, `offline_access`, `openid email profile` |
| Slack | `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `SLACK_SIGNING_SECRET` | `http://localhost:4000/auth/slack/callback` | `chat:write`, `channels:history`, `users:read`, `team:read`… |

`PUBLIC_BASE_URL` sert de base aux redirect URIs ; en production mets l'URL HTTPS publique.

## IA (optionnel)

Résumé des non-lus et brouillon de réponse suggéré, via une API compatible OpenAI
(OpenAI, Groq, OpenRouter, Ollama local…). Sans clé, les boutons IA sont masqués.

| Variables | Défaut | Rôle |
|---|---|---|
| `AI_API_KEY` | — | Clé du fournisseur (active l'IA) |
| `AI_BASE_URL` | `https://api.openai.com/v1` | Endpoint compatible `/chat/completions` |
| `AI_MODEL` | `gpt-4o-mini` | Modèle utilisé |

Endpoints : `GET /api/ai/available`, `POST /api/ai/summary`, `POST /api/ai/draft/:eventId`.

## Ajouter une app

1. Créer `server/src/connectors/monapp.connector.ts` (étendre `BaseConnector` :
   `verifyWebhook`, `normalize`).
2. L'ajouter à la liste dans `connectors/registry.ts`.

## Inclus

- Connecteurs : IMAP/SMTP (Gmail, Outlook, tout serveur) avec ou sans OAuth, Telegram (lecture + réponse),
  Slack (lecture + réponse), RSS/Atom, Google Agenda (lecture), webhook générique.
- IA optionnelle : résumé des non-lus et brouillon de réponse (relu avant envoi).
- Fil temps réel (SSE), catalogue d'apps, réponses depuis le fil, pièces jointes, comptes multi-utilisateurs.
- Vérification de signature sur tous les webhooks ; en production, les secrets sont obligatoires (voir `.env.example`).

## Déploiement production (VPS + HTTPS)

Prérequis : un VPS avec Docker + le plugin Compose, un domaine pointant sur son IP (A/AAAA).

```bash
git clone https://github.com/hermax2006/fil-unifie.git /srv/fil-unifie && cd /srv/fil-unifie
cp .env.production.example .env.production
# Éditer .env.production : TOKEN_ENC_KEY, POSTGRES_PASSWORD, QUEUE_ADMIN_USER/PASS,
# PUBLIC_BASE_URL=https://ton-domaine.tld, OAuth/SMTP/IA selon besoin.
docker compose --env-file .env.production up -d --build
```

1. **Caddy (TLS automatique)** : copier `deploy/Caddyfile.example` vers
   `/etc/caddy/Caddyfile` (remplacer le domaine et l'email), puis `systemctl reload caddy`.
   Caddy termine HTTPS et proxifie vers le port `WEB_PORT` (8080 par défaut).
2. **Migration des données SQLite existantes** (optionnel, avant la mise en service Postgres) :
   copier la sauvegarde `.sqlite` dans le volume (`docker compose --env-file .env.production cp backup.sqlite server:/app/data/fil-unifie.sqlite`),
   puis `docker compose --env-file .env.production exec server npm run migrate:sqlite-to-pg -w server`
   (ou depuis le dépôt avec `FIL_DB_PATH=… DATABASE_URL=… npm run migrate:sqlite-to-pg -w server`).
3. **Sauvegarde quotidienne** : cron sur le VPS (rétention 14 j) —
   - SQLite : `15 3 * * * cd /srv/fil-unifie && BACKUP_DIR=/var/backups/fil docker compose --env-file .env.production exec -T server npm run backup -w server >> /var/log/fil-backup.log 2>&1`
   - PostgreSQL : `15 3 * * * cd /srv/fil-unifie && docker compose --env-file .env.production exec -T postgres pg_dump -U fil -d fil_unifie > /var/backups/fil/fil-$(date +\%F).sql && find /var/backups/fil -name 'fil-*.sql' -mtime +14 -delete`
4. **Mise à jour** : `git pull && docker compose --env-file .env.production up -d --build`.
5. **Validation** : `https://ton-domaine.tld/api/health` renvoie `{"ok":true,"db":"ok",…}`,
   l’inscription/connexion fonctionne, le fil SSE se met à jour sans rechargement.

## Sécurité & sauvegardes (prod)

- **Mot de passe oublié** : `POST /auth/forgot-password` (réponse générique, jeton hashé 1 h, usage unique) et
  `POST /auth/reset-password` (révoque toutes les sessions). Configure `SMTP_HOST/PORT/USER/PASS/MAIL_FROM`.
  En dev sans SMTP, la réponse contient `devResetUrl` et l'UI affiche le lien.
- **Audit** : table `audit_log` (connexions réussies/échouées, inscriptions, reset, création/rotation/révocation
  d’endpoints webhook, mises à jour de jetons, suppression de connexion).
- **Démarrage sécurisé (prod)** : le serveur refuse de démarrer si `TOKEN_ENC_KEY` est absente/invalide
  (64 hex ou base64 de 32 octets), si `RATE_LIMIT_DISABLED=true`, ou si `QUEUE_ADMIN_USER/PASS` manque
  avec BullMQ. Un avertissement est émis si `PUBLIC_BASE_URL` n’est pas en HTTPS.
- **En-têtes** : `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy`,
  HSTS (requêtes HTTPS) côté serveur ; CSP + mêmes en-têtes côté nginx (police Google Fonts autorisée).
- **Sauvegardes** : `npm run backup -w server` (rétention `BACKUP_KEEP_DAYS`, défaut 14 j).
  - SQLite : copie cohérente à chaud + `integrity_check`.
  - PostgreSQL (`DB_DRIVER=postgres` + `DATABASE_URL`) : `pg_dump --format=plain` (binaire `pg_dump`
    requis dans le PATH, ou `docker compose exec -T postgres pg_dump -U fil -d fil_unifie > backup.sql`).
  - Cron quotidien exemple :
    `15 3 * * * cd /srv/fil-unifie && BACKUP_DIR=/var/backups/fil npm run backup -w server >> /var/log/fil-backup.log 2>&1`
  - **Restauration SQLite** : arrêter le serveur, remplacer `server/data/fil-unifie.sqlite` par le fichier sauvegardé
    (supprimer `-wal`/`-shm`), redémarrer.
  - **Restauration PostgreSQL** : `psql "$DATABASE_URL" -f backups/fil-unifie-….sql` (le dump est créé avec
    `--clean --if-exists` ; le serveur peut rester arrêté pendant la restauration).
- **Migration SQLite → PostgreSQL** : `FIL_DB_PATH=… DATABASE_URL=postgresql://… npm run migrate:sqlite-to-pg -w server`
  (copie toutes les tables dans l’ordre des clés étrangères, `ON CONFLICT DO NOTHING` ; `--truncate` pour vider
  la cible avant, destructif).

### Monitoring & déploiement HTTPS

- **Santé** : `GET /api/health` renvoie `{ ok, db, queue: { driver, ready }, uptime, version, timestamp }`
  (HTTP 503 si la base est injoignable). À brancher sur un uptime monitor (UptimeRobot, Better Stack…).
  Docker Compose utilise déjà ce endpoint en `healthcheck` (le service `web` démarre après `server`).
- **Logs** : requêtes HTTP lentes (> 3 s) ou en erreur (5xx) journalisées dans les logs du conteneur.
  Les échecs de polling/OAuth/outbound sont déjà loggés par le serveur.
- **Reverse proxy TLS** : Caddy en 2 lignes devant le port `WEB_PORT` (8080) :
  `ton-domaine.tld { reverse_proxy 127.0.0.1:8080 }` (HTTPS automatique via Let's Encrypt).
- **Sauvegardes** : voir « Sécurité & sauvegardes » plus haut (cron quotidien + rétention).

## À ajouter progressivement

PostgreSQL · hébergement HTTPS · monitoring · WhatsApp Business · transcription vocale · PWA · Capacitor · Tauri.
