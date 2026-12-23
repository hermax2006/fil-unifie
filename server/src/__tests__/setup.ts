import os from 'node:os';
import path from 'node:path';

// Tests PostgreSQL : opt-in explicite (TEST_DB_DRIVER=postgres + DATABASE_URL).
// Sans ce mode, base SQLite temporaire isolée pour ne jamais toucher les données live.
if (process.env.TEST_DB_DRIVER === 'postgres') {
  if (!/^postgres(ql)?:\/\//.test(process.env.DATABASE_URL ?? '')) {
    throw new Error('TEST_DB_DRIVER=postgres exige DATABASE_URL=postgresql://…');
  }
  process.env.DB_DRIVER = 'postgres';
  delete process.env.FIL_DB_PATH;
} else {
  delete process.env.DB_DRIVER;
  process.env.FIL_DB_PATH = path.join(os.tmpdir(), `fil-unifie-test-${process.pid}.sqlite`);
}

// Import dynamique : l'env doit être posé AVANT le chargement de db/client.ts.
const { migrate } = await import('../db/migrate.js');
await migrate();
