import Database from 'better-sqlite3';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sqlitePath = process.env.FIL_DB_PATH
  ? path.resolve(process.env.FIL_DB_PATH)
  : path.resolve(__dirname, '../data/fil-unifie.sqlite');
const databaseUrl = process.env.DATABASE_URL ?? '';
const args = new Set(process.argv.slice(2));

if (!fs.existsSync(sqlitePath)) {
  console.error(`Source SQLite introuvable : ${sqlitePath}`);
  process.exit(1);
}
if (!/^postgres(ql)?:\/\//.test(databaseUrl)) {
  console.error('DATABASE_URL=postgresql://… requis pour la cible PostgreSQL.');
  process.exit(1);
}

const schemaCandidates = [
  path.resolve(__dirname, '../src/db/schema-pg.sql'),
  path.resolve(__dirname, '../dist/db/schema-pg.sql'),
];
const schemaPath = schemaCandidates.find((p) => fs.existsSync(p));
if (!schemaPath) {
  console.error('schema-pg.sql introuvable.');
  process.exit(1);
}

// Ordre compatible avec les clés étrangères.
const TABLES = [
  'users',
  'accounts',
  'connector_connections',
  'webhook_endpoints',
  'events',
  'event_attachments',
  'sessions',
  'sync_state',
  'sync_runs',
  'outbound_messages',
  'webhook_deliveries',
  'audit_log',
  'password_reset_tokens',
  'schema_version',
];
const BATCH_SIZE = 200;

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

const sqlite = new Database(sqlitePath, { readonly: true });
const existingTables = new Set(
  sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
);
const sourceTables = TABLES.filter((t) => existingTables.has(t));
for (const name of existingTables) {
  if (!TABLES.includes(name) && !name.startsWith('sqlite_')) {
    console.warn(`Table SQLite ignorée (absente de la liste connue) : ${name}`);
  }
}

// Supabase utilise sa propre CA racine, absente du magasin de confiance de Node.
// On retire sslmode (qui écraserait l'option ssl) et on fournit le certificat public.
function pgClientConfig(url) {
  try {
    const parsed = new URL(url);
    if (/(^|\.)supabase\.(com|co)$/i.test(parsed.hostname)) {
      for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslnegotiation']) {
        parsed.searchParams.delete(key);
      }
      const caPath = process.env.SUPABASE_CA_CERT_PATH
        ?? path.resolve(__dirname, '../certs/prod-ca-2021.crt');
      return {
        connectionString: parsed.toString(),
        ssl: { ca: fs.readFileSync(caPath, 'utf8'), rejectUnauthorized: true },
      };
    }
  } catch {
    // URL non standard : on laisse pg gérer tel quel.
  }
  return { connectionString: url };
}

const client = new pg.Client(pgClientConfig(databaseUrl));
await client.connect();

try {
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  await client.query('BEGIN');
  await client.query("SELECT pg_advisory_xact_lock(hashtext('fil_unifie_schema'))");
  await client.query(schemaSql);
  await client.query('COMMIT');

  if (args.has('--truncate')) {
    console.log('--truncate : vidage des tables cibles…');
    await client.query(`TRUNCATE TABLE ${TABLES.map(quoteIdent).join(', ')} CASCADE`);
  }

  console.log(`Migration ${sqlitePath} -> PostgreSQL`);
  let totalInserted = 0;
  let totalRows = 0;

  await client.query('BEGIN');
  try {
    for (const table of sourceTables) {
      const sqliteCols = sqlite.prepare(`PRAGMA table_info(${quoteIdent(table)})`).all().map((c) => c.name);
      const pgColsResult = await client.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1",
        [table],
      );
      const pgCols = new Set(pgColsResult.rows.map((r) => r.column_name));
      const columns = sqliteCols.filter((c) => pgCols.has(c));
      const ignored = sqliteCols.filter((c) => !pgCols.has(c));
      if (ignored.length) console.warn(`  ${table}: colonnes ignorées côté Postgres : ${ignored.join(', ')}`);

      const rows = sqlite.prepare(`SELECT ${columns.map(quoteIdent).join(', ')} FROM ${quoteIdent(table)}`).all();
      totalRows += rows.length;
      if (rows.length === 0) {
        console.log(`  ${table}: 0 ligne`);
        continue;
      }

      const colSql = columns.map(quoteIdent).join(', ');
      const conflict = table === 'schema_version' ? 'ON CONFLICT (version) DO NOTHING' : 'ON CONFLICT DO NOTHING';
      let inserted = 0;
      for (let start = 0; start < rows.length; start += BATCH_SIZE) {
        const batch = rows.slice(start, start + BATCH_SIZE);
        const params = [];
        const tuples = batch.map((row) => {
          const placeholders = columns.map((c) => {
            const value = row[c];
            params.push(value === undefined ? null : value);
            return `$${params.length}`;
          });
          return `(${placeholders.join(', ')})`;
        });
        const res = await client.query(
          `INSERT INTO ${quoteIdent(table)} (${colSql}) VALUES ${tuples.join(', ')} ${conflict}`,
          params,
        );
        inserted += res.rowCount ?? 0;
      }
      totalInserted += inserted;
      const skipped = rows.length - inserted;
      console.log(`  ${table}: ${rows.length} ligne(s), ${inserted} insérée(s)${skipped ? `, ${skipped} déjà présente(s)` : ''}`);
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  }

  console.log(`Terminé : ${totalRows} ligne(s) lue(s), ${totalInserted} insérée(s).`);
  if (totalInserted < totalRows && !args.has('--truncate')) {
    console.log('Astuce : utilise --truncate pour repartir d’une cible vide (destructif).');
  }
} finally {
  await client.end();
  sqlite.close();
}
