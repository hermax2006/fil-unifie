import { useEffect, useMemo, useState } from 'react';
import type { UnifiedEvent } from '@fil/shared';
import { readJson } from '../api.js';

/** Nom d'app affiché dans les badges (maquette : Gmail, Slack · #support, Telegram…). */
export const APP_LABEL: Record<string, string> = {
  imap: 'Gmail',
  rss: 'RSS',
  telegram: 'Telegram',
  slack: 'Slack',
  gcal: 'Agenda',
  webhook: 'Webhook',
  generic: 'Webhook',
};

export function appLabel(connector: string) {
  return APP_LABEL[connector] ?? connector;
}

/** Connecteurs capables d'envoyer une réponse depuis le fil. */
export const REPLYABLE = new Set(['imap', 'telegram', 'slack']);

function fmtTime(iso: string) {
  const d = new Date(iso);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Hier';
  return d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
}

function fmtDate(iso: string) {
  return new Date(iso).toLocaleString('fr-FR', { dateStyle: 'medium', timeStyle: 'short' });
}

type OutboundRow = {
  id: string;
  to?: string[];
  subject?: string;
  status: 'pending' | 'sent' | 'failed';
  error?: string | null;
  createdAt: string;
  sentAt?: string | null;
};

const STATUS_LABEL: Record<OutboundRow['status'], string> = {
  pending: 'en attente',
  sent: 'envoyé',
  failed: 'échoué',
};

/* ---------- Corps du message lisible (paragraphes, liens, citation repliée) ---------- */

const QUOTE_START = /^(?:>|Le\s.+\sa\sécrit\s*:|On\s.+\swrote\s*:|-----+\s*Message d'origine|-----+\s*Original Message|De\s*:\s|From\s*:\s|Envoyé\s*:\s|Sent\s*:\s)/i;
const URL_RE = /(https?:\/\/[^\s<>"']+)/g;

/** Coupe la partie citée d'un email (historique) du message principal. */
function splitQuoted(text: string): { main: string; quote: string } {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let cut = -1;
  let quotedLines = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*>/.test(lines[i])) {
      quotedLines++;
      if (quotedLines >= 2) { cut = i - quotedLines + 1; break; }
    } else if (QUOTE_START.test(lines[i].trim())) {
      cut = i; break;
    }
  }
  if (cut < 0) return { main: text, quote: '' };
  const main = lines.slice(0, cut).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  const quote = lines.slice(cut).join('\n').trim();
  // Un « message cité » collé au début sans vrai contenu avant : on ne coupe pas.
  if (main.length < 40) return { main: text, quote: '' };
  return { main, quote };
}

/** Découpe en paragraphes en recollant les lignes coupées à la dure (mail 72 colonnes). */
function toParagraphs(text: string): string[] {
  const blocks = text.split(/\n\s*\n/);
  const out: string[] = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    let current = '';
    const flush = () => { if (current.trim()) out.push(current.trim()); current = ''; };
    for (const line of lines) {
      const t = line.trimEnd();
      const keepAlone = /^\s*(?:[-•*–]|\d+[.)])\s/.test(t) || /^\s*(?:--|__)\s*$/.test(t);
      if (!t.trim()) { flush(); continue; }
      if (keepAlone) { flush(); out.push(t.trim()); continue; }
      // Ligne précédente longue = retour à la ligne automatique : on recolle.
      if (current && current.length > 60) current += ' ' + t.trim();
      else if (current) { flush(); current = t; }
      else current = t;
    }
    flush();
  }
  return out;
}

