import { Router } from 'express';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { createUser, findUserByEmail, updateUserPassword } from '../db/repos/users.repo.js';
import { createSession, deleteSession, deleteSessionsForUser, getSession } from '../db/repos/sessions.repo.js';
import { requireAuth, type AuthRequest } from '../auth/middleware.js';
import { findOrCreateAccountForUser } from '../db/repos/accounts.repo.js';
import { validateBody } from '../utils/validate.js';
import { authLimiter } from '../middleware/rate-limit.js';
import { logAudit } from '../db/repos/audit.repo.js';
import { consumePasswordReset, createPasswordResetToken, findValidPasswordReset } from '../db/repos/password-reset.repo.js';
import { sendMail, smtpConfigured } from '../utils/mail.js';
import { config } from '../config/index.js';

export const authRouter = Router();

function clientIp(req: { ip?: string; headers?: Record<string, unknown> }): string | undefined {
  return req.ip || (typeof req.headers?.['x-forwarded-for'] === 'string' ? String(req.headers['x-forwarded-for']).split(',')[0].trim() : undefined);
}

function setSessionCookie(res: import('express').Response, sessionId: string) {
  res.cookie('session', sessionId, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    maxAge: 7 * 24 * 60 * 60 * 1000,
  });
}

const authSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
});

authRouter.post('/register', authLimiter, validateBody(authSchema), async (req, res) => {
  try {
    const { email, password } = (req as any).validatedBody as z.infer<typeof authSchema>;
    if (findUserByEmail(email)) return res.status(409).json({ error: 'cet email est déjà utilisé' });
    const hash = await bcrypt.hash(password, 10);
    const user = createUser(email, hash);
    const account = findOrCreateAccountForUser(user.id);
    const session = createSession(user.id);
    setSessionCookie(res, session.id);
    logAudit({ userId: user.id, accountId: account.id, action: 'register', ip: clientIp(req) });
    return res.json({ ok: true, user: { id: user.id, email: user.email, accountId: account.id } });
  } catch (e) {
    return res.status(500).json({ error: 'erreur serveur' });
  }
});

authRouter.post('/login', authLimiter, validateBody(authSchema), async (req, res) => {
  try {
    const { email, password } = (req as any).validatedBody as z.infer<typeof authSchema>;
    const user = findUserByEmail(email);
    if (!user) {
      logAudit({ action: 'login_failed', ip: clientIp(req), meta: { email: email.toLowerCase(), reason: 'unknown_user' } });
      return res.status(401).json({ error: 'identifiants invalides' });
    }
    const ok = await bcrypt.compare(password, user.password_hash);
    if (!ok) {
      logAudit({ userId: user.id, action: 'login_failed', ip: clientIp(req), meta: { reason: 'bad_password' } });
      return res.status(401).json({ error: 'identifiants invalides' });
    }
    const account = findOrCreateAccountForUser(user.id);
    // Rotation de session : l'ancien jeton éventuel est invalidé à la connexion.
    const oldToken = req.cookies?.session;
    if (oldToken) deleteSession(oldToken);
    const session = createSession(user.id);
    setSessionCookie(res, session.id);
    logAudit({ userId: user.id, accountId: account.id, action: 'login_success', ip: clientIp(req) });
    return res.json({ ok: true, user: { id: user.id, email: user.email, accountId: account.id } });
  } catch (e) {
    return res.status(500).json({ error: 'erreur serveur' });
  }
});

authRouter.post('/logout', (req, res) => {
  const token = req.cookies?.session;
  if (token) {
    const session = getSession(token);
    if (session) logAudit({ userId: session.user_id, action: 'logout', ip: clientIp(req) });
    deleteSession(token);
  }
  res.clearCookie('session');
  return res.json({ ok: true });
});

// Demande de réinitialisation : réponse générique (pas d'énumération des comptes).
const forgotSchema = z.object({ email: z.string().email() });
authRouter.post('/forgot-password', authLimiter, validateBody(forgotSchema), async (req, res) => {
  const { email } = (req as any).validatedBody as z.infer<typeof forgotSchema>;
  const generic = { ok: true, message: 'Si un compte existe pour cet email, un lien de réinitialisation a été envoyé.' };
  try {
    const user = findUserByEmail(email);
    if (!user) return res.json(generic);
    const { token } = createPasswordResetToken(user.id);
    const base = config.clientUrl || config.publicBaseUrl;
    const resetUrl = `${base}/?reset_token=${encodeURIComponent(token)}`;
    logAudit({ userId: user.id, action: 'password_reset_requested', ip: clientIp(req) });
    let emailed = false;
    if (smtpConfigured()) {
      try {
        await sendMail({
          to: user.email,
          subject: 'Fil unifié — réinitialisation de ton mot de passe',
          text: `Pour choisir un nouveau mot de passe, ouvre ce lien (valable 1 heure) :\n${resetUrl}\n\nSi tu n'es pas à l'origine de cette demande, ignore cet email.`,
          html: `<p>Pour choisir un nouveau mot de passe, ouvre ce lien (valable 1 heure) :</p><p><a href="${resetUrl}">${resetUrl}</a></p><p>Si tu n'es pas à l'origine de cette demande, ignore cet email.</p>`,
        });
        emailed = true;
      } catch (err) {
        console.error('Envoi email de réinitialisation impossible', err);
      }
    }
    // En développement sans SMTP, on renvoie le lien pour pouvoir tester le parcours.
    if (!config.isProd && !emailed) return res.json({ ...generic, devResetUrl: resetUrl });
    return res.json(generic);
  } catch (err) {
    console.error('Demande de réinitialisation', err);
    return res.json(generic);
  }
});

const resetSchema = z.object({
  token: z.string().min(32),
  password: z.string().min(8, '8 caractères minimum'),
});
authRouter.post('/reset-password', authLimiter, validateBody(resetSchema), async (req, res) => {
  try {
    const { token, password } = (req as any).validatedBody as z.infer<typeof resetSchema>;
    const reset = findValidPasswordReset(token);
    if (!reset) return res.status(400).json({ error: 'lien invalide ou expiré' });
    const hash = await bcrypt.hash(password, 10);
    updateUserPassword(reset.user_id, hash);
    consumePasswordReset(token);
    // Toutes les sessions existantes sont révoquées après changement de mot de passe.
    deleteSessionsForUser(reset.user_id);
    logAudit({ userId: reset.user_id, action: 'password_reset_completed', ip: clientIp(req) });
    res.clearCookie('session');
    return res.json({ ok: true });
  } catch (err) {
    console.error('Réinitialisation de mot de passe', err);
    return res.status(500).json({ error: 'erreur serveur' });
  }
});

authRouter.get('/me', requireAuth, (req: AuthRequest, res) => {
  const account = req.userId ? findOrCreateAccountForUser(req.userId) : null;
  return res.json({ user: { ...req.user, accountId: account?.id } });
});
