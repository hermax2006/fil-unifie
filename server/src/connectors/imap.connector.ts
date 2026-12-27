import type { EventAttachment, NewEvent } from '@fil/shared';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import { BaseConnector, type PollContext, type PollResult, type WebhookRequest, type ReplyContext, type ReplyResult, type AttachmentRef, type DownloadAttachmentResult } from './base.connector.js';
import { imapThreadId } from '../utils/threads.js';

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toIso(value: string | Date | undefined): string | undefined {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function mailboxesFrom(config: Record<string, unknown>): string[] {
  const list = Array.isArray(config.mailboxes)
    ? config.mailboxes.map(asString).filter((m): m is string => !!m)
    : [];
  if (list.length > 0) return list;
  return [asString(config.mailbox) ?? 'INBOX'];
}

function connectionFrom(ctx: PollContext) {
  const host = asString(ctx.config.host);
  const user = asString(ctx.config.user);
  // Google affiche le mot de passe d'application avec des espaces (« xxxx xxxx xxxx xxxx ») :
  // on les retire automatiquement pour éviter un échec d'authentification bête.
  const pass = (asString(ctx.tokens?.pass) ?? '').replace(/\s+/g, '');
  // Compte connecté via OAuth (Google) : XOAUTH2, pas de mot de passe.
  const accessToken = asString(ctx.tokens?.accessToken);
  const oauth = ctx.tokens?.authType === 'oauth2' && !!accessToken;
  if (!host) throw new Error('IMAP: config.host requis');
  if (!user) throw new Error('IMAP: config.user requis');
  if (!oauth && !pass) throw new Error('IMAP: tokens.pass ou jeton OAuth requis');
  return {
    host,
    user,
    pass,
    accessToken,
    oauth,
    port: asNumber(ctx.config.port, 993),
    secure: ctx.config.secure !== false,
  };
}

/** Sujet de réponse sans empiler les « Re: ». */
/** Curseur UID d'un dossier : `uid:<uidvalidity>:<dernier_uid_traité>`. */
export function formatUidCursor(uidValidity: string, lastUid: number): string {
  return `uid:${uidValidity}:${lastUid}`;
}

/** Relit un curseur UID ; renvoie undefined pour un ancien curseur ISO (date). */
export function parseUidCursor(cursor: string | undefined): { uidValidity: string; lastUid: number } | undefined {
  if (!cursor || !cursor.startsWith('uid:')) return undefined;
  const rest = cursor.slice(4);
  const sep = rest.lastIndexOf(':');
  if (sep <= 0) return undefined;
  const uidValidity = rest.slice(0, sep);
  const lastUid = Number(rest.slice(sep + 1));
  if (!uidValidity || !Number.isInteger(lastUid) || lastUid < 0) return undefined;
  return { uidValidity, lastUid };
}

export function replySubject(original?: string): string {
  const title = original?.trim();
  if (!title) return 'Re: (sans objet)';
  return /^re\s*:/i.test(title) ? title : `Re: ${title}`;
}

function smtpFrom(ctx: ReplyContext) {
  const host = asString(ctx.config.smtpHost) ?? asString(ctx.config.host);
  const user = asString(ctx.config.smtpUser) ?? asString(ctx.config.user);
  const pass = ((asString(ctx.tokens?.smtpPass) ?? asString(ctx.tokens?.pass)) ?? '').replace(/\s+/g, '');
  const accessToken = asString(ctx.tokens?.accessToken);
  const oauth = ctx.tokens?.authType === 'oauth2' && !!accessToken;
  if (!host) throw new Error('SMTP: config.smtpHost ou config.host requis');
  if (!user) throw new Error('SMTP: config.smtpUser ou config.user requis');
  if (!oauth && !pass) throw new Error('SMTP: mot de passe ou jeton OAuth requis');
  const port = asNumber(ctx.config.smtpPort, 465);
  const secure = ctx.config.smtpSecure !== undefined ? !!ctx.config.smtpSecure : port === 465;
  const from = asString(ctx.config.from) ?? asString(ctx.config.smtpFrom) ?? user;
  const auth = oauth
    ? { type: 'OAuth2' as const, user, accessToken: accessToken! }
    : { user, pass };
  return { host, port, secure, user, pass, accessToken, oauth, from, auth };
}

/** Rend les erreurs IMAP lisibles : imapflow renvoie « Command failed » sans le détail du serveur. */
function imapError(err: unknown): Error {
  const e = err as { message?: string; response?: string; text?: string };
  const detail = e?.response ?? e?.text;
  return new Error(detail ? `IMAP: ${e.message} — ${detail}` : `IMAP: ${e.message ?? String(err)}`);
}

function cleanHeader(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Envoi via l'API Gmail (HTTPS 443) pour les comptes Google OAuth.
 * Indispensable sur Render gratuit, qui bloque les ports SMTP 465/587.
 * Le scope `https://mail.google.com/` autorise déjà gmail.send.
 */
async function sendViaGmailApi(ctx: ReplyContext): Promise<ReplyResult> {
  const accessToken = asString(ctx.tokens?.accessToken);
  if (!accessToken) throw new Error('Gmail API : jeton OAuth manquant');
  const from = asString(ctx.config.from) ?? asString(ctx.config.smtpFrom) ?? asString(ctx.config.user);
  if (!from) throw new Error('Gmail API : expéditeur introuvable');
  const to = ctx.to.map(asString).filter((v): v is string => !!v).map(cleanHeader);
  if (to.length === 0) throw new Error('Gmail API : destinataire requis');

  // Nodemailer construit le MIME brut (encodage des accents, headers de threading).
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
  const inReplyTo = ctx.inReplyTo ? cleanHeader(ctx.inReplyTo) : undefined;
  const references = (ctx.references?.length ? ctx.references : inReplyTo ? [inReplyTo] : [])
    .map((r) => cleanHeader(r));
  const built = await transport.sendMail({
    from: cleanHeader(from),
    to,
    subject: ctx.subject ?? replySubject(),
    text: ctx.body,
    inReplyTo,
    references: references.length ? references : undefined,
  });
  const rawBuffer = Buffer.isBuffer(built.message) ? built.message : Buffer.from(String(built.message));

  let res: Response;
  try {
    res = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ raw: rawBuffer.toString('base64url') }),
      signal: AbortSignal.timeout(20000),
    });
  } catch (err: any) {
    const cause = err?.cause?.code ?? err?.cause?.message;
    throw new Error(`Gmail API injoignable : ${err?.message ?? err}${cause ? ` (${cause})` : ''}`);
  }
  const data = (await res.json().catch(() => ({}))) as { id?: string; error?: { message?: string } };
  if (!res.ok) throw new Error(`Gmail API : ${data.error?.message ?? `HTTP ${res.status}`}`);
  return { messageId: data.id ? String(data.id) : undefined };
}

