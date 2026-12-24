import { Feed, type FeedCounts, type FeedView } from './components/Feed';
import { AppCatalog } from './components/AppCatalog';
import { Connections } from './components/Connections';
import { AuthPanel } from './components/AuthPanel';
import { ThemeToggle } from './components/ThemeToggle';
import { Onboarding } from './components/Onboarding';
import { RadialMenu } from './components/RadialMenu';
import { appLabel, REPLYABLE } from './components/EventItem.js';
import { useEffect, useRef, useState } from 'react';
import { readJson } from './api.js';

type User = { id: string; email: string; accountId?: string } | null;

type Tab = 'feed' | 'catalog' | 'settings';
const EMPTY_COUNTS: FeedCounts = { total: 0, unread: 0, byConnector: {} };

export function App() {
  const [tab, setTab] = useState<Tab>('feed');
  const [user, setUser] = useState<User>(null);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [oauthAvailable, setOauthAvailable] = useState({ google: false, microsoft: false, slack: false });
  const [onboarding, setOnboarding] = useState<'loading' | 'show' | 'hide'>('loading');
  const [settingsConnector, setSettingsConnector] = useState<string | null>(null);
  const [failedConnectors, setFailedConnectors] = useState<string[]>([]);

  // Vues du fil + filtre par app (sidebar / menu radial) + sélection (panneau détail).
  const [view, setView] = useState<FeedView>('all');
  const [appFilter, setAppFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [counts, setCounts] = useState<FeedCounts>(EMPTY_COUNTS);

  // Apps connectées (sidebar APPS, catalogue, menu radial).
  const [userConnectors, setUserConnectors] = useState<string[]>([]);

  // Menu avatar (mobile).
  const [avatarOpen, setAvatarOpen] = useState(false);

  // Retour d'OAuth Google (?oauth=google&status=...) : affiché une seule fois.
  const [oauthNotice, setOauthNotice] = useState<string | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const provider = params.get('oauth');
    if (!provider) return;
    const status = params.get('status');
    const reason = params.get('reason');
    const names: Record<string, string> = {
      google: 'Gmail',
      microsoft: 'Outlook',
      slack: 'Slack',
      calendar: 'Google Agenda',
    };
    const name = names[provider] ?? provider;
    let message: string;
    if (status === 'ok') {
      message = provider === 'slack'
        ? 'Slack connecté ✅ Configure les Event Subscriptions vers ton URL webhook pour recevoir les messages.'
        : `${name} connecté ✅ Les nouveaux éléments arrivent dans le fil dans ~1 minute.`;
    } else if (status === 'login') {
      message = 'Connecte-toi d’abord à Fil unifié, puis relance la connexion. Ouvre l’app via http://localhost:5173 (pas 127.0.0.1).';
    } else if (reason === 'scope_mail_absent') {
      message = 'Le fournisseur n’a pas accordé l’accès mail : ajoute le scope IMAP/SMTP (Gmail : https://mail.google.com/ ; Microsoft : IMAP.AccessAsUser.All) puis reconnecte.';
    } else if (reason === 'scope_calendar_absent') {
      message = 'Google n’a pas accordé l’accès Agenda : ajoute https://www.googleapis.com/auth/calendar.readonly dans Data Access, puis reconnecte.';
    } else if (status === 'unconfigured') {
      message = `La connexion ${name} n'est pas configurée sur ce serveur.`;
    } else {
      message = `Connexion ${name} impossible${reason ? ` (${reason})` : ''}.`;
    }
    setOauthNotice(message);
    window.history.replaceState({}, '', window.location.pathname);
  }, []);
  const avatarRef = useRef<HTMLDivElement>(null);

  async function refreshUser() {
    try {
      const res = await fetch('/auth/me', { credentials: 'include' });
      if (!res.ok) {
        setUser(null);
        setTab('feed');
        setView('all');
        setAppFilter('');
        setSelectedId(null);
        return;
      }
      const data = await readJson(res);
      setUser(data.user);
    } catch {
      setUser(null);
    } finally {
      setAuthLoaded(true);
    }
  }

  useEffect(() => {
    refreshUser();
    const availability = (path: string) =>
      fetch(path)
        .then((res) => (res.ok ? res.json() : null))
        .then((data) => !!data?.available)
        .catch(() => false);
    Promise.all([
      availability('/auth/google/available'),
      availability('/auth/microsoft/available'),
      availability('/auth/slack/available'),
    ]).then(([google, microsoft, slack]) => setOauthAvailable({ google, microsoft, slack }));
  }, []);

  // Apps connectées : rechargées au retour sur un onglet et toutes les 15 s pour
  // que le bandeau de reconnexion disparaisse dès que la synchro repart.
  useEffect(() => {
    if (!user?.accountId) {
      setUserConnectors([]);
      setFailedConnectors([]);
      return;
    }
    let cancelled = false;
    const load = () => {
      fetch(`/api/connections/connector-connections?accountId=${user.accountId}`, { credentials: 'include' })
        .then((res) => (res.ok ? readJson<any[]>(res) : []))
        .then((list) => {
          if (cancelled || !Array.isArray(list)) return;
          const ids = Array.from(new Set(list.map((c) => c.connectorId as string)));
          setUserConnectors((prev) => (prev.length === ids.length && prev.every((v, i) => v === ids[i]) ? prev : ids));
          // On ne signale que les erreurs d'authentification (pas les pannes réseau passagères).
          const failed = Array.from(new Set(
            list
              .filter((c) => c.needsReconnect)
              .map((c) => c.connectorId as string),
          ));
          setFailedConnectors((prev) => (prev.length === failed.length && prev.every((v, i) => v === failed[i]) ? prev : failed));
        })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 15000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [user, tab]);

  // Onboarding : montré une fois, tant qu'aucune connexion n'existe.
  useEffect(() => {
    if (!user?.accountId) return setOnboarding('loading');
    if (localStorage.getItem(`onboarding-dismissed-${user.email}`)) return setOnboarding('hide');
    fetch(`/api/connections/connector-connections?accountId=${user.accountId}`, { credentials: 'include' })
      .then((res) => (res.ok ? readJson<any[]>(res) : []))
      .then((list) => setOnboarding(Array.isArray(list) && list.length === 0 ? 'show' : 'hide'))
      .catch(() => setOnboarding('hide'));
  }, [user]);

  // Ferme le menu avatar au clic dehors ou à la touche Échap.
  useEffect(() => {
    if (!avatarOpen) return;
    const onDown = (e: MouseEvent) => {
      if (avatarRef.current && !avatarRef.current.contains(e.target as Node)) setAvatarOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setAvatarOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [avatarOpen]);

  const apps = Array.from(new Set(userConnectors));
  const unreadReply = Object.entries(counts.byConnector)
    .filter(([connector]) => REPLYABLE.has(connector))
    .reduce((n, [, c]) => n + c, 0);
  const initial = user?.email?.charAt(0).toUpperCase() ?? '?';

  /** Brancher depuis le catalogue : OAuth direct si dispo, sinon assistant/réglages. */
  function connectApp(app: { id: string; connector: string; name?: string }) {
    if (app.connector === 'imap') {
      if (app.id === 'gmail' && oauthAvailable.google) {
        window.location.href = '/auth/google/start';
        return;
      }
      if (app.id === 'outlook' && oauthAvailable.microsoft) {
        window.location.href = '/auth/microsoft/start';
        return;
      }
      setOnboarding('show');
      return;
    }
    if (app.connector === 'gcal' && oauthAvailable.google) {
      window.location.href = '/auth/google/calendar/start';
      return;
    }
    if (app.connector === 'slack' && oauthAvailable.slack) {
      window.location.href = '/auth/slack/start';
      return;
    }
    setSettingsConnector(app.connector);
    setTab('settings');
    window.scrollTo(0, 0);
  }

  const goFeed = (nextView?: FeedView, connector?: string) => {
    if (nextView) setView(nextView);
    if (connector !== undefined) setAppFilter(connector);
    setTab('feed');
    setSelectedId(null);
  };

  const sidebarNav = (
    <nav className="sidebar-nav" aria-label="Vues du fil">
      <button
        className={`nav-item${tab === 'feed' && view === 'all' && !appFilter ? ' active' : ''}`}
        onClick={() => goFeed('all', '')}
      >
        Tout <span className="nav-count">{counts.total}</span>
      </button>
      <button
        className={`nav-item${tab === 'feed' && view === 'unread' ? ' active' : ''}`}
        onClick={() => goFeed('unread', '')}
      >
        Non lus <span className="nav-count">{counts.unread}</span>
      </button>
      <button
        className={`nav-item${tab === 'feed' && view === 'reply' ? ' active' : ''}`}
        title="Messages non lus provenant d'apps où tu peux répondre"
        onClick={() => goFeed('reply', '')}
      >
        À répondre <span className="nav-count">{unreadReply}</span>
      </button>
    </nav>
  );

  if (!authLoaded) {
    return <div className="auth-screen"><p className="hint">Chargement…</p></div>;
  }

  if (!user) {
    return (
      <div className="auth-screen">
        <div className="auth-card">
          <h1 className="auth-brand">Fil unifié</h1>
          <p className="auth-tagline">Toutes tes applications dans un seul fil.</p>
          <AuthPanel user={null} onChange={refreshUser} />
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {/* Sidebar (desktop) : vues + apps connectées avec leurs non-lus */}
      <nav className="sidebar" aria-label="Navigation principale">
        <h1 className="brand">
          <button
            style={{ all: 'unset', cursor: 'pointer', fontWeight: 700, color: 'inherit' }}
            onClick={() => goFeed('all', '')}
          >
            Fil unifié
          </button>
        </h1>

        {sidebarNav}

        <div className="sidebar-section">Apps</div>
        <div className="sidebar-apps">
          {apps.map((c) => (
            <button
              key={c}
              className={`app-row${tab === 'feed' && appFilter === c ? ' active' : ''}`}
              onClick={() => goFeed('all', appFilter === c ? '' : c)}
              title={`Filtrer le fil sur ${appLabel(c)}`}
            >
              {appLabel(c)}
              {(counts.byConnector[c] ?? 0) > 0 && <span className="nav-count">{counts.byConnector[c]}</span>}
            </button>
          ))}
          <button className="sidebar-add" onClick={() => setTab('catalog')}>+ Ajouter une app</button>
        </div>

        <div className="sidebar-footer">
          <AuthPanel user={user} onChange={refreshUser} />
          <button className="theme-toggle" onClick={() => setTab('settings')}>⚙️ Réglages</button>
          <ThemeToggle />
        </div>
      </nav>

      {/* Contenu */}
      <main style={{ minWidth: 0 }}>
        {failedConnectors.length > 0 && (
          <div className="notice error" role="status">
            <span>
              {failedConnectors.map((c) => appLabel(c)).join(', ')} : synchronisation en échec (jeton expiré ou révoqué).
            </span>
            <span className="result-actions">
              {failedConnectors.map((c) => (
                <button
                  key={c}
                  className="btn small"
                  onClick={() => {
                    if (c === 'gcal') window.location.href = '/auth/google/calendar/start';
                    else if (c === 'imap') window.location.href = '/auth/google/start';
                    else { setSettingsConnector(c); setTab('settings'); }
                  }}
                >
                  Reconnecter {appLabel(c)}
                </button>
              ))}
            </span>
          </div>
        )}
        {oauthNotice && (
          <div className={`notice ${oauthNotice.includes('✅') ? 'success' : 'error'}`} role="status">
            <span>{oauthNotice}</span>
            <button className="icon-btn" onClick={() => setOauthNotice(null)} aria-label="Fermer">✕</button>
          </div>
        )}
        {tab === 'feed' && (
          <Feed
            view={view}
            onViewChange={setView}
            appFilter={appFilter}
            onAppChange={setAppFilter}
            selectedId={selectedId}
            onSelect={setSelectedId}
            onCounts={setCounts}
            headerExtra={
              /* Menu avatar : sert de navigation sur mobile (sidebar cachée). */
              <div className="avatar-menu-wrap" ref={avatarRef}>
                <button className="icon-btn avatar-btn" onClick={() => setAvatarOpen((o) => !o)} aria-label="Menu du compte" aria-expanded={avatarOpen}>
                  {initial}
                </button>
                {avatarOpen && (
                  <div className="avatar-menu">
                    {user && <span className="user-chip" style={{ margin: '0.3rem' }}>{user.email}</span>}
                    <button onClick={() => { setTab('catalog'); setAvatarOpen(false); }}>Ajouter une app</button>
                    <button onClick={() => { setTab('settings'); setAvatarOpen(false); }}>Réglages</button>
                    <ThemeToggle />
                    <button onClick={async () => {
                      await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
                      setAvatarOpen(false);
                      await refreshUser();
                    }}>Se déconnecter</button>
                  </div>
                )}
              </div>
            }
          />
        )}
        {tab === 'catalog' && (
          <AppCatalog
            connectedConnectors={userConnectors}
            onConnect={connectApp}
            onManage={() => setTab('settings')}
            onContinue={() => goFeed('all', '')}
          />
        )}
        {tab === 'settings' && (
          <section className="content" aria-label="Réglages des connexions">
            <Connections user={user} initialConnector={settingsConnector} />
          </section>
        )}
      </main>

      {/* Menu radial (mobile) : filtrer le fil par app */}
      <RadialMenu
        apps={apps.map((c) => ({ id: c, name: appLabel(c), unread: counts.byConnector[c] ?? 0 }))}
        activeId={appFilter || null}
        onSelect={(id) => goFeed('all', id ?? '')}
        onAdd={() => setTab('catalog')}
      />

      {/* Assistant de première connexion */}
      {onboarding === 'show' && user && (
        <Onboarding
          user={user}
          onClose={() => setOnboarding('hide')}
          onFinish={() => {
            setTab('feed');
            setOnboarding('hide');
            refreshUser();
          }}
        />
      )}
    </div>
  );
}
