import os from 'node:os';
import path from 'node:path';

// Base de test isolée : jamais la base réelle (données live, non-lus globaux…).
process.env.FIL_DB_PATH = path.join(os.tmpdir(), `fil-unifie-test-${process.pid}.sqlite`);

// Import dynamique : l'env doit être posé AVANT le chargement de db/client.ts.
const { migrate } = await import('../db/migrate.js');
migrate();