function makeClient(info: ReturnType<typeof connectionFrom>): ImapFlow {
  return new ImapFlow({
    host: info.host,
    port: info.port,
    secure: info.secure,
    // XOAUTH2 (Google) ou mot de passe/mot de passe d'application.
    auth: info.oauth ? { user: info.user, accessToken: info.accessToken! } : { user: info.user, pass: info.pass },
    logger: false,
    // Timeouts courts : sans eux, une connexion qui traîne bloque la requête
    // HTTP jusqu'à la coupure du proxy/navigateur (réponse vide côté client).
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  });
}

/**
 * Connecteur IMAP.
 * - config (non sensible) : host, port, secure, user, mailbox ou mailboxes[]
 * - tokens (chiffrés en BDD) : pass (mot de passe ou mot de passe d'application)
 *
 * On interroge chaque dossier depuis la dernière synchronisation, puis on
 * convertit les messages en événements. Les doublons sont éliminés par
 * dedup_key (Message-ID). Seules les métadonnées des pièces jointes sont gardées.
 */
export class ImapConnector extends BaseConnector {
  readonly info = {
    id: 'imap',
    name: 'IMAP (mail)',
    category: 'Mail, agenda, fichiers',
    access: 'gratuit' as const,
    canReply: true,
    status: 'available' as const,
  };

  normalize(_req: WebhookRequest, _accountId: string): NewEvent[] {
    return [];
  }

