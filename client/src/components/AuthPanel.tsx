import { useState } from 'react';
import { readJson } from '../api.js';

type User = { id: string; email: string; accountId?: string } | null;

type Mode = 'login' | 'register' | 'forgot' | 'reset';

export function AuthPanel({ user, onChange }: { user: User; onChange: () => void }) {
  const [initialToken] = useState(() => new URLSearchParams(window.location.search).get('reset_token') ?? '');
  const [mode, setMode] = useState<Mode>(initialToken ? 'reset' : 'login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [devLink, setDevLink] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setNotice(null);
    setDevLink(null);
    try {
      if (mode === 'forgot') {
        const res = await fetch('/auth/forgot-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ email }),
        });
        const data = await readJson(res);
        if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
        setNotice(data.message || 'Si un compte existe pour cet email, un lien a été envoyé.');
        if (data.devResetUrl) setDevLink(data.devResetUrl);
        return;
      }
      if (mode === 'reset') {
        const res = await fetch('/auth/reset-password', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ token: initialToken, password }),
        });
        const data = await readJson(res);
        if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
        const url = new URL(window.location.href);
        url.searchParams.delete('reset_token');
        window.history.replaceState({}, '', url.pathname + url.search);
        setPassword('');
        setMode('login');
        setNotice('Mot de passe modifié. Connecte-toi avec le nouveau.');
        return;
      }
      const res = await fetch(`/auth/${mode}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ email, password }),
      });
      const data = await readJson(res);
      if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
      setEmail('');
      setPassword('');
      onChange();
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  function switchMode(next: Mode) {
    setMode(next);
    setError(null);
    setNotice(null);
    setDevLink(null);
    setPassword('');
  }

  async function logout() {
    await fetch('/auth/logout', { method: 'POST', credentials: 'include' });
    onChange();
  }

  if (user) {
    return (
      <div className="auth-panel">
        <span className="user-chip">{user.email}</span>
        <button className="btn small" onClick={logout}>Déconnexion</button>
      </div>
    );
  }

  const title: Record<Mode, string> = {
    login: 'Connexion',
    register: 'Inscription',
    forgot: 'Mot de passe oublié',
    reset: 'Nouveau mot de passe',
  };

  return (
    <form className="auth-panel" onSubmit={submit}>
      {(mode === 'login' || mode === 'register') ? (
        <select value={mode} onChange={(e) => switchMode(e.target.value as Mode)} aria-label="Mode">
          <option value="login">Connexion</option>
          <option value="register">Inscription</option>
        </select>
      ) : (
        <span className="auth-title">{title[mode]}</span>
      )}
      {mode !== 'reset' && (
        <input
          type="email"
          placeholder="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      )}
      {mode !== 'forgot' && (
        <input
          type="password"
          placeholder={mode === 'reset' ? 'nouveau mot de passe (8 min.)' : 'mot de passe'}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={mode === 'reset' ? 8 : 6}
        />
      )}
      <button className="btn small" type="submit" disabled={loading}>
        {loading ? '...' : mode === 'login' ? 'Se connecter' : mode === 'register' ? 'Créer' : mode === 'forgot' ? 'Envoyer le lien' : 'Changer le mot de passe'}
      </button>
      {mode === 'login' && (
        <button type="button" className="link-btn" onClick={() => switchMode('forgot')}>
          Mot de passe oublié ?
        </button>
      )}
      {(mode === 'forgot' || mode === 'reset') && (
        <button type="button" className="link-btn" onClick={() => switchMode('login')}>
          ← Retour à la connexion
        </button>
      )}
      {notice && <span className="success small">{notice}</span>}
      {devLink && (
        <a className="link-btn small" href={devLink}>
          Ouvrir le lien de réinitialisation (dev)
        </a>
      )}
      {error && <span className="error small">{error}</span>}
    </form>
  );
}
