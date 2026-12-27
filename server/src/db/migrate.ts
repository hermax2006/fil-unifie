import { dbDriver, rawSqlite, transaction } from './client.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPathToken } from '../webhooks/path-token.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
let db: ReturnType<typeof rawSqlite>;

function getVersion(): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY);`);
  const row = db.prepare('SELECT version FROM schema_version ORDER BY version DESC LIMIT 1').get() as { version: number } | undefined;
  return row?.version ?? 0;
}

function setVersion(v: number) {
  db.prepare('INSERT OR REPLACE INTO schema_version (version) VALUES (?)').run(v);
}

export async function migrate() {
  if (dbDriver === 'postgres') {
    const pgSchema = fs.readFileSync(path.join(__dirname, 'schema-pg.sql'), 'utf8');
    // Verrou consultatif : plusieurs instances (ou workers de test) peuvent
    // démarrer en même temps sans se marcher dessus pendant CREATE TABLE.
    await transaction(async (tx) => {
      await tx.exec("SELECT pg_advisory_xact_lock(hashtext('fil_unifie_schema'))");
      await tx.exec(pgSchema);
    });
    return;
  }
  db = rawSqlite();
  let current = getVersion();

  if (current < 1) {
    const schemaPath = path.join(__dirname, 'schema.sql');
    const schema = fs.readFileSync(schemaPath, 'utf8');
    db.exec(schema);
    current = 1;
    setVersion(1);
  }

  // v2: ajout read_at sur events (si absent)
  if (current < 2) {
    try {
      db.exec('ALTER TABLE events ADD COLUMN read_at TEXT');
    } catch (e: any) {
      if (!String(e?.message || '').includes('duplicate column name')) throw e;
    }
    setVersion(2);
    current = 2;
  }

  // v3: curseur de synchronisation + historique des runs
  if (current < 3) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_state (
        connection_id TEXT NOT NULL,
        resource TEXT NOT NULL DEFAULT 'default',
        cursor TEXT,
        last_polled_at TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (connection_id, resource),
        FOREIGN KEY (connection_id) REFERENCES connector_connections(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS sync_runs (
        id TEXT PRIMARY KEY,
        connection_id TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        status TEXT NOT NULL,
        events_count INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        FOREIGN KEY (connection_id) REFERENCES connector_connections(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sync_runs_connection ON sync_runs(connection_id, started_at DESC);
    `);
    setVersion(3);
    current = 3;
  }

  // v4: métadonnées de pièces jointes
  if (current < 4) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS event_attachments (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT,
        size INTEGER,
        FOREIGN KEY (event_id) REFERENCES events(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_event_attachments_event ON event_attachments(event_id);
    `);
    setVersion(4);
    current = 4;
  }

  // v5: hash des jetons d'URL webhook (les URL existantes doivent être régénérées)
  if (current < 5) {
    try {
      db.exec('ALTER TABLE webhook_endpoints ADD COLUMN path_token_hash TEXT');
    } catch (e: any) {
      if (!String(e?.message || '').includes('duplicate column name')) throw e;
    }
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_endpoints_token_hash ON webhook_endpoints(path_token_hash)');

    const rows = db.prepare(`
      SELECT id, path_token FROM webhook_endpoints
      WHERE path_token_hash IS NULL OR path_token <> path_token_hash
    `).all() as { id: string; path_token: string }[];
    const update = db.prepare('UPDATE webhook_endpoints SET path_token = ?, path_token_hash = ? WHERE id = ?');
    for (const row of rows) {
      const hash = hashPathToken(row.path_token);
      update.run(hash, hash, row.id);
    }

    setVersion(5);
    current = 5;
  }

  // v6: lien événement -> connexion + réponses sortantes (SMTP)
  if (current < 6) {
    try {
      db.exec('ALTER TABLE events ADD COLUMN connection_id TEXT');
    } catch (e: any) {
      if (!String(e?.message || '').includes('duplicate column name')) throw e;
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_events_connection ON events(connection_id)');
    db.exec(`
      CREATE TABLE IF NOT EXISTS outbound_messages (
        id TEXT PRIMARY KEY,
        event_id TEXT,
        connection_id TEXT,
        account_id TEXT NOT NULL,
        user_id TEXT,
        to_json TEXT NOT NULL,
        subject TEXT,
        body TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        provider_message_id TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbound_event ON outbound_messages(event_id);
      CREATE INDEX IF NOT EXISTS idx_outbound_account ON outbound_messages(account_id);
    `);
    setVersion(6);
    current = 6;
  }

  // v7: autoriser plusieurs connexions par connecteur (ex. deux boîtes IMAP).
  // SQLite ne peut pas supprimer une contrainte UNIQUE : on reconstruit la table.
  if (current < 7) {
    const table = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'connector_connections'"
    ).get() as { sql: string } | undefined;
    if (table?.sql?.includes('UNIQUE(account_id, connector_id)')) {
      db.pragma('foreign_keys = OFF');
      try {
        db.exec(`
          BEGIN;
          CREATE TABLE connector_connections_new (
            id TEXT PRIMARY KEY,
            account_id TEXT NOT NULL,
            connector_id TEXT NOT NULL,
            active INTEGER NOT NULL DEFAULT 1,
            config_json TEXT,
            encrypted_tokens_json TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
          );
          INSERT INTO connector_connections_new (
            id, account_id, connector_id, active, config_json, encrypted_tokens_json, created_at, updated_at
          )
          SELECT id, account_id, connector_id, active, config_json, encrypted_tokens_json, created_at, updated_at
          FROM connector_connections;
          DROP TABLE connector_connections;
          ALTER TABLE connector_connections_new RENAME TO connector_connections;
          COMMIT;
        `);
      } finally {
        db.pragma('foreign_keys = ON');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_connector_connections_account ON connector_connections(account_id)');
      const violations = db.pragma('foreign_key_check') as unknown[];
      if (violations.length > 0) throw new Error('foreign_key_check a échoué après la migration v7');
    }
    setVersion(7);
  }

  // v8: retry automatique des réponses + métadonnées PJ (dossier/UID IMAP).
  if (current < 8) {
    setVersion(8);
  }

  // v9: historique des livraisons webhook (débogage + visibilité côté UI).
  if (current < 9) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_deliveries (
        id TEXT PRIMARY KEY,
        endpoint_id TEXT NOT NULL,
        account_id TEXT NOT NULL,
        connector_id TEXT NOT NULL,
        status TEXT NOT NULL,
        events_count INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        source_ip TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (endpoint_id) REFERENCES webhook_endpoints(id) ON DELETE CASCADE
      );
    `);
    db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint ON webhook_deliveries(endpoint_id, created_at DESC)');
    setVersion(9);
  }

  // v10: journal d'audit + jetons de réinitialisation de mot de passe.
  if (current < 10) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS audit_log (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        account_id TEXT,
        action TEXT NOT NULL,
        ip TEXT,
        meta_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id);

      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens(user_id);
    `);
    setVersion(10);
  }

  // v11: clé de conversation (thread) pour regrouper les messages d'un fil.
  if (current < 11) {
    try {
      db.exec('ALTER TABLE events ADD COLUMN thread_id TEXT');
    } catch (e: any) {
      if (!String(e?.message || '').includes('duplicate column name')) throw e;
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_events_thread ON events(thread_id)');
    setVersion(11);
    current = 11;
  }

  // Colonnes optionnelles : ajout idempotent à chaque démarrage, pour couvrir
  // les bases dont schema_version a dépassé 8 avant l'ajout de meta_json.
  ensureColumns();
}

/** Ajoute une colonne si absente (SQLite : ALTER TABLE ... ADD COLUMN). */
function ensureColumn(table: string, column: string, definition: string) {
  const cols = db.pragma(`table_info(${table})`) as unknown as { name: string }[];
  if (!cols.some((c) => c.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureColumns() {
  ensureColumn('outbound_messages', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('event_attachments', 'meta_json', 'TEXT');
  ensureColumn('events', 'thread_id', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_thread ON events(thread_id)');
}
