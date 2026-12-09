export interface SummaryData {
  text: string;
  count: number;
}

interface SummaryItem {
  label?: string;
  text: string;
  detail?: string;
  action: boolean;
}

const ACTION_RE = /action requise|à traiter|à faire|urgent|répondre|vérifier|relancer/i;
const ARROW_RE = /^(?:→|➜|➔|->|=>)\s*/;

function cleanLine(raw: string): string {
  return raw
    .replace(/^[-*•–—]\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/^#+\s*/, '')
    .replace(/^[\p{Extended_Pictographic}\uFE0F\u200D\s]+/u, '')
    .replace(/\s*\(?action requise\)?\.?/gi, '')
    .trim();
}

function splitLabel(line: string): { label?: string; text: string } {
  const match = line.match(/^([^:]{2,52})\s*:\s*(.+)$/);
  if (!match) return { text: line };
  return { label: match[1].trim(), text: match[2].trim() };
}

function toItems(text: string): SummaryItem[] {
  const items: SummaryItem[] = [];
  for (const raw of text.split(/\n+/).map(cleanLine).filter(Boolean)) {
    let line = raw;
    let continuation = false;
    if (ARROW_RE.test(line) && items.length > 0) {
      line = line.replace(ARROW_RE, '');
      continuation = true;
    }

    if (continuation) {
      const last = items[items.length - 1];
      last.detail = line;
      last.action = last.action || ACTION_RE.test(line);
      continue;
    }

    const { label, text: body } = splitLabel(line);
    const [main, ...rest] = body.split(/\s+→\s+/);
    const item: SummaryItem = {
      label,
      text: main.trim(),
      detail: rest.join(' → ').trim() || undefined,
      action: ACTION_RE.test(raw),
    };
    items.push(item);
  }
  return items;
}

function Badge() {
  return <span className="ai-summary-action">à traiter</span>;
}

export function AiSummary({ summary, onClose }: { summary: SummaryData; onClose: () => void }) {
  const items = toItems(summary.text);
  return (
    <>
      <header className="ai-summary-header">
        <span className="ai-summary-icon" aria-hidden="true">✨</span>
        <div>
          <h2 className="ai-summary-title">Résumé des non-lus</h2>
          <p className="ai-summary-sub">
            {summary.count} message{summary.count > 1 ? 's' : ''} · synthèse IA
          </p>
        </div>
        <button className="icon-btn ai-summary-close" onClick={onClose} aria-label="Fermer le résumé">✕</button>
      </header>

      <ul className="ai-summary-list">
        {items.map((item, i) => (
          <li key={i} className={`ai-summary-item${item.action ? ' is-action' : ''}`}>
            <span className="ai-summary-dot" aria-hidden="true" />
            <div className="ai-summary-item-body">
              <p className="ai-summary-main">
                {item.label && <strong>{item.label}</strong>}
                {item.label && ' · '}
                {item.text}
                {item.action && !item.detail && <> <Badge /></>}
              </p>
              {item.detail && (
                <p className="ai-summary-detail">
                  <span className="ai-summary-arrow" aria-hidden="true">→</span>
                  {item.detail}
                  {item.action && <> <Badge /></>}
                </p>
              )}
            </div>
          </li>
        ))}
      </ul>

      <p className="ai-summary-footer">
        Synthèse automatique : vérifie les informations importantes avant d’agir.
      </p>
    </>
  );
}
