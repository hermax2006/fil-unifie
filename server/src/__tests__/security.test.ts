import { describe, expect, it } from 'vitest';
import { createUser, findUserByEmail, updateUserPassword } from '../db/repos/users.repo.js';
import { createPasswordResetToken, findValidPasswordReset, consumePasswordReset } from '../db/repos/password-reset.repo.js';
import { logAudit, listRecentAudit, purgeAudit } from '../db/repos/audit.repo.js';
import { createSession, deleteSessionsForUser, getSession } from '../db/repos/sessions.repo.js';
import { randomBytes } from 'node:crypto';

describe('Réinitialisation de mot de passe', () => {
  it('crée un jeton valide à usage unique et invalide les anciens', async () => {
    const email = `reset-${randomBytes(4).toString('hex')}@example.com`;
    const user = await createUser(email, 'hash1');
    const first = await createPasswordResetToken(user.id);
    const second = await createPasswordResetToken(user.id);
    // Un seul jeton actif : le premier ne doit plus fonctionner.
    expect(await findValidPasswordReset(first.token)).toBeUndefined();
    const row = await findValidPasswordReset(second.token);
    expect(row?.user_id).toBe(user.id);
    expect(await consumePasswordReset(second.token)).toBe(true);
    expect(await findValidPasswordReset(second.token)).toBeUndefined();
    // Un jeton arbitraire ou mal formé est refusé.
    expect(await findValidPasswordReset('x'.repeat(64))).toBeUndefined();
    expect(await findValidPasswordReset('court')).toBeUndefined();
  });

  it('change le mot de passe et révoque toutes les sessions', async () => {
    const email = `pwd-${randomBytes(4).toString('hex')}@example.com`;
    const user = await createUser(email, 'old');
    const s1 = await createSession(user.id);
    const s2 = await createSession(user.id);
    expect(await updateUserPassword(user.id, 'new')).toBe(true);
    expect((await findUserByEmail(email))?.password_hash).toBe('new');
    await deleteSessionsForUser(user.id);
    expect(await getSession(s1.id)).toBeUndefined();
    expect(await getSession(s2.id)).toBeUndefined();
  });
});

describe('Journal d’audit', () => {
  it('enregistre les actions sensibles et supporte la purge', async () => {
    const email = `audit-${randomBytes(4).toString('hex')}@example.com`;
    const user = await createUser(email, 'hash');
    await logAudit({ userId: user.id, action: 'login_failed', ip: '127.0.0.1', meta: { reason: 'bad_password' } });
    const recent = await listRecentAudit(5);
    expect(recent.some((r) => r.action === 'login_failed' && r.user_id === user.id && r.meta_json?.includes('bad_password'))).toBe(true);
    expect(await purgeAudit(180)).toBeGreaterThanOrEqual(0);
  });
});
