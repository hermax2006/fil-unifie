import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataDir = path.resolve(__dirname, '../../data');
fs.mkdirSync(dataDir, { recursive: true });

const pgUrl = process.env.DATABASE_URL;
// Postgres uniquement sur demande explicite (DB_DRIVER=postgres + DATABASE_URL).
// Les tests forcent SQLite via FIL_DB_PATH (priorité absolue).
export const dbDriver: 'sqlite' | 'postgres' =
  !process.env.FIL_DB_PATH && process.env.DB_DRIVER === 'postgres' && /^postgres(ql)?:\/\//.test(pgUrl ?? '')
    ? 'postgres'
    : 'sqlite';

export type SqlParam = string | number | boolean | bigint | null | undefined | Buffer | Date;

let pool: pg.Pool | undefined;
let sqlite: Database.Database | undefined;

/**
 * Supabase signe ses connexions Postgres avec sa propre autorité racine
 * (« Supabase Root 2021 CA »), absente du magasin de confiance de Node.
 * On retire `sslmode` de l'URL (sinon pg l'utilise et ignore l'option `ssl`)
 * et on fournit le certificat CA public embarqué, avec vérification stricte.
 */
function pgPoolConfig(url: string): pg.PoolConfig {
  let connectionString = url;
  let ssl: pg.PoolConfig['ssl'];
  try {
    const parsed = new URL(url);
    if (/(^|\.)supabase\.(com|co)$/i.test(parsed.hostname)) {
      for (const key of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'sslnegotiation']) {
        parsed.searchParams.delete(key);
      }
      const caPath = process.env.SUPABASE_CA_CERT_PATH
        ?? path.resolve(__dirname, '../../certs/prod-ca-2021.crt');
      ssl = { ca: fs.readFileSync(caPath, 'utf8'), rejectUnauthorized: true };
      connectionString = parsed.toString();
    }
  } catch {
    // URL non standard : on laisse pg gérer tel quel.
  }
  return {
    connectionString,
    ssl,
    max: Number(process.env.DB_POOL_MAX ?? 10),
    idleTimeoutMillis: 30_000,
  };
}

if (dbDriver === 'postgres') {
  // COUNT(*) / SUM() reviennent en BIGINT (chaîne par défaut côté pg) : on les convertit en nombre.
  pg.types.setTypeParser(20, (value: string) => Number(value));
  pool = new pg.Pool(pgPoolConfig(pgUrl!));
  pool.on('error', (err) => console.error('Postgres: erreur du pool', err));
} else {
  const dbPath = process.env.FIL_DB_PATH
    ? path.resolve(process.env.FIL_DB_PATH)
    : path.join(dataDir, 'fil-unifie.sqlite');
  sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.pragma('synchronous = NORMAL');
}

function normalizeSqlite(params: SqlParam[]): unknown[] {
  return params.map((p) => (p === undefined ? null : typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

/** Convertit les placeholders `?` (style SQLite) en `$1, $2…` (style Postgres). */
function toPgSql(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export interface Tx {
  all<T = any>(sql: string, params?: SqlParam[]): Promise<T[]>;
  get<T = any>(sql: string, params?: SqlParam[]): Promise<T | undefined>;
  run(sql: string, params?: SqlParam[]): Promise<{ changes: number }>;
  exec(sql: string): Promise<void>;
}

function pgExecutor(client: pg.Pool | pg.PoolClient): Tx {
  return {
    async all<T>(sql: string, params: SqlParam[] = []) {
      const res = await client.query(toPgSql(sql), params);
      return res.rows as T[];
    },
    async get<T>(sql: string, params: SqlParam[] = []) {
      const res = await client.query(toPgSql(sql), params);
      return res.rows[0] as T | undefined;
    },
    async run(sql: string, params: SqlParam[] = []) {
      const res = await client.query(toPgSql(sql), params);
      return { changes: res.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await client.query(sql);
    },
  };
}

function sqliteExecutor(): Tx {
  return {
    async all<T>(sql: string, params: SqlParam[] = []) {
      return sqlite!.prepare(sql).all(...normalizeSqlite(params)) as T[];
    },
    async get<T>(sql: string, params: SqlParam[] = []) {
      return sqlite!.prepare(sql).get(...normalizeSqlite(params)) as T | undefined;
    },
    async run(sql: string, params: SqlParam[] = []) {
      const info = sqlite!.prepare(sql).run(...normalizeSqlite(params));
      return { changes: info.changes };
    },
    async exec(sql: string) {
      sqlite!.exec(sql);
    },
  };
}

export function all<T = any>(sql: string, params: SqlParam[] = []): Promise<T[]> {
  return dbDriver === 'postgres' ? pgExecutor(pool!).all<T>(sql, params) : sqliteExecutor().all<T>(sql, params);
}

export function get<T = any>(sql: string, params: SqlParam[] = []): Promise<T | undefined> {
  return dbDriver === 'postgres' ? pgExecutor(pool!).get<T>(sql, params) : sqliteExecutor().get<T>(sql, params);
}

export function run(sql: string, params: SqlParam[] = []): Promise<{ changes: number }> {
  return dbDriver === 'postgres' ? pgExecutor(pool!).run(sql, params) : sqliteExecutor().run(sql, params);
}

/** Exécute un script multi-instructions (migrations). */
export async function exec(sql: string): Promise<void> {
  if (dbDriver === 'postgres') {
    const client = await pool!.connect();
    try {
      await client.query(sql);
    } finally {
      client.release();
    }
  } else {
    sqlite!.exec(sql);
  }
}

/** Transaction sérialisée (BEGIN/COMMIT/ROLLBACK). Ne jamais lancer de requêtes hors `tx` dedans. */
export async function transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (dbDriver === 'postgres') {
    const client = await pool!.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(pgExecutor(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  const tx = sqliteExecutor();
  sqlite!.exec('BEGIN');
  try {
    const result = await fn(tx);
    sqlite!.exec('COMMIT');
    return result;
  } catch (err) {
    try { sqlite!.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

/** Accès SQLite brut (migrations SQLite et tests uniquement). */
export function rawSqlite(): Database.Database {
  if (!sqlite) throw new Error('Accès SQLite indisponible en mode Postgres');
  return sqlite;
}

export async function closeDb(): Promise<void> {
  if (pool) await pool.end();
  if (sqlite) sqlite.close();
}

export { migrate } from './migrate.js';
