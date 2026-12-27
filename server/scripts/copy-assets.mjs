import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, '..');
const fromDir = path.join(serverRoot, 'src', 'db');
const toDir = path.join(serverRoot, 'dist', 'db');

fs.mkdirSync(toDir, { recursive: true });
for (const file of ['schema.sql', 'schema-pg.sql']) {
  fs.copyFileSync(path.join(fromDir, file), path.join(toDir, file));
}
console.log('Schémas SQL copiés dans dist/db');
