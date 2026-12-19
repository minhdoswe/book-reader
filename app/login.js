'use client';

import { useEffect, useState } from 'react';

export default function Login({ sso = false, reason = null }) {
  return sso ? <SsoLogin reason={reason} /> : <PasswordLogin />;
}

const SSO_MESSAGES = {
  signed_out: 'You are signed out.',
  unreachable: "The login server can't be reached. Try again in a moment.",
  failed: "Signing in didn't work. Try again.",
};

/** Single sign-on: go straight to the login server, unless we just came back from it with a reason to stop. */
function SsoLogin({ reason }) {
  useEffect(() => {
    if (!reason) window.location.replace('/api/auth/login');
  }, [reason]);

  return (
    <main className="login">
      <div className="login-card">
        <div className="login-logo">📖</div>
        <h1>Book Reader</h1>
        <p className="login-sub">{reason ? (SSO_MESSAGES[reason] || SSO_MESSAGES.failed) : 'Signing you in…'}</p>
        {reason && (
          <button className="login-btn" type="button" onClick={() => window.location.assign('/api/auth/login')}>
            Sign in
          </button>
        )}
      </div>
    </main>
  );
}

function PasswordLogin() {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [banned, setBanned] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    if (!password || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      });
      if (res.ok) {
        window.location.reload();
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (res.status === 403) {
        setBanned(true);
      } else if (res.status === 401) {
        setPassword('');
        setError(data.remaining === 1
          ? 'Wrong password. 1 attempt left — one more mistake and this IP address is blocked permanently.'
          : `Wrong password. ${data.remaining} attempts left before this IP address is blocked permanently.`);
      } else {
        setError('Something went wrong on the server. Try again in a moment.');
      }
    } catch {
      setError('Cannot reach the server. Check your connection.');
    } finally {
      setBusy(false);
    }
  }

  if (banned) {
    return (
      <main className="login">
        <div className="login-card">
          <div className="login-logo">⛔</div>
          <h1>Access blocked</h1>
          <p className="login-sub">Too many wrong passwords. This IP address has been blocked permanently.</p>
        </div>
      </main>
    );
  }

  return (
    <main className="login">
      <form className="login-card" onSubmit={submit}>
        <div className="login-logo">📖</div>
        <h1>Book Reader</h1>
        <p className="login-sub">Enter your password to open your library.</p>
        <input
          type="password"
          className="login-input"
          placeholder="Password"
          autoComplete="current-password"
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          disabled={busy}
        />
        <button className="login-btn" type="submit" disabled={busy || !password}>
          {busy ? 'Checking…' : 'Open library'}
        </button>
        {error && <p className="login-error" role="alert">{error}</p>}
      </form>
    </main>
  );
}
