import nodemailer from 'nodemailer';
import { config } from '../config/index.js';

export function smtpConfigured(): boolean {
  return !!config.smtpHost;
}

/** Envoie un email via SMTP (config SMTP_HOST/PORT/USER/PASS/FROM). */
export async function sendMail(message: { to: string; subject: string; text: string; html?: string }): Promise<void> {
  if (!smtpConfigured()) throw new Error('SMTP non configuré (SMTP_HOST manquant)');
  const transport = nodemailer.createTransport({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPass ?? '' } : undefined,
  });
  await transport.sendMail({
    from: config.mailFrom,
    to: message.to,
    subject: message.subject,
    text: message.text,
    html: message.html,
  });
}