  async test(ctx: PollContext): Promise<Record<string, unknown>> {
    const info = connectionFrom(ctx);
    const configured = mailboxesFrom(ctx.config);
    const client = makeClient(info);
    // Selon le serveur, l'échec remonte au connect() (rejet) ou plus tard
    // (socket coupée -> « Connection not available ») : on garde l'erreur d'origine.
    let clientError: unknown = null;
    client.on('error', (err) => { clientError = err; });
    try {
      await client.connect();
      const list = await client.list();
      const mailboxes = list.map((m) => m.path);
      const missing = configured.filter((m) => !mailboxes.includes(m));
      return { ok: true, configured, mailboxes, missing };
    } catch (err) {
      throw imapError(clientError ?? err);
    } finally {
      try {
        await client.logout();
      } catch {
        // Connexion déjà fermée.
      }
    }
  }

  async reply(ctx: ReplyContext): Promise<ReplyResult> {
    const oauthGoogle = ctx.tokens?.authType === 'oauth2'
      && (asString(ctx.tokens?.provider) ?? 'google') === 'google'
      && !!asString(ctx.tokens?.accessToken);
    if (oauthGoogle) return sendViaGmailApi(ctx);

    const smtp = smtpFrom(ctx);
    const to = ctx.to.map(asString).filter((v): v is string => !!v);
    if (to.length === 0) throw new Error('SMTP: destinataire requis');

    const transporter = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.secure,
      auth: smtp.auth as any,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    });

    const info = await transporter.sendMail({
      from: smtp.from,
      to,
      subject: ctx.subject ?? replySubject(),
      text: ctx.body,
      inReplyTo: ctx.inReplyTo,
      references: ctx.references?.length ? ctx.references : ctx.inReplyTo,
    });

    return { messageId: info.messageId };
  }

  /**
   * Télécharge le contenu d'une pièce jointe à la demande.
   * Stratégie :
   *  - dossier + UID connus (nouveaux événements) -> fetch direct,
   *  - sinon recherche du message par Message-ID dans les dossiers configurés
   *    (anciens événements, qui n'avaient pas ces métadonnées).
   */
  async downloadAttachment(ctx: PollContext, params: AttachmentRef): Promise<DownloadAttachmentResult> {
    const info = connectionFrom(ctx);
    const mailboxes = params.mailbox ? [params.mailbox] : mailboxesFrom(ctx.config);
    const client = makeClient(info);
    try {
      await client.connect();
      for (const mailbox of mailboxes) {
        let lock;
        try {
          lock = await client.getMailboxLock(mailbox);
        } catch {
          continue; // dossier inaccessible : on essaie le suivant
        }
        try {
          // Cible du message : par UID direct, sinon par recherche Message-ID.
          let uids: number[] = [];
          if (params.uid) {
            uids = [params.uid];
          } else if (params.messageId) {
            const found = (await client.search({ header: { 'message-id': params.messageId } }, { uid: true })) || [];
            uids = found.map(Number).filter((n) => Number.isFinite(n) && n > 0);
          }
          for (const uid of uids) {
            for await (const message of client.fetch({ uid }, { source: true }, { uid: true })) {
              if (!message.source) continue;
              let parsed;
              try {
                parsed = await simpleParser(message.source);
              } catch {
                continue;
              }
              const list = parsed.attachments ?? [];
              const att =
                (params.index !== undefined ? list[params.index] : undefined) ??
                list.find((a) => a.filename === params.filename);
              if (att?.content) {
                return { content: att.content as Buffer, contentType: att.contentType };
              }
            }
          }
        } finally {
          lock.release();
        }
      }
      throw new Error('IMAP: pièce jointe introuvable (ou déplacée)');
    } catch (err) {
      throw imapError(err);
    } finally {
      try {
        await client.logout();
      } catch {
        // Connexion déjà fermée.
      }
    }
  }

  async poll(ctx: PollContext): Promise<PollResult> {
    const info = connectionFrom(ctx);
    const mailboxes = mailboxesFrom(ctx.config);
    const now = new Date().toISOString();

    const client = makeClient(info);

    const events: NewEvent[] = [];
    const resourceCursors: { resource: string; cursor: string }[] = [];

    try {
      await client.connect();

      for (const mailbox of mailboxes) {
        if (events.length >= 20) break;

        const resource = `mailbox:${mailbox}`;
        const rawCursor = ctx.resources?.[resource];
        const uidCursor = parseUidCursor(rawCursor);
        // Ancien curseur (date ISO) ou aucun : fenêtre de 24 h / 7 jours.
        // Les doublons restent éliminés par dedup_key.
        const dateCursor = rawCursor && !uidCursor ? rawCursor : ctx.lastPolledAt;
        const since = dateCursor
          ? new Date(new Date(dateCursor).getTime() - 24 * 60 * 60 * 1000)
          : new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

        let lock;
        try {
          lock = await client.getMailboxLock(mailbox);
        } catch (err) {
          console.error(`IMAP: dossier "${mailbox}" inaccessible`, err);
          continue;
        }

        let latestInternalDate: string | undefined;
        let resumeUid: number | undefined;
        let uidValidity: string | undefined;
        let uidNext: number | undefined;
        let maxUid = 0;
        let skipFetch = false;

        try {
          // Le dossier est ouvert : on récupère son UIDVALIDITY / UIDNEXT.
          const box = client.mailbox;
          if (box && typeof box === 'object') {
            if (box.uidValidity !== undefined) uidValidity = String(box.uidValidity);
            if (typeof box.uidNext === 'number') uidNext = box.uidNext;
          }
          // Le curseur UID n'est valable que pour le même UIDVALIDITY
          // (sinon les UID du dossier ont été réinitialisés).
          if (uidCursor && uidValidity && uidCursor.uidValidity === uidValidity) {
            resumeUid = uidCursor.lastUid;
            maxUid = resumeUid;
          }

          // Plage de séquence : UID après le curseur jusqu'au dernier existant.
          // Si rien de nouveau, on ne refait pas de requête.
          let range: { since: Date } | string = { since };
          if (resumeUid !== undefined && uidNext !== undefined) {
            if (resumeUid >= uidNext - 1) {
              skipFetch = true;
            } else {
              range = `${resumeUid + 1}:${uidNext - 1}`;
            }
          }

          if (!skipFetch) {
            for await (const message of client.fetch(
              range,
              { envelope: true, source: true, internalDate: true, uid: true },
              { uid: true },
            )) {
              if (events.length >= 20) break;
              if (typeof message.uid === 'number') maxUid = Math.max(maxUid, message.uid);

              const envelope = message.envelope;
              const subject = asString(envelope?.subject) ?? '(sans objet)';
              const from = envelope?.from?.[0];
              let body = subject;
              let attachments: EventAttachment[] | undefined;

              if (message.source) {
                try {
                  const parsed = await simpleParser(message.source);
                  const htmlText = typeof parsed.html === 'string' ? parsed.html.replace(/<[^>]*>/g, ' ') : undefined;
                  body = asString(parsed.text) ?? asString(htmlText) ?? subject;
                  const list = (parsed.attachments ?? [])
                    .slice(0, 20)
                    .map((a, i) => ({
                      filename: a.filename || 'pièce jointe',
                      contentType: a.contentType || undefined,
                      size: a.size || undefined,
                      mailbox,
                      uid: message.uid,
                      index: i,
                    }));
                  if (list.length > 0) attachments = list;
                } catch {
                  // Message MIME illisible : on garde l'objet comme corps.
                }
              }

              const occurredAt =
                toIso(message.internalDate) ??
                toIso(envelope?.date) ??
                now;

              if (!latestInternalDate || occurredAt > latestInternalDate) latestInternalDate = occurredAt;

              events.push({
                connector: this.info.id,
                accountId: ctx.accountId,
                externalId: asString(envelope?.messageId) ?? `uid:${message.uid}`,
                threadId: imapThreadId(ctx.connectionId ?? ctx.accountId, subject),
                kind: 'message',
                author: from ? { id: from.address, name: from.name || from.address || 'inconnu' } : undefined,
                title: subject,
                body: body.slice(0, 20000),
                attachments,
                occurredAt,
              });
            }
          }
        } finally {
          lock.release();
        }

        // Curseur avancé : UID du dernier message vu, sinon UIDNEXT - 1 (dossier vide
        // ou rien de neuf). Repli sur la date si UIDVALIDITY indisponible.
        if (uidValidity) {
          const lastUid =
            maxUid > 0
              ? maxUid
              : resumeUid ?? (uidNext !== undefined && uidNext > 1 ? uidNext - 1 : 0);
          resourceCursors.push({ resource, cursor: formatUidCursor(uidValidity, lastUid) });
        } else if (latestInternalDate) {
          resourceCursors.push({ resource, cursor: latestInternalDate });
        }
      }
    } finally {
      try {
        await client.logout();
      } catch {
        // La connexion peut déjà être fermée après une erreur réseau.
      }
    }

    return { events, cursor: now, resourceCursors };
  }
}
