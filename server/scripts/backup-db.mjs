import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.FIL_DB_PATH
  ? path.resolve(process.env.FIL_DB_PATH)
  : path.resolve(__dirname, '../data/fil-unifie.sqlite');
const backupDir = process.env.BACKUP_DIR
  ? path.resolve(process.env.BACKUP_DIR)
  : path.resolve(__dirname, '../backups');
const keepDays = Math.max(1, Number(process.env.BACKUP_KEEP_DAYS ?? 14));

if (!fs.existsSync(dbPath)) {
  console.error(`Backup: base introuvable (${dbPath})`);
  process.exit(1);
}
fs.mkdirSync(backupDir, { recursive: true });

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const dest = path.join(backupDir, `fil-unifie-${stamp}.sqlite`);

// .backup() de SQLite : copie cohérente en ligne (WAL inclus), sans arrêter le serveur.
const db = new Database(dbPath);
try {
  await db.backup(dest);
} finally {
  db.close();
}

// Vérifie l'intégrité de la copie avant de la considérer comme valide.
const check = new Database(dest, { readonly: true });
let result = '';
try {
  result = String(check.pragma('integrity_check', { simple: true }));
} finally {
  check.close();
}
if (result !== 'ok') {
  fs.rmSync(dest, { force: true });
  console.error(`Backup: vérification d'intégrité échouée (${result})`);
  process.exit(1);
}

// Purge des sauvegardes plus anciennes que BACKUP_KEEP_DAYS.
const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000;
let removed = 0;
for (const name of fs.readdirSync(backupDir)) {
  if (!/^fil-unifie-.*\.sqlite$/.test(name)) continue;
  const full = path.join(backupDir, name);
  if (fs.statSync(full).mtimeMs < cutoff) {
    fs.rmSync(full, { force: true });
    removed++;
  }
}

console.log(`Backup OK: ${dest} (${Math.round(fs.statSync(dest).size / 1024)} Ko, ${removed} ancienne(s) purgée(s))`);
