// Minimal Supabase client (Auth + PostgREST) with no dependencies.
// Shared by the browser extension and the field app.

const SESSION_KEY = 'nfc.session';
const REFRESH_MARGIN_SECONDS = 60;

export class SbError extends Error {
  // `message` is always safe to show to a user. Raw server details are never exposed.
  constructor(message, { status = 0, code = '' } = {}) {
    super(message);
    this.name = 'SbError';
    this.status = status;
    this.code = code;
  }
}

function friendly(status, code, fallback) {
  if (status === 0) return 'Network unavailable. Check your connection and try again.';
  if (status === 400 && code === 'invalid_credentials') return 'Email or password is incorrect.';
  if (status === 400 && code === 'email_not_confirmed') return 'This account has not been confirmed yet.';
  if (status === 401 || status === 403 || code === '42501') return 'You do not have access to this item, or your session has expired.';
  if (status === 409 || code === '23505') return 'This item already exists.';
  if (code === '23514' || code === '22023') return 'Some data was invalid and was not saved.';
  if (status === 429) return 'Too many requests. Wait a moment and try again.';
  if (status >= 500) return 'The server had a problem. Try again shortly.';
  return fallback || 'Something went wrong. Try again.';
}

export function createClient({ url, key, storage, fetchImpl }) {
  const base = String(url || '').replace(/\/+$/, '');
  const doFetch = fetchImpl || ((...a) => fetch(...a));
  let refreshing = null;
  const listeners = new Set();
  const notify = session => listeners.forEach(fn => { try { fn(session); } catch (_) { /* ignore */ } });

  async function raw(path, { method = 'GET', headers = {}, body, token } = {}) {
    const h = { apikey: key, ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (body !== undefined) h['Content-Type'] = 'application/json';
    let res;
    try {
      res = await doFetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (_) {
      throw new SbError(friendly(0));
    }
    const text = await res.text();
    let data = null;
    if (text) { try { data = JSON.parse(text); } catch (_) { data = null; } }
    if (!res.ok) {
      const code = (data && (data.error_code || data.code || data.error)) || '';
      throw new SbError(friendly(res.status, String(code)), { status: res.status, code: String(code) });
    }
    return data;
  }

  function toSession(data) {
    if (!data || !data.access_token || !data.refresh_token) throw new SbError('Sign-in failed. Try again.');
    const now = Math.floor(Date.now() / 1000);
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: data.expires_at || now + (data.expires_in || 3600),
      user: data.user ? { id: data.user.id, email: data.user.email } : null,
    };
  }

  async function saveSession(session) {
    if (session) await storage.set(SESSION_KEY, session); else await storage.remove(SESSION_KEY);
    notify(session);
  }

  async function refresh(session) {
    if (!refreshing) {
      refreshing = (async () => {
        try {
          const data = await raw('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: { refresh_token: session.refresh_token } });
          const next = toSession(data);
          if (!next.user) next.user = session.user;
          await saveSession(next);
          return next;
        } catch (err) {
          // Only discard the session when the server rejected the token, not when offline.
          if (err.status === 400 || err.status === 401 || err.status === 403) await saveSession(null);
          throw err;
        } finally {
          refreshing = null;
        }
      })();
    }
    return refreshing;
  }

  async function getSession() {
    const session = await storage.get(SESSION_KEY);
    if (!session || !session.refresh_token) return null;
    const now = Math.floor(Date.now() / 1000);
    if (session.expires_at - REFRESH_MARGIN_SECONDS > now) return session;
    try { return await refresh(session); } catch (err) {
      if (err.status === 0) return session; // offline: keep the session
      return null;
    }
  }

  async function authed(path, opts = {}) {
    const session = await getSession();
    if (!session) throw new SbError('Please sign in.', { status: 401, code: 'no_session' });
    try {
      return await raw(path, { ...opts, token: session.access_token });
    } catch (err) {
      if (err.status !== 401) throw err;
      const next = await refresh(session); // token revoked or clock skew: one retry
      return raw(path, { ...opts, token: next.access_token });
    }
  }

  return {
    async signIn(email, password) {
      const data = await raw('/auth/v1/token?grant_type=password', { method: 'POST', body: { email, password } });
      const session = toSession(data);
      await saveSession(session);
      return session;
    },
    async signOut() {
      const session = await storage.get(SESSION_KEY);
      if (session && session.access_token) {
        try { await raw('/auth/v1/logout', { method: 'POST', token: session.access_token }); } catch (_) { /* local sign-out still proceeds */ }
      }
      await saveSession(null);
    },
    getSession,
    onAuthChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    select(table, query = '') { return authed(`/rest/v1/${table}${query ? '?' + query : ''}`); },
    update(table, filter, values) {
      return authed(`/rest/v1/${table}?${filter}`, { method: 'PATCH', body: values, headers: { Prefer: 'return=representation' } });
    },
    remove(table, filter) {
      return authed(`/rest/v1/${table}?${filter}`, { method: 'DELETE', headers: { Prefer: 'return=representation' } });
    },
    rpc(fn, args) { return authed(`/rest/v1/rpc/${fn}`, { method: 'POST', body: args }); },
  };
}

export const q = value => encodeURIComponent(String(value));

export function isConfigured(url, key) {
  return /^https:\/\/[a-z0-9-]+\.supabase\.co\/?$/i.test(String(url || '')) && String(key || '').length > 20 && !/YOUR_/i.test(String(key));
}
