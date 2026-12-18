import { describe, expect, it } from 'vitest';
import { createUser, findUserByEmail, updateUserPassword } from '../db/repos/users.repo.js';
import { createPasswordResetToken, findValidPasswordReset, consumePasswordReset } from '../db/repos/password-reset.repo.js';
import { logAudit, listRecentAudit, purgeAudit } from '../db/repos/audit.repo.js';
import { createSession, deleteSessionsForUser, getSession } from '../db/repos/sessions.repo.js';
import { randomBytes } from 'node:crypto';

describe('Réinitialisation de mot de passe', () => {
  it('crée un jeton valide à usage unique et invalide les anciens', () => {
    const email = `reset-${randomBytes(4).toString('hex')}@example.com`;
    const user = createUser(email, 'hash1');
    const first = createPasswordResetToken(user.id);
    const second = createPasswordResetToken(user.id);
    // Un seul jeton actif : le premier ne doit plus fonctionner.
    expect(findValidPasswordReset(first.token)).toBeUndefined();
    const row = findValidPasswordReset(second.token);
    expect(row?.user_id).toBe(user.id);
    expect(consumePasswordReset(second.token)).toBe(true);
    expect(findValidPasswordReset(second.token)).toBeUndefined();
    // Un jeton arbitraire ou mal formé est refusé.
    expect(findValidPasswordReset('x'.repeat(64))).toBeUndefined();
    expect(findValidPasswordReset('court')).toBeUndefined();
  });

  it('change le mot de passe et révoque toutes les sessions', () => {
    const email = `pwd-${randomBytes(4).toString('hex')}@example.com`;
    const user = createUser(email, 'old');
    const s1 = createSession(user.id);
    const s2 = createSession(user.id);
    expect(updateUserPassword(user.id, 'new')).toBe(true);
    expect(findUserByEmail(email)?.password_hash).toBe('new');
    deleteSessionsForUser(user.id);
    expect(getSession(s1.id)).toBeUndefined();
    expect(getSession(s2.id)).toBeUndefined();
  });
});

describe('Journal d’audit', () => {
  it('enregistre les actions sensibles et supporte la purge', () => {
    const email = `audit-${randomBytes(4).toString('hex')}@example.com`;
    const user = createUser(email, 'hash');
    logAudit({ userId: user.id, action: 'login_failed', ip: '127.0.0.1', meta: { reason: 'bad_password' } });
    const recent = listRecentAudit(5);
    expect(recent.some((r) => r.action === 'login_failed' && r.user_id === user.id && r.meta_json?.includes('bad_password'))).toBe(true);
    expect(purgeAudit(180)).toBeGreaterThanOrEqual(0);
  });
});
