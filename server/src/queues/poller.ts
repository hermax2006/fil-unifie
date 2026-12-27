import { registry } from '../connectors/registry.js';
import { listActiveConnectionsForPolling, type PollingConnectionRow } from '../db/repos/connections.repo.js';
import { getSyncState, saveSyncState, listSyncStates, startSyncRun, finishSyncRun, purgeSyncRuns } from '../db/repos/sync.repo.js';
import { freshConnectionTokens } from '../oauth/tokens.js';
import { config } from '../config/index.js';
import { enqueueEvent } from './index.js';

/** État de backoff par connexion, en mémoire. */
type BackoffState = { failures: number; nextAttemptAt: number; lastFailureAt: number };
const backoff = new Map<string, BackoffState>();
let timer: NodeJS.Timeout | undefined;
let running = false;

/** Délai exponentiel plafonné : base, 2×base, 4×base... maxMs. */
export function computeBackoffMs(failures: number, baseMs: number, maxMs: number): number {
  if (failures <= 0) return 0;
  return Math.min(maxMs, baseMs * 2 ** (failures - 1));
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function errorMessage(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${err.message} (${detail})` : err.message;
}

/** Interroge une connexion et met ses nouveaux événements en file. */
export async function pollConnection(row: PollingConnectionRow): Promise<number> {
  const connector = registry.get(row.connector_id);
  if (!connector?.poll) return 0;

  const cfg = parseJson<Record<string, unknown>>(row.config_json) ?? {};
  let tokens: Record<string, unknown> | null = null;
  // Comptes OAuth : refresh automatique avant expiration (1 h chez Google).
  let tokenError: unknown = null;
  if (row.encrypted_tokens_json) {
    try {
      tokens = await freshConnectionTokens(row);
    } catch (err) {
      tokenError = err;
      console.error(`Tokens inutilisables pour la connexion ${row.id}`, err);
    }
  }

  const startedAt = new Date().toISOString();
  const sync = await getSyncState(row.id);

  // Curseurs par ressource (ex. dossiers IMAP) : on donne tout ce qu'on connaît.
  const resources: Record<string, string | undefined> = {};
  for (const st of await listSyncStates(row.id)) {
    resources[st.resource] = st.cursor ?? undefined;
  }

  try {
    if (tokenError) throw tokenError;
    const result = await connector.poll({
      accountId: row.account_id,
      connectionId: row.id,
      config: cfg,
      tokens,
      lastPolledAt: sync?.last_polled_at ?? undefined,
      resources,
    });

    for (const event of result.events) {
      await enqueueEvent({ ...event, connector: connector.info.id, accountId: row.account_id, connectionId: row.id }, row.user_id);
    }

    const finishedAt = new Date().toISOString();
    if (result.resourceCursors?.length) {
      // Un état par ressource + l'état global (date) pour l'affichage « dernière sync ».
      for (const rc of result.resourceCursors) {
        await saveSyncState(row.id, rc.cursor, finishedAt, rc.resource);
      }
      await saveSyncState(row.id, null, finishedAt);
    } else {
      await saveSyncState(row.id, result.cursor ?? null, finishedAt);
    }

    // On n'historise que les runs utiles (évite une ligne toutes les 60 s).
    if (result.events.length > 0) {
      const runId = await startSyncRun(row.id, startedAt);
      await finishSyncRun(runId, 'ok', result.events.length);
    }

    return result.events.length;
  } catch (err) {
    const runId = await startSyncRun(row.id, startedAt);
    await finishSyncRun(runId, 'error', 0, errorMessage(err));
    throw err;
  }
}

/** Un tour de polling sur toutes les connexions actives, avec backoff. */
export async function pollAllConnections(): Promise<void> {
  if (running) return;
  running = true;
  try {
    for (const row of await listActiveConnectionsForPolling()) {
      let state = backoff.get(row.id);
      // Le compte vient d'être reconnecté (jeton/config mis à jour après le dernier
      // échec) : on repart immédiatement, sans attendre la fin du backoff.
      if (state) {
        const updatedRaw = row.updated_at.includes('T') ? row.updated_at : `${row.updated_at.replace(' ', 'T')}Z`;
        const updatedMs = Date.parse(updatedRaw);
        if (Number.isFinite(updatedMs) && updatedMs > state.lastFailureAt) {
          backoff.delete(row.id);
          state = undefined;
        }
      }
      if (state && Date.now() < state.nextAttemptAt) continue;

      try {
        const count = await pollConnection(row);
        backoff.delete(row.id);
        if (count > 0) console.log(`Polling ${row.connector_id}: ${count} nouvel(s) événement(s)`);
      } catch (err) {
        const failures = (state?.failures ?? 0) + 1;
        const delay = computeBackoffMs(failures, config.pollBackoffBaseMs, config.pollBackoffMaxMs);
        backoff.set(row.id, { failures, nextAttemptAt: Date.now() + delay, lastFailureAt: Date.now() });
        console.error(
          `Polling ${row.connector_id} (${row.id}) a échoué ` +
          `(tentative ${failures}, prochaine dans ${Math.round(delay / 1000)} s): ${errorMessage(err)}`,
        );
      }
    }
  } finally {
    running = false;
  }
}

/** Démarre la boucle en mémoire (remplaçable par BullMQ/Redis plus tard). */
export function startPoller(): void {
  if (timer || !config.pollingEnabled) return;
  void purgeSyncRuns(30).catch((err) => console.error('Purge sync_runs', err));
  void pollAllConnections();
  timer = setInterval(() => void pollAllConnections(), config.pollIntervalMs);
  timer.unref?.();
  console.log(`Polling actif toutes les ${Math.round(config.pollIntervalMs / 1000)}s`);
}

export function stopPoller(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
