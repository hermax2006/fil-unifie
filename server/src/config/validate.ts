import { config } from './index.js';
import { isValidTokenKey } from '../crypto/tokens.js';

/** Vérifications bloquantes au démarrage en production (fail-fast). */
export function assertSecureConfig(): void {
  if (!config.isProd) return;
  const errors: string[] = [];

  const key = process.env.TOKEN_ENC_KEY?.trim();
  if (!key) errors.push('TOKEN_ENC_KEY manquante');
  else if (!isValidTokenKey(key)) errors.push('TOKEN_ENC_KEY invalide (64 hex ou base64 de 32 octets)');
  else if (/change[-_]?moi|change_me/i.test(key)) errors.push('TOKEN_ENC_KEY utilise encore une valeur d’exemple');

  if (process.env.RATE_LIMIT_DISABLED === 'true') {
    errors.push('RATE_LIMIT_DISABLED=true interdit en production');
  }
  if (config.queueDriver === 'bullmq') {
    if (!process.env.QUEUE_ADMIN_USER || !process.env.QUEUE_ADMIN_PASS) {
      errors.push('QUEUE_ADMIN_USER et QUEUE_ADMIN_PASS requis en production (dashboard BullMQ)');
    }
  }

  if (errors.length > 0) {
    throw new Error(`Configuration de production invalide :\n- ${errors.join('\n- ')}`);
  }

  if (!/^https:\/\//.test(config.publicBaseUrl)) {
    console.warn('ATTENTION : PUBLIC_BASE_URL devrait être en https:// en production.');
  }
}
