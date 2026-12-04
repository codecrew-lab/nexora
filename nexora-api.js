// NEXORA API client: the portals' connection to the NEXORA server (server/),
// which signs users in and reads and writes our PostgreSQL database.
//
// Pages use `nexoraClient`:
//   nexoraClient.from('table').select('a,b').eq('a', 1).order('b')   → { data, error }
//   nexoraClient.rpc('function_name', { p_arg: 1 })                  → { data, error }
//   nexoraClient.functions.invoke('parent-report', { body })         → { data, error }
//   nexoraClient.auth.signInWithPassword / signInWithTeacherCodes / getSession / signOut
// Nothing here is secret. The server decides what each signed-in user may do.

// ------------------------------------------------------------ India time
// NEXORA always works in India Standard Time (Asia/Kolkata), whatever time
// zone the device is set to: the school day, "today", and every date and
// time shown. The database uses the same zone for the school day.
const NexoraTime = (() => {
  const ZONE = 'Asia/Kolkata';
  const OFFSET = '+05:30'; // India has no daylight saving time

  // Dates and times are shown in India time unless a page asks for another zone.
  try {
    const withZone = (options, fallback) => {
      const o = options === undefined ? { ...fallback } : { ...options };
      if (!o.timeZone) o.timeZone = ZONE;
      return o;
    };
    const date = Date.prototype;
    const toLocaleString = date.toLocaleString;
    const toLocaleDateString = date.toLocaleDateString;
    const toLocaleTimeString = date.toLocaleTimeString;
    date.toLocaleString = function (locales, options) { return toLocaleString.call(this, locales, withZone(options, {})); };
    date.toLocaleDateString = function (locales, options) { return toLocaleDateString.call(this, locales, withZone(options, {})); };
    date.toLocaleTimeString = function (locales, options) { return toLocaleTimeString.call(this, locales, withZone(options, {})); };
    const NativeFormat = Intl.DateTimeFormat;
    const IndiaFormat = function DateTimeFormat(locales, options) { return new NativeFormat(locales, withZone(options, {})); };
    IndiaFormat.prototype = NativeFormat.prototype;
    IndiaFormat.supportedLocalesOf = NativeFormat.supportedLocalesOf;
    Intl.DateTimeFormat = IndiaFormat;
  } catch (_) {
    // Very old browsers: dates fall back to the device's zone.
  }

  // The parts of a moment as a clock in India shows them.
  function parts(value) {
    const d = value === undefined ? new Date() : value instanceof Date ? value : new Date(value);
    const out = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23' })
      .formatToParts(d).forEach(p => { out[p.type] = p.value; });
    return { year: Number(out.year), month: Number(out.month), day: Number(out.day), hour: Number(out.hour) % 24, minute: Number(out.minute),
      weekday: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(out.weekday), date: `${out.year}-${out.month}-${out.day}`, time: `${out.hour % 24 === 0 && out.hour === '24' ? '00' : out.hour}:${out.minute}` };
  }
  // 'YYYY-MM-DD' plus n days (calendar arithmetic, no time zone involved).
  function addDays(iso, n) {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  return {
    zone: ZONE,
    parts,
    addDays,
    // Today's date in India, 'YYYY-MM-DD'.
    today: (offsetDays = 0) => addDays(parts().date, offsetDays),
    // The India date of a moment, 'YYYY-MM-DD'.
    dateOf: value => parts(value).date,
    hour: () => parts().hour,
    // 0 = Sunday … 6 = Saturday, in India.
    weekday: () => parts().weekday,
    // For <input type="datetime-local">: a moment as India wall time, and back.
    toInput: value => { if (!value) return ''; const p = parts(value); return `${p.date}T${p.time}`; },
    fromInput: text => (text ? new Date(text.length === 16 ? text + ':00' + OFFSET : text + OFFSET).toISOString() : ''),
    // A 'YYYY-MM-DD' school date as a Date at midnight India time.
    midnight: iso => new Date(iso + 'T00:00:00' + OFFSET),
    // A school date for people to read: 'Fri, 4 Dec' (year added when it is not this year).
    dayLabel: iso => {
      const text = String(iso || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return String(iso || '');
      const d = new Date(text + 'T00:00:00' + OFFSET);
      const options = { weekday: 'short', day: 'numeric', month: 'short', timeZone: ZONE };
      if (text.slice(0, 4) !== parts().date.slice(0, 4)) options.year = 'numeric';
      return d.toLocaleDateString('en-IN', options);
    },
  };
})();
window.NexoraTime = NexoraTime;

// Where the NEXORA server is published (HTTPS, no trailing slash). Pages opened
// from localhost use a local server instead.
const NEXORA_PRODUCTION_API_URL = 'https://nexora-api.azurewebsites.net';

const NEXORA_API_URL = (() => {
  if (typeof window.NEXORA_API_URL === 'string') return window.NEXORA_API_URL;
  const host = window.location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return 'http://localhost:8787';
  return NEXORA_PRODUCTION_API_URL;
})();

// Keep each portal's session separate so opening the Teacher portal cannot
// sign out the Student portal (and vice versa) in the same browser.
const NEXORA_PORTAL_ROLE = (() => {
  const page = window.location.pathname.split('/').pop().toLowerCase();
  if (page === 'teacher.html') return 'teacher';
  if (page === 'parent.html') return 'parent';
  return 'student';
})();
const NEXORA_AUTH_STORAGE_KEY = 'nexora-' + NEXORA_PORTAL_ROLE + '-session';

// Sessions issued by the previous backend cannot be used any more.
try { window.localStorage.removeItem('sb-iazlemocpuhzwtrkyfgw-' + NEXORA_PORTAL_ROLE + '-auth-token'); } catch (_) {}

// --------------------------------------------------------------- offline
// Works without internet: the last data each page loaded is kept on this
// device (IndexedDB) and shown when the server cannot be reached, and table
// changes made offline wait in a queue that is sent, in order, when the
// connection returns. Sign-in and server functions (adding a student, setting
// a password, sending a notification) still need a connection.
const NexoraOffline = (() => {
  const memory = new Map(); // when IndexedDB is unavailable (private windows, tests)
  let opening = null;
  function open() {
    if (!opening) {
      opening = new Promise(resolve => {
        try {
          if (!window.indexedDB) return resolve(null);
          const request = window.indexedDB.open('nexora-offline', 1);
          request.onupgradeneeded = () => request.result.createObjectStore('kv');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => resolve(null);
        } catch (_) { resolve(null); }
      });
    }
    return opening;
  }
  async function run(mode, work) {
    const db = await open();
    if (!db) return undefined;
    return new Promise(resolve => {
      try {
        const tx = db.transaction('kv', mode);
        const request = work(tx.objectStore('kv'));
        tx.oncomplete = () => resolve(request ? request.result : undefined);
        tx.onerror = tx.onabort = () => resolve(undefined);
      } catch (_) { resolve(undefined); }
    });
  }
  const store = {
    async get(key) { const value = await run('readonly', s => s.get(key)); return value === undefined ? memory.get(key) : value; },
    async set(key, value) { memory.set(key, value); await run('readwrite', s => s.put(value, key)); },
    async remove(key) { memory.delete(key); await run('readwrite', s => s.delete(key)); },
    async removePrefix(prefix) {
      [...memory.keys()].filter(k => k.startsWith(prefix)).forEach(k => memory.delete(k));
      const keys = (await run('readonly', s => s.getAllKeys())) || [];
      await Promise.all(keys.filter(k => String(k).startsWith(prefix)).map(k => run('readwrite', s => s.delete(k))));
    },
  };

  // A small status pill: offline with saved data, or changes waiting to sync.
  let state = { offline: false, savedAt: null, pending: 0, failed: 0 };
  function render() {
    if (!document.body) return;
    let pill = document.getElementById('nexoraOfflinePill');
    const show = state.offline || state.pending > 0 || state.failed > 0;
    if (!show) { pill?.remove(); return; }
    if (!pill) {
      pill = document.createElement('div');
      pill.id = 'nexoraOfflinePill';
      pill.setAttribute('role', 'status');
      pill.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:9999;max-width:calc(100vw - 24px);padding:8px 12px;border-radius:999px;'
        + 'font:600 12.5px/1.3 system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.25);pointer-events:none';
      document.body.appendChild(pill);
    }
    const time = state.savedAt ? new Date(state.savedAt).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
    const parts = [];
    if (state.offline) parts.push('Offline' + (time ? ' · showing data saved ' + time : ''));
    if (state.pending) parts.push(state.pending + ' change' + (state.pending === 1 ? '' : 's') + (state.offline ? ' will sync when online' : ' syncing…'));
    if (state.failed) parts.push(state.failed + ' offline change' + (state.failed === 1 ? ' was' : 's were') + ' refused by the server');
    pill.textContent = parts.join(' · ');
    pill.style.background = state.failed ? '#6e1c22' : '#141417';
    pill.style.border = '1px solid ' + (state.failed ? '#f0808a' : '#d9b45a');
    pill.style.color = '#fff';
  }
  return {
    store,
    status(next) { state = { ...state, ...next }; if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', render, { once: true }); else render(); },
    get state() { return state; },
  };
})();
window.NexoraOffline = NexoraOffline;

// Reads that are safe to answer from saved data when offline.
const NEXORA_OFFLINE_READ_RPC = new Set(['nexora_school_content', 'nexora_resource_file', 'attendance_leaderboard', 'pulse_get_my_siblings', 'pulse_is_linked_sibling_code']);
const NEXORA_OFFLINE_READ_FUNCTIONS = new Set(['parent-report']);

function NEXORACreateClient(baseUrl) {
  const base = baseUrl.replace(/\/+$/, '');
  let refreshing = null;

  // ------------------------------------------------------------- session
  // A session lasts seven days from sign-in; the server enforces the same
  // deadline. Read from storage every time so tabs stay in step.
  function readSession() {
    try {
      const stored = JSON.parse(window.localStorage.getItem(NEXORA_AUTH_STORAGE_KEY) || 'null');
      if (!stored) return null;
      if (!stored.access_token || !stored.user || !(stored.session_expires_at > Date.now())) {
        window.localStorage.removeItem(NEXORA_AUTH_STORAGE_KEY);
        return null;
      }
      return stored;
    } catch (_) {
      return null;
    }
  }

  function writeSession(session) {
    try {
      if (session) window.localStorage.setItem(NEXORA_AUTH_STORAGE_KEY, JSON.stringify(session));
      else window.localStorage.removeItem(NEXORA_AUTH_STORAGE_KEY);
    } catch (_) {
      // Without browser storage the session lasts only until the page reloads.
    }
  }

  const toError = (payload, status) => {
    const source = payload && payload.error !== undefined ? payload.error : payload;
    if (typeof source === 'string') return { message: source, code: '', details: null, hint: null, status };
    return {
      message: (source && source.message) || 'The request failed (' + status + ').',
      code: (source && source.code) || '',
      details: (source && source.details) || null,
      hint: (source && source.hint) || null,
      status
    };
  };

  async function post(path, body, token) {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    let response;
    try {
      response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body === undefined ? {} : body) });
    } catch (_) {
      // Pages look for "fetch" in the message to tell a network problem from a refusal.
      return { ok: false, status: 0, payload: null, error: { message: 'Failed to fetch', code: '', details: null, hint: null, status: 0 } };
    }
    let payload = null;
    try { payload = await response.json(); } catch (_) {}
    return { ok: response.ok, status: response.status, payload, error: response.ok ? null : toError(payload, response.status) };
  }

  // Exchanges the refresh token for a new access token. One request is shared
  // by everything that asks at the same moment.
  function refreshSession(session) {
    if (!refreshing) {
      refreshing = (async () => {
        try {
          const result = await post('/api/auth/refresh', { refresh_token: session.refresh_token });
          if (result.ok && result.payload && result.payload.access_token) {
            writeSession(result.payload);
            return result.payload;
          }
          // The server ended the session: forget it. Anything else (offline,
          // server restarting) keeps it, so a blip does not sign the user out.
          if (result.status === 401) {
            writeSession(null);
            return null;
          }
          return session;
        } finally {
          refreshing = null;
        }
      })();
    }
    return refreshing;
  }

  async function currentSession() {
    const session = readSession();
    if (!session) return null;
    if (session.expires_at * 1000 - Date.now() > 60 * 1000) return session;
    return refreshSession(session);
  }

  // ----------------------------------------------------- offline support
  const offlineUser = () => { const s = readSession(); return s && s.user ? s.user.id : 'anon'; };
  const cacheKey = (path, body) => 'cache:' + NEXORA_PORTAL_ROLE + ':' + offlineUser() + ':' + path + ':' + JSON.stringify(body === undefined ? {} : body);
  const queueKey = () => 'queue:' + NEXORA_PORTAL_ROLE + ':' + offlineUser();
  const failedKey = () => 'failed:' + NEXORA_PORTAL_ROLE + ':' + offlineUser();
  function readable(path, body) {
    if (path === '/api/db/query') return body && body.action === 'select';
    if (path.startsWith('/api/rpc/')) return NEXORA_OFFLINE_READ_RPC.has(decodeURIComponent(path.slice(9)));
    if (path.startsWith('/api/functions/')) return NEXORA_OFFLINE_READ_FUNCTIONS.has(decodeURIComponent(path.slice(15)));
    return false;
  }
  // Table changes can wait; a signed-out visitor's cannot.
  const queueable = (path, body) => path === '/api/db/query' && body && ['insert', 'update', 'upsert', 'delete'].includes(body.action) && offlineUser() !== 'anon';

  async function refreshPending() {
    const [queue, failed] = await Promise.all([NexoraOffline.store.get(queueKey()), NexoraOffline.store.get(failedKey())]);
    NexoraOffline.status({ pending: (queue || []).length, failed: (failed || []).length });
    return queue || [];
  }

  let syncing = null;
  // Sends queued changes in the order they were made. A change the server
  // refuses is set aside (and counted) so it cannot block the rest.
  function syncQueue() {
    if (!syncing) {
      syncing = (async () => {
        try {
          if (!readSession()) return;
          const key = queueKey();
          let queue = (await NexoraOffline.store.get(key)) || [];
          while (queue.length) {
            const item = queue[0];
            const result = await send(item.path, item.body);
            if (result.status === 0 || result.status === 503) { NexoraOffline.status({ offline: true }); break; }
            if (result.status === 401) break; // signed out: keep them for this user's next sign-in
            if (!result.ok) {
              const failed = (await NexoraOffline.store.get(failedKey())) || [];
              failed.push({ ...item, error: result.error && result.error.message, at: Date.now() });
              await NexoraOffline.store.set(failedKey(), failed.slice(-50));
              window.dispatchEvent(new CustomEvent('nexora-sync-refused', { detail: { item, error: result.error } }));
            }
            queue = queue.slice(1);
            await NexoraOffline.store.set(key, queue);
          }
          if (!queue.length) window.dispatchEvent(new CustomEvent('nexora-synced'));
          await refreshPending();
        } finally {
          syncing = null;
        }
      })();
    }
    return syncing;
  }
  window.addEventListener('online', () => { NexoraOffline.status({ offline: false }); syncQueue(); });
  setInterval(() => { if (NexoraOffline.state.pending && navigator.onLine !== false) syncQueue(); }, 20000);
  setTimeout(() => refreshPending().then(queue => { if (queue.length) syncQueue(); }), 0);

  // A request, answered from saved data or queued when the server cannot be reached.
  async function call(path, body) {
    const result = await send(path, body);
    // No network, or the server cannot reach its database right now.
    const unreachable = result.status === 0 || (result.status === 503 && result.error && result.error.code === 'database_unavailable');
    if (!unreachable) {
      if (result.ok) {
        if (NexoraOffline.state.offline) NexoraOffline.status({ offline: false, savedAt: null });
        if (readable(path, body)) NexoraOffline.store.set(cacheKey(path, body), { payload: result.payload, at: Date.now() }).catch(() => {});
        if (NexoraOffline.state.pending) syncQueue();
      }
      return result;
    }
    if (readable(path, body)) {
      const saved = await NexoraOffline.store.get(cacheKey(path, body));
      if (saved) {
        NexoraOffline.status({ offline: true, savedAt: saved.at });
        return { ok: true, status: 200, payload: saved.payload, error: null, offline: true };
      }
    }
    if (queueable(path, body)) {
      const key = queueKey();
      const queue = (await NexoraOffline.store.get(key)) || [];
      queue.push({ path, body, at: Date.now() });
      await NexoraOffline.store.set(key, queue);
      NexoraOffline.status({ offline: true, pending: queue.length });
      const rows = [].concat(body.values === undefined ? [] : body.values);
      return { ok: true, status: 200, payload: { data: body.returning ? rows : null }, error: null, queued: true };
    }
    NexoraOffline.status({ offline: true });
    return result;
  }

  // A request on behalf of whoever is signed in (or nobody).
  async function send(path, body) {
    let session = await currentSession();
    let result = await post(path, body, session && session.access_token);
    if (result.status === 401 && session && result.error.code === 'token_expired') {
      session = await refreshSession(session);
      if (session) result = await post(path, body, session.access_token);
    }
    // Signed out elsewhere, deactivated or archived by the principal.
    if (result.status === 401 && session && result.error.code === 'session_revoked') writeSession(null);
    return result;
  }

  // --------------------------------------------------------------- tables
  class Query {
    constructor(table) {
      this.request = { table, action: 'select', columns: '*', filters: [], order: [] };
      this.expect = 'many';
    }
    select(columns) {
      const list = columns === undefined || columns === null || columns === '' ? '*' : columns;
      if (this.request.action === 'select') this.request.columns = list;
      else this.request.returning = list;
      return this;
    }
    insert(values) { this.request.action = 'insert'; this.request.values = values; return this; }
    upsert(values, options) {
      this.request.action = 'upsert';
      this.request.values = values;
      this.request.onConflict = options && options.onConflict;
      this.request.ignoreDuplicates = Boolean(options && options.ignoreDuplicates);
      return this;
    }
    update(values) { this.request.action = 'update'; this.request.values = values; return this; }
    delete() { this.request.action = 'delete'; return this; }
    filter(column, op, value) { this.request.filters.push({ column, op, value }); return this; }
    eq(column, value) { return this.filter(column, 'eq', value); }
    neq(column, value) { return this.filter(column, 'neq', value); }
    gt(column, value) { return this.filter(column, 'gt', value); }
    gte(column, value) { return this.filter(column, 'gte', value); }
    lt(column, value) { return this.filter(column, 'lt', value); }
    lte(column, value) { return this.filter(column, 'lte', value); }
    like(column, value) { return this.filter(column, 'like', value); }
    ilike(column, value) { return this.filter(column, 'ilike', value); }
    is(column, value) { return this.filter(column, 'is', value); }
    in(column, values) { return this.filter(column, 'in', values); }
    order(column, options) {
      const item = { column, ascending: !(options && options.ascending === false) };
      if (options && typeof options.nullsFirst === 'boolean') item.nullsFirst = options.nullsFirst;
      this.request.order.push(item);
      return this;
    }
    limit(count) { this.request.limit = count; return this; }
    single() { this.expect = 'one'; return this; }
    maybeSingle() { this.expect = 'maybe'; return this; }

    async run() {
      const result = await call('/api/db/query', this.request);
      if (!result.ok) return { data: null, error: result.error };
      const data = result.payload ? result.payload.data : null;
      if (this.expect === 'many') return { data: data === undefined ? null : data, error: null };
      const rows = Array.isArray(data) ? data : [];
      if (rows.length === 1) return { data: rows[0], error: null };
      if (rows.length === 0 && this.expect === 'maybe') return { data: null, error: null };
      return {
        data: null,
        error: {
          message: 'JSON object requested, multiple (or no) rows returned',
          code: 'PGRST116',
          details: 'The result contains ' + rows.length + ' rows',
          hint: null,
          status: 406
        }
      };
    }
    then(resolve, reject) { return this.run().then(resolve, reject); }
  }

  // ----------------------------------------------------------------- auth
  async function startSession(path, body) {
    const result = await post(path, body);
    if (!result.ok || !result.payload || !result.payload.access_token) {
      return { data: { user: null, session: null }, error: result.error || toError(null, result.status) };
    }
    writeSession(result.payload);
    return { data: { user: result.payload.user, session: result.payload }, error: null };
  }

  const auth = {
    signInWithPassword(credentials) {
      return startSession('/api/auth/login', { email: credentials.email, password: credentials.password });
    },
    signInWithTeacherCodes(codes) {
      return startSession('/api/auth/teacher-login', { login_code: codes.loginCode, access_code: codes.accessCode });
    },
    async getSession() {
      return { data: { session: await currentSession() }, error: null };
    },
    async signOut() {
      const session = readSession();
      // Saved data stays on a device only while someone is signed in. Changes
      // still waiting to sync are kept for this person's next sign-in.
      if (session && session.user) await NexoraOffline.store.removePrefix('cache:' + NEXORA_PORTAL_ROLE + ':' + session.user.id + ':').catch(() => {});
      writeSession(null);
      if (session && session.refresh_token) await post('/api/auth/logout', { refresh_token: session.refresh_token });
      return { error: null };
    }
  };

  return {
    auth,
    from: table => new Query(table),
    async rpc(name, args) {
      const result = await call('/api/rpc/' + encodeURIComponent(name), args || {});
      if (!result.ok) return { data: null, error: result.error };
      return { data: result.payload ? result.payload.data : null, error: null };
    },
    functions: {
      // The function's own JSON reply is returned as `data`, also when it
      // reports a failure, so pages can show its message.
      async invoke(name, options) {
        const result = await call('/api/functions/' + encodeURIComponent(name), (options && options.body) || {});
        return { data: result.payload, error: result.error };
      }
    }
  };
}

// null when no server address is configured; pages then show that the service is unavailable.
const nexoraClient = NEXORA_API_URL ? NEXORACreateClient(NEXORA_API_URL) : null;