const MD_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}${u.pathname === '/' ? '' : u.pathname.slice(0, 28)}${url.length > 56 ? '…' : ''}`;
  } catch {
    return url.slice(0, 56) + '…';
  }
}

/** Texte avec URLs cliquables (y compris les liens Markdown `[libellé](url)`). */
function Linkified({ text }: { text: string }) {
  const clean = text.replace(/<(https?:\/\/[^>\s]+)>/g, '$1');
  const nodes: JSX.Element[] = [];
  let last = 0;
  let key = 0;

  for (const match of clean.matchAll(MD_LINK_RE)) {
    const index = match.index ?? 0;
    if (index > last) {
      nodes.push(<PlainLinks key={key++} text={clean.slice(last, index)} />);
    }
    nodes.push(
      <a key={key++} className="msg-link" href={match[2]} target="_blank" rel="noreferrer" title={match[2]}>
        {match[1]}
      </a>,
    );
    last = index + match[0].length;
  }
  if (last < clean.length) nodes.push(<PlainLinks key={key++} text={clean.slice(last)} />);
  return <>{nodes}</>;
}

function PlainLinks({ text }: { text: string }) {
  const parts = text.split(URL_RE);
  return (
    <>
      {parts.map((part, i) => (i % 2 === 0
        ? <span key={i}>{part}</span>
        : <a key={i} className="msg-link" href={part} target="_blank" rel="noreferrer" title={part}>{shortUrl(part)}</a>))}
    </>
  );
}

const PREVIEW_CHARS = 900;

export function MessageBody({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const { paragraphs, previewCount, quote, truncated } = useMemo(() => {
    const { main, quote: q } = splitQuoted(text);
    const all = toParagraphs(main);
    // Aperçu : les premiers paragraphes (~900 caractères), le reste sur demande.
    let used = 0;
    let count = 0;
    for (const p of all) {
      if (used > PREVIEW_CHARS) break;
      used += p.length;
      count++;
    }
    return {
      paragraphs: all,
      previewCount: Math.max(1, count),
      quote: q ? toParagraphs(q.replace(/^\s*>\s?/gm, '')) : [],
      truncated: all.length > Math.max(1, count),
    };
  }, [text]);

  const shown = expanded ? paragraphs : paragraphs.slice(0, previewCount);
  const isBullet = (p: string) => /^\s*(?:[-•*–]|\d+[.)])\s/.test(p);

  return (
    <div className="msg-body">
      {shown.map((p, i) => (
        <p key={i} className={isBullet(p) ? 'msg-bullet' : undefined}>
          {isBullet(p) ? p : <Linkified text={p} />}
        </p>
      ))}
      {truncated && (
        <button className="btn small msg-more" onClick={() => setExpanded((e) => !e)}>
          {expanded ? 'Réduire le message' : 'Afficher tout le message'}
        </button>
      )}
      {quote.length > 0 && (
        <details className="msg-quote">
          <summary>Message cité ({quote.length} bloc{quote.length > 1 ? 's' : ''})</summary>
          {quote.map((p, i) => (
            <p key={i} className={isBullet(p) ? 'msg-bullet' : undefined}>
              {isBullet(p) ? p : <Linkified text={p} />}
            </p>
          ))}
        </details>
      )}
    </div>
  );
}

/* ---------- Carte du fil (maquette : point, auteur, badge app, extrait, heure) ---------- */

/** Aperçu lisible : retire le Markdown, les liens bruts et les URLs entre chevrons. */
function previewText(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1')
    .replace(/<(https?:\/\/[^>\s]+)>/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\(\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function EventCard({ event, selected, threadCount = 1, unreadCount, onSelect }: {
  event: UnifiedEvent;
  selected?: boolean;
  /** Nombre de messages dans la conversation (1 = pas de badge). */
  threadCount?: number;
  /** Non-lus de la conversation (sinon on se base sur le message affiché). */
  unreadCount?: number;
  onSelect: (id: string) => void;
}) {
  const unread = unreadCount !== undefined ? unreadCount > 0 : !event.readAt;
  return (
    <li
      className={`event${unread ? ' unread' : ' read'}${selected ? ' selected' : ''}${threadCount > 1 ? ' thread' : ''}`}
      tabIndex={-1}
      ref={(el) => {
        if (selected && el) el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }}
      onClick={() => onSelect(event.id)}
      onKeyDown={(e) => { if (e.key === 'Enter') onSelect(event.id); }}
      aria-current={selected ? 'true' : undefined}
    >
      <div className="event-header">
        <span className={`dot${unread ? '' : ' read'}`} aria-label={unread ? 'non lu' : 'lu'} />
        <span className="event-author">{event.author?.name ?? 'Alerte'}</span>
        <span className="app-badge">{appLabel(event.connector)}</span>
        {threadCount > 1 && (
          <span
            className={`thread-badge${unreadCount ? ' has-unread' : ''}`}
            title={`Conversation de ${threadCount} messages${unreadCount ? ` dont ${unreadCount} non lus` : ''}`}
          >
            {threadCount} messages{unreadCount ? ` · ${unreadCount} non lu${unreadCount > 1 ? 's' : ''}` : ''}
          </span>
        )}
        <span className="event-time">{fmtTime(event.receivedAt)}</span>
      </div>
      {event.title && <div className="event-title">{event.title}</div>}
      <div className="event-body">{previewText(event.body)}</div>
    </li>
  );
}

/* ---------- Panneau détail (3e colonne, maquette) ---------- */

export function EventPanel({ event, onMarkRead, onArchive, onReplySent, onSelectEvent, onClose }: {
  event: UnifiedEvent;
  onMarkRead: (id: string) => void;
  onArchive: (id: string) => void;
  onReplySent: () => void;
  /** Ouvre un autre message de la même conversation. */
  onSelectEvent: (event: UnifiedEvent) => void;
  onClose: () => void;
}) {
  const [outbound, setOutbound] = useState<OutboundRow[] | null>(null);
  const [thread, setThread] = useState<UnifiedEvent[] | null>(null);
  const [showFields, setShowFields] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setShowFields(false);
    fetch(`/api/events/${event.id}/outbound`, { credentials: 'include' })
      .then((r) => (r.ok ? readJson<OutboundRow[]>(r) : []))
      .then((rows) => { if (!cancelled) setOutbound(rows ?? []); })
      .catch(() => { if (!cancelled) setOutbound([]); });
    return () => { cancelled = true; };
  }, [event.id, onReplySent]);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/events/${event.id}/thread`, { credentials: 'include' })
      .then((r) => (r.ok ? readJson<UnifiedEvent[]>(r) : []))
      .then((rows) => { if (!cancelled) setThread(rows ?? []); })
      .catch(() => { if (!cancelled) setThread([]); });
    return () => { cancelled = true; };
  }, [event.id]);

  const replyable = REPLYABLE.has(event.connector);
  const app = appLabel(event.connector);

  return (
    <aside className="detail-panel" role="dialog" aria-label="Détail de l'événement">
      <button className="btn small modal-close" onClick={onClose} aria-label="Fermer">✕</button>

      <div className="detail-meta">
        <span className="app-badge">{app}</span>
        <span>{fmtDate(event.occurredAt)}</span>
      </div>

      {thread && thread.length > 1 && (
        <details className="thread-history" open>
          <summary>Conversation · {thread.length} messages</summary>
          <ul className="thread-list">
            {thread.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  className={`thread-item${m.id === event.id ? ' current' : ''}`}
                  onClick={() => { if (m.id !== event.id) onSelectEvent(m); }}
                  aria-current={m.id === event.id ? 'true' : undefined}
                  title={m.id === event.id ? 'Message affiché' : 'Ouvrir ce message'}
                >
                  <span className="thread-head">
                    <span className={`dot${m.readAt ? ' read' : ''}`} aria-label={m.readAt ? 'lu' : 'non lu'} />
                    <span className="thread-author">{m.author?.name ?? 'Alerte'}</span>
                    <span className="thread-time">{fmtDate(m.occurredAt)}</span>
                  </span>
                  {m.title && <span className="thread-title">{m.title}</span>}
                  <span className="thread-preview">{previewText(m.body).slice(0, 160)}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {event.title && <h2 className="detail-title">{event.title}</h2>}
      {event.author?.name && <div className="detail-author">De {event.author.name}</div>}

      <MessageBody text={event.body} />

      {event.attachments && event.attachments.length > 0 && (
        <div className="event-attachments">
          <span className="attachment-label">Pièces jointes :</span>
          {event.attachments.map((a, i) => (
            <a
              className="attachment"
              key={`${a.filename}-${i}`}
              href={`/api/events/${event.id}/attachments/${i}`}
              download
            >
              📄 {a.filename}
              {a.size ? ` (${Math.max(1, Math.round(a.size / 1024))} Ko)` : ''}
            </a>
          ))}
        </div>
      )}

      {event.url && (
        <a className="event-link" href={event.url} target="_blank" rel="noreferrer">Ouvrir dans l'app source</a>
      )}

      <div className="detail-actions">
        {!event.readAt && (
          <button className="btn" onClick={() => onMarkRead(event.id)}>Marquer lu</button>
        )}
        <button className="btn" onClick={() => onArchive(event.id)} title="Marquer lu et retirer du fil">Archiver</button>
      </div>

      <div className="outbound">
        <h3>Réponses</h3>
        {outbound === null ? (
          <p className="hint">Chargement…</p>
        ) : outbound.length === 0 ? (
          <p className="hint">Aucune réponse envoyée pour cet événement.</p>
        ) : (
          <ul className="outbound-list">
            {outbound.map((o) => (
              <li key={o.id} className="outbound-item">
                <div className="outbound-head">
                  <span className={`outbound-status ${o.status}`}>{STATUS_LABEL[o.status]}</span>
                  <span className="outbound-date">{fmtDate(o.createdAt)}</span>
                </div>
                <div className="outbound-meta">
                  À : {o.to?.length ? o.to.join(', ') : '(destinataire inconnu)'}
                  {o.subject ? ` — Objet : ${o.subject}` : ''}
                </div>
                {o.error && <div className="error small">{o.error}</div>}
              </li>
            ))}
          </ul>
        )}
      </div>

      {replyable && (
        <ReplySection key={event.id} event={event} app={app} showFields={showFields} onToggleFields={() => setShowFields((s) => !s)} onSent={onReplySent} />
      )}
    </aside>
  );
}

/* ---------- Zone de réponse (maquette : « Votre réponse » + brouillon suggéré) ---------- */

function ReplySection({ event, app, showFields, onToggleFields, onSent }: {
  event: UnifiedEvent;
  app: string;
  showFields: boolean;
  onToggleFields: () => void;
  onSent: () => void;
}) {
  const [to, setTo] = useState(event.author?.id ?? '');
  const [subject, setSubject] = useState(event.title ? (/^re\s*:/i.test(event.title) ? event.title : `Re: ${event.title}`) : 'Re: (sans objet)');
  const [body, setBody] = useState('');
  const [sending, setSending] = useState(false);
  const [status, setStatus] = useState('');
  const [aiAvailable, setAiAvailable] = useState(false);
  const [drafting, setDrafting] = useState(false);

  useEffect(() => {
    fetch('/api/ai/available')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setAiAvailable(!!data?.available))
      .catch(() => {});
  }, []);

  async function generateDraft() {
    setDrafting(true);
    setStatus('');
    try {
      const res = await fetch(`/api/ai/draft/${event.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: '{}',
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
      setBody(data.draft);
      setStatus('OK : brouillon généré — relis et modifie avant d’envoyer.');
    } catch (err: any) {
      setStatus(`Erreur : ${err.message}`);
    } finally {
      setDrafting(false);
    }
  }

  async function send() {
    setSending(true);
    setStatus('');
    try {
      const res = await fetch(`/api/events/${event.id}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ body, subject: subject.trim() || undefined, to: to.trim() || undefined }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
      setStatus('OK : réponse envoyée');
      setBody('');
      onSent();
    } catch (err: any) {
      setStatus(`Erreur : ${err.message}`);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="reply-section">
      <div className="reply-label">
        Votre réponse
        <button
          type="button"
          className={`draft-badge${aiAvailable ? ' ready' : ''}`}
          onClick={generateDraft}
          disabled={!aiAvailable || drafting}
          title={aiAvailable ? 'Générer un brouillon avec l’IA' : 'IA non configurée (AI_API_KEY)'}
        >
          {drafting ? 'Génération…' : '✨ Brouillon suggéré'}
        </button>
      </div>
      <div className="reply-form">
        {showFields && event.connector === 'imap' && (
          <>
            <label>
              À
              <input value={to} onChange={(e) => setTo(e.target.value)} placeholder="destinataire@example.com" />
            </label>
            <label>
              Objet
              <input value={subject} onChange={(e) => setSubject(e.target.value)} />
            </label>
          </>
        )}
        <textarea
          value={body}
          onChange={(e) => setBody(e.target.value)}
          rows={3}
          placeholder={`Ton message… (envoyé via ${app})`}
          aria-label="Votre réponse"
        />
        <div className="reply-actions">
          {status && <span className={status.startsWith('OK') ? 'success small' : 'error small'}>{status}</span>}
          <button className="btn" onClick={onToggleFields}>{showFields ? 'Réduire' : 'Modifier'}</button>
          <button className="btn primary" onClick={send} disabled={sending || !body.trim()}>
            {sending ? 'Envoi…' : `Envoyer par ${app}`}
          </button>
        </div>
      </div>
    </div>
  );
}
