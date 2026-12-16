// NEXORA Principal Hub, part 1: core, dashboard, teachers, students, parents.
// Part 2 (principal-hub-views.js) adds attendance, RFID, academics, exams,
// timetable, announcements, reports, settings and the audit trail.
//
// Every action goes to the NEXORA server (POST /api/principal/<action>), which
// checks the session and permissions in the database. Nothing here is trusted:
// hiding a button is a convenience, never the protection. The session token
// lives in sessionStorage (gone when the tab closes); codes are never stored.
(function () {
  'use strict';

  const API = (typeof NEXORA_API_URL === 'string' ? NEXORA_API_URL : '').replace(/\/+$/, '');
  const TOKEN_KEY = 'nexora-principal-token';
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ------------------------------------------------------------ formatting
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = value => (value === null || value === undefined || value === '' ? '—' : Number(value).toLocaleString());
  const pct = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
  const fmtPct = value => (value === null || value === undefined || value === '' ? '—' : `${Number(value).toFixed(1).replace(/\.0$/, '')}%`);
  // Everything is India time (NexoraTime, nexora-api.js); date-only values are India dates.
  const toDate = value => (value ? new Date(/^\d{4}-\d{2}-\d{2}$/.test(value) ? value + 'T00:00:00+05:30' : value) : null);
  const fmtDate = value => { const d = toDate(value); return d && !isNaN(d) ? d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '—'; };
  const fmtDay = value => { const d = toDate(value); return d && !isNaN(d) ? d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) : '—'; };
  const fmtTime = value => { const d = toDate(value); return d && !isNaN(d) ? d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—'; };
  const fmtDateTime = value => { const d = toDate(value); return d && !isNaN(d) ? `${fmtDate(value)}, ${fmtTime(value)}` : '—'; };
  const ago = value => {
    const d = toDate(value);
    if (!d || isNaN(d)) return 'never';
    const s = Math.round((Date.now() - d.getTime()) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    if (s < 86400 * 30) return `${Math.round(s / 86400)} days ago`;
    return fmtDate(value);
  };
  const isoDay = (offset = 0) => NexoraTime.today(offset);
  const localInput = value => { const d = toDate(value); return !d || isNaN(d) ? '' : NexoraTime.toInput(d); };
  const debounce = (fn, ms = 300) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };
  const initials = name => String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map(p => p[0].toUpperCase()).join('');
  const label = key => String(key).replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());

  // ----------------------------------------------------------------- toasts
  function toast(message, tone = 'ok', ms = 4200) {
    const el = document.createElement('div');
    el.className = 'toast ' + tone;
    el.textContent = message;
    $('#toasts').appendChild(el);
    setTimeout(() => { el.classList.add('leaving'); setTimeout(() => el.remove(), 200); }, ms);
  }

  // ------------------------------------------------------------------ modal
  let openModals = 0;
  function modal({ title, body = '', wide = false, actions = [], onOpen, dismissible = true }) {
    const scrim = document.createElement('div');
    scrim.className = 'modal-scrim';
    scrim.innerHTML = `<div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="mt${++openModals}">
      <div class="modal-head"><h2 id="mt${openModals}">${esc(title)}</h2>${dismissible ? '<button type="button" class="icon-btn" data-close aria-label="Close">✕</button>' : ''}</div>
      <div class="modal-body">${body}</div>
      ${actions.length ? `<div class="modal-foot">${actions.map((a, i) => `<button type="button" class="btn ${a.kind ? 'btn-' + a.kind : ''}" data-act="${i}">${esc(a.label)}</button>`).join('')}</div>` : ''}
    </div>`;
    const previous = document.activeElement;
    const root = scrim.querySelector('.modal');
    let closed = false;
    const api = {
      root,
      close() {
        if (closed) return;
        closed = true;
        // Fade out, then remove (instantly when the device asks for less motion).
        const reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
        if (reduce) scrim.remove();
        else { scrim.classList.add('closing'); setTimeout(() => scrim.remove(), 170); }
        document.removeEventListener('keydown', onKey);
        previous?.focus?.();
      },
      error(message) {
        let box = root.querySelector('.modal-error');
        if (!box) { box = document.createElement('p'); box.className = 'form-error modal-error'; box.setAttribute('role', 'alert'); root.querySelector('.modal-body').appendChild(box); }
        box.textContent = message || '';
      },
    };
    const onKey = event => {
      if (event.key === 'Escape' && dismissible && root === $$('.modal').pop()) api.close();
    };
    document.addEventListener('keydown', onKey);
    if (dismissible) {
      scrim.addEventListener('mousedown', event => { if (event.target === scrim) api.close(); });
      root.querySelector('[data-close]').addEventListener('click', api.close);
    }
    actions.forEach((action, index) => {
      const button = root.querySelector(`[data-act="${index}"]`);
      button.addEventListener('click', async () => {
        if (!action.onClick) return api.close();
        const buttons = $$('.modal-foot .btn', root);
        buttons.forEach(b => { b.disabled = true; });
        const text = button.textContent;
        button.textContent = action.busy || 'Working…';
        button.setAttribute('aria-busy', 'true');
        try {
          api.error('');
          const keep = await action.onClick(api);
          if (keep !== false) api.close();
        } catch (error) {
          api.error(error.message || 'Something went wrong.');
        } finally {
          buttons.forEach(b => { b.disabled = false; });
          button.removeAttribute('aria-busy');
          button.textContent = text;
        }
      });
    });
    $('#modalRoot').appendChild(scrim);
    onOpen?.(api);
    (root.querySelector('input:not([type=checkbox]):not([type=hidden]), select, textarea') || root.querySelector('.btn'))?.focus();
    return api;
  }

  // A confirmation, optionally with a reason or a word to type.
  function confirmDialog({ title, text, confirm = 'Confirm', danger = false, reason = false, reasonLabel = 'Reason', typed = null }) {
    return new Promise(resolve => {
      let done = false;
      const m = modal({
        title,
        body: `<p>${text}</p>
          ${reason ? `<label class="field"><span>${esc(reasonLabel)}${reason === 'required' ? ' (required)' : ' (optional)'}</span><textarea id="cdReason" maxlength="300" rows="3"></textarea></label>` : ''}
          ${typed ? `<label class="field"><span>Type <b>${esc(typed)}</b> to confirm</span><input id="cdTyped" autocomplete="off"></label>` : ''}`,
        actions: [
          { label: 'Cancel' },
          { label: confirm, kind: danger ? 'danger' : 'gold', onClick: () => {
            const why = reason ? $('#cdReason', m.root).value.trim() : '';
            if (reason === 'required' && why.length < 3) throw new Error('Give a reason (at least 3 characters).');
            if (typed && $('#cdTyped', m.root).value.trim().toUpperCase() !== typed.toUpperCase()) throw new Error(`Type ${typed} to confirm.`);
            done = true;
            resolve({ reason: why });
          } },
        ],
      });
      const close = m.close;
      m.close = () => { close(); if (!done) resolve(null); };
      $$('[data-close], .modal-foot .btn:first-child', m.root).forEach(b => b.addEventListener('click', () => { if (!done) resolve(null); }));
      m.root.closest('.modal-scrim').addEventListener('mousedown', e => { if (e.target.classList.contains('modal-scrim')) resolve(null); });
    });
  }

  // -------------------------------------------------------------- session
  const session = {
    get token() { try { return sessionStorage.getItem(TOKEN_KEY); } catch { return null; } },
    set token(value) { try { value ? sessionStorage.setItem(TOKEN_KEY, value) : sessionStorage.removeItem(TOKEN_KEY); } catch {} },
    info: null,
  };

  class HubError extends Error {
    constructor(message, code, status) { super(message); this.code = code; this.status = status; }
  }

  // Current-server mode: until the NEXORA server is updated, the hub uses the
  // Admin Hub backend already in the database (principal-legacy.js).
  let LEGACY = null;
  // The hub opens only with the principal's own three codes (school code →
  // principal login code → principal secret code), checked in the school's
  // database on the same server. The login code and access code used by the
  // Teacher portal do not open it. (principal-staff.js, the older two-code
  // sign-in, runs only when a test sets NEXORA_PRINCIPAL_SIGNIN to 'staff'.)
  const SIGNIN = window.NEXORA_PRINCIPAL_SIGNIN || 'principal';
  let STAFF = SIGNIN === 'staff' && (() => { try { return sessionStorage.getItem('nexora-principal-token') === 'staff'; } catch { return false; } })();
  let signinKind = SIGNIN === 'staff' ? 'staff' : 'admin';
  // A two-code session left in this tab from before: end it.
  if (SIGNIN !== 'staff') {
    try {
      sessionStorage.removeItem('nexora-principal-staff');
      if (sessionStorage.getItem(TOKEN_KEY) === 'staff') sessionStorage.removeItem(TOKEN_KEY);
    } catch {}
  }
  async function detectServer() {
    if (LEGACY !== null || !API) return LEGACY;
    if (SIGNIN === 'staff' && window.PHStaff) {
      LEGACY = true;
      window.PHLegacy?.setBase(API); window.PHStaff.setBase(API);
      document.documentElement.classList.toggle('legacy', true);
      return LEGACY;
    }
    try {
      const response = await fetch(API + '/api/principal/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      const data = await response.json().catch(() => null);
      LEGACY = response.status === 404 && data?.error?.code === 'not_found' && Boolean(window.PHLegacy);
    } catch {
      return null; // offline: decide on the next attempt
    }
    if (LEGACY) { window.PHLegacy.setBase(API); window.PHStaff?.setBase(API); }
    document.documentElement.classList.toggle('legacy', LEGACY);
    return LEGACY;
  }

  async function request(path, body, token) {
    if (!API) throw new HubError('The NEXORA server address is not configured.', 'not_configured', 0);
    if (await detectServer()) {
      try {
        if (path === '/api/principal/login') return signinKind === 'staff' ? await window.PHStaff.login(body) : await window.PHLegacy.login(body);
        const action = path.replace('/api/principal/', '');
        return STAFF ? await window.PHStaff.call(action, body) : await window.PHLegacy.call(action, body, token);
      } catch (error) {
        throw new HubError(error.message, error.code || '', error.status ?? 400);
      }
    }
    let response;
    try {
      response = await fetch(API + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
        body: JSON.stringify(body || {}),
      });
    } catch {
      throw new HubError('Could not reach the NEXORA server. Check the internet connection and try again.', 'network', 0);
    }
    let data = null;
    try { data = await response.json(); } catch {}
    if (!response.ok || data?.error) {
      const err = data?.error || {};
      throw new HubError(err.message || `The request failed (${response.status}).`, err.code || '', response.status);
    }
    return data;
  }

  // Runs an action. A sensitive action asks for the secret code again first.
  // Offline: reads are answered from the last data this device saved (only
  // while signed in; cleared at sign-out). Changes need a connection.
  const HUB_READS = /^(session|dashboard|lookups|report|academics|absentees|exam-results|rfid-overview|settings-get|audit-log|security-log|notifications-overview|parent-requests|parent-messages|marks-list|[a-z]+-list|[a-z]+-get|attendance-(records|live|student|corrections)|assignment-(completion|detail))$/;
  const hubKey = (action, body) => 'hub:' + (STAFF ? 'staff' : 'principal') + ':' + action + ':' + JSON.stringify(body || {});
  const offlineStore = () => window.NexoraOffline?.store;
  let offlineNoticeShown = false;

  async function api(action, body = {}, { retried = false } = {}) {
    try {
      const data = await request('/api/principal/' + action, body, session.token);
      lastActivity = Date.now();
      if (HUB_READS.test(action)) offlineStore()?.set(hubKey(action, body), { data, at: Date.now() }).catch(() => {});
      if (window.NexoraOffline?.state.offline) { window.NexoraOffline.status({ offline: false, savedAt: null }); offlineNoticeShown = false; }
      return data;
    } catch (error) {
      if (error.status === 0 && error.code === 'network') {
        const saved = HUB_READS.test(action) ? await offlineStore()?.get(hubKey(action, body)) : null;
        window.NexoraOffline?.status({ offline: true, savedAt: saved ? saved.at : null });
        if (saved) {
          if (!offlineNoticeShown) { offlineNoticeShown = true; toast('You are offline. Showing the data saved on this device.', 'warn', 6000); }
          return saved.data;
        }
        throw new HubError(HUB_READS.test(action) ? 'You are offline, and this has not been opened on this device before.' : 'You are offline. This change needs an internet connection; nothing was changed.', 'offline', 0);
      }
      if (['admin_session_required', 'admin_session_expired'].includes(error.code)) {
        endSession(error.code === 'admin_session_expired' ? 'Your session has ended. Please sign in again.' : 'Please sign in again.');
        throw error;
      }
      if (error.code === 'step_up_required' && !retried) {
        if (await stepUp()) return api(action, body, { retried: true });
        throw new HubError('Not confirmed. Nothing was changed.', 'cancelled', 0);
      }
      throw error;
    }
  }

  function stepUp() {
    return new Promise(resolve => {
      let ok = false;
      const m = modal({
        title: 'Confirm it is you',
        body: `<p class="muted">This is a sensitive change. Enter your Principal secret code to continue. It stays confirmed for a few minutes.</p>
          <label class="field"><span>Principal secret code</span><input id="suCode" type="password" autocomplete="off" maxlength="100"></label>`,
        actions: [{ label: 'Cancel' }, { label: 'Confirm', kind: 'gold', onClick: async () => {
          await request('/api/principal/step-up', { secret_code: $('#suCode', m.root).value }, session.token);
          ok = true;
          resolve(true);
        } }],
      });
      $('#suCode', m.root).addEventListener('keydown', e => { if (e.key === 'Enter') $('.modal-foot .btn-gold', m.root).click(); });
      const close = m.close;
      m.close = () => { close(); if (!ok) resolve(false); };
    });
  }

  // ------------------------------------------------------- idle sign-out
  let lastActivity = Date.now();
  let idleTimer = null;
  ['pointerdown', 'keydown', 'scroll', 'touchstart'].forEach(type => document.addEventListener(type, () => { lastActivity = Date.now(); }, { passive: true, capture: true }));
  function startIdleWatch() {
    clearInterval(idleTimer);
    let warned = false;
    idleTimer = setInterval(() => {
      if (!session.token || !session.info) return;
      const idleMs = (session.info.idle_minutes || 30) * 60000;
      const left = idleMs - (Date.now() - lastActivity);
      const hardLeft = (session.info.expires_at || Infinity) - Date.now();
      if (left <= 0 || hardLeft <= 0) return endSession(left <= 0 ? 'You were signed out after a period of inactivity.' : 'Your session reached its maximum length. Please sign in again.', true);
      if (left < 120000 && !warned) { warned = true; toast('You will be signed out in 2 minutes unless you continue working.', 'warn', 8000); }
      if (left >= 120000) warned = false;
      // Keep the server session in step while the principal is working.
      if (Date.now() - lastActivity < 60000 && Date.now() - lastPing > 4 * 60000) { lastPing = Date.now(); request('/api/principal/session', {}, session.token).catch(() => {}); }
      const until = new Date(session.info.expires_at);
      $('#sessionInfo').textContent = isNaN(until) ? 'Signed in' : `Session until ${fmtTime(until)}`;
    }, 15000);
  }
  let lastPing = Date.now();

  function endSession(message, callServer = false) {
    const token = session.token;
    offlineStore()?.removePrefix('hub:').catch(() => {});
    session.token = null;
    session.info = null;
    clearInterval(idleTimer);
    clearInterval(refreshTimer);
    if (callServer && token) request('/api/principal/logout', {}, token).catch(() => {});
    $$('.modal-scrim').forEach(m => m.remove());
    showSignIn(message);
  }

  // --------------------------------------------------------------- theme
  function applyThemeLabels() {
    const dark = document.documentElement.getAttribute('data-theme') !== 'light';
    $$('[data-theme-toggle]').forEach(b => { b.textContent = dark ? 'Light mode' : 'Dark mode'; });
  }
  document.addEventListener('click', event => {
    if (!event.target.closest('[data-theme-toggle]')) return;
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    const root = document.documentElement;
    const apply = () => {
      root.setAttribute('data-theme', next);
      $('meta[name="theme-color"]')?.setAttribute('content', next === 'light' ? '#f6f3ed' : '#0b0b0d');
      try { localStorage.setItem('nexora_principal_theme', next); } catch {}
      applyThemeLabels();
    };
    // The new theme spreads from the button (motion.js), or cross-fades.
    if (window.NexoraMotion?.themeSwap(event, apply)) return;
    if (!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) {
      root.classList.add('theme-switching');
      setTimeout(() => root.classList.remove('theme-switching'), 360);
    }
    apply();
  });

  // --------------------------------------------------------------- tables
  // columns: [{ key, label, num, render(row), value(row), sort: false }]
  function table(columns, rows, { empty = 'Nothing to show yet.', emptyHint = '', onRow, rowClass, selectable } = {}) {
    const wrap = document.createElement('div');
    wrap.className = 'table-wrap';
    if (!rows.length) {
      wrap.innerHTML = `<div class="empty"><strong>${esc(empty)}</strong>${esc(emptyHint)}</div>`;
      return wrap;
    }
    let sortKey = null;
    let sortDir = 1;
    const selected = selectable ? selectable.selected : null;
    const valueOf = (col, row) => (col.value ? col.value(row) : row[col.key]);
    const draw = () => {
      let list = rows;
      if (sortKey) {
        const col = columns.find(c => c.key === sortKey);
        list = [...rows].sort((a, b) => {
          const x = valueOf(col, a), y = valueOf(col, b);
          if (x === y) return 0;
          if (x === null || x === undefined || x === '') return 1;
          if (y === null || y === undefined || y === '') return -1;
          return (typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true })) * sortDir;
        });
      }
      wrap.innerHTML = `<table><thead><tr>
        ${selectable ? '<th style="width:36px"><input type="checkbox" data-all aria-label="Select all"></th>' : ''}
        ${columns.map(c => `<th class="${c.num ? 'num ' : ''}${c.sort === false ? '' : 'sortable'}" data-key="${esc(c.key)}" ${sortKey === c.key ? `aria-sort="${sortDir > 0 ? 'ascending' : 'descending'}"` : ''}>${esc(c.label)}</th>`).join('')}
      </tr></thead><tbody>${list.map((row, i) => `<tr data-i="${rows.indexOf(row)}" class="${onRow ? 'clickable ' : ''}${rowClass ? rowClass(row) : ''}">
        ${selectable ? `<td><input type="checkbox" data-pick="${esc(selectable.key(row))}" ${selected.has(String(selectable.key(row))) ? 'checked' : ''} aria-label="Select"></td>` : ''}
        ${columns.map(c => `<td class="${c.num ? 'num' : ''}">${c.render ? c.render(row, i) : esc(row[c.key] ?? '—')}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
      $$('th.sortable', wrap).forEach(th => th.addEventListener('click', () => {
        if (sortKey === th.dataset.key) sortDir = -sortDir; else { sortKey = th.dataset.key; sortDir = 1; }
        draw();
      }));
      if (onRow) $$('tbody tr', wrap).forEach(tr => tr.addEventListener('click', event => {
        if (event.target.closest('button, a, input, select, label')) return;
        onRow(rows[Number(tr.dataset.i)]);
      }));
      if (selectable) {
        const all = $('[data-all]', wrap);
        all.checked = rows.length > 0 && rows.every(r => selected.has(String(selectable.key(r))));
        all.addEventListener('change', () => { rows.forEach(r => (all.checked ? selected.add(String(selectable.key(r))) : selected.delete(String(selectable.key(r))))); draw(); selectable.onChange?.(); });
        $$('[data-pick]', wrap).forEach(box => box.addEventListener('change', () => { box.checked ? selected.add(box.dataset.pick) : selected.delete(box.dataset.pick); selectable.onChange?.(); }));
      }
    };
    draw();
    return wrap;
  }

  const loading = (lines = 4) => `<div class="loading">${Array.from({ length: lines }, (_, i) => `<div class="skel" style="width:${90 - i * 12}%"></div>`).join('')}</div>`;
  const emptyState = (title, hint = '') => `<div class="empty"><strong>${esc(title)}</strong>${esc(hint)}</div>`;
  const badge = (text, tone = '') => `<span class="badge ${tone}">${esc(text)}</span>`;
  const statusBadge = status => badge(label(status || 'unknown'), { active: 'ok', inactive: 'muted', suspended: 'bad', live: 'ok', scheduled: 'gold', draft: 'muted', expired: 'muted', withdrawn: 'bad',
    published: 'ok', cancelled: 'bad', open: 'warn', in_progress: 'gold', resolved: 'ok', pending: 'warn', not_applicable: 'muted' }[status] || '');
  const attBadge = r => !r?.status ? badge('Not marked', 'muted') : r.status === 'Present' ? badge(r.is_late ? 'Late' : 'Present', r.is_late ? 'warn' : 'ok') : badge(r.status, r.status === 'Absent' ? 'bad' : 'gold');

  // --------------------------------------------------------------- charts
  // SVG charts. Bars grow in, lines draw themselves (CSS in principal.css),
  // once when the section opens; colours come from the theme.
  const COLORS = ['var(--c1)', 'var(--c2)', 'var(--c3)', 'var(--c4)', 'var(--c5)', 'var(--c6)'];
  // series: [{ key, label, color }], items: [{ label, ...values }]
  function barChart(items, series, { height = 220, stacked = true, suffix = '' } = {}) {
    if (!items.length || items.every(it => series.every(se => !Number(it[se.key])))) return emptyState('No data for this period yet.');
    const w = 640, h = height, pad = { l: 36, r: 8, t: 12, b: 28 };
    const totals = items.map(it => (stacked ? series.reduce((s, se) => s + (Number(it[se.key]) || 0), 0) : Math.max(...series.map(se => Number(it[se.key]) || 0))));
    const max = Math.max(1, ...totals);
    const bw = (w - pad.l - pad.r) / items.length;
    const y = v => pad.t + (h - pad.t - pad.b) * (1 - v / max);
    let svg = `<svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img">`;
    for (let g = 0; g <= 4; g++) { const v = (max * g) / 4; svg += `<line class="grid-line" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v)}${suffix}</text>`; }
    items.forEach((it, i) => {
      const x = pad.l + i * bw + bw * 0.22, bwid = bw * 0.56;
      let base = 0;
      const parts = series.map(se => ({ se, v: Number(it[se.key]) || 0 })).filter(p => p.v);
      parts.forEach(({ se, v }, si) => {
        const x2 = stacked ? x : x + (bwid / series.length) * si, ww = stacked ? bwid : bwid / series.length;
        const top = stacked ? base + v : v;
        const height = Math.max(0, y(stacked ? base : 0) - y(top));
        const last = !stacked || si === parts.length - 1;
        svg += `<rect class="bar" style="animation-delay:${i * 35}ms" x="${x2}" y="${y(top)}" width="${Math.max(1, ww)}" height="${height}" rx="${last ? 4 : 0}" fill="${se.color}"><title>${esc(it.label)} · ${esc(se.label)}: ${v}${suffix}</title></rect>`;
        if (stacked) base += v;
      });
      if (items.length <= 16 || i % Math.ceil(items.length / 12) === 0) svg += `<text x="${pad.l + i * bw + bw / 2}" y="${h - 9}" text-anchor="middle">${esc(it.label)}</text>`;
    });
    svg += '</svg>';
    return svg + `<div class="legend">${series.map(se => `<span><i style="background:${se.color}"></i>${esc(se.label)}</span>`).join('')}</div>`;
  }

  function lineChart(points, { height = 200, max = 100, suffix = '%' } = {}) {
    const valid = points.filter(p => p.value !== null && p.value !== undefined);
    if (!valid.length) return emptyState('No data for this period yet.');
    const w = 640, h = height, pad = { l: 40, r: 14, t: 14, b: 28 };
    const x = i => pad.l + (points.length === 1 ? (w - pad.l - pad.r) / 2 : ((w - pad.l - pad.r) * i) / (points.length - 1));
    const y = v => pad.t + (h - pad.t - pad.b) * (1 - Number(v) / max);
    const gid = 'lg' + Math.random().toString(36).slice(2, 8);
    let svg = `<svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="var(--c1)" stop-opacity=".3"/><stop offset="1" stop-color="var(--c1)" stop-opacity="0"/></linearGradient></defs>`;
    for (let g = 0; g <= 4; g++) { const v = (max * g) / 4; svg += `<line class="grid-line" x1="${pad.l}" x2="${w - pad.r}" y1="${y(v)}" y2="${y(v)}"/><text x="${pad.l - 6}" y="${y(v) + 4}" text-anchor="end">${Math.round(v)}${suffix}</text>`; }
    const pts = points.map((p, i) => (p.value === null || p.value === undefined ? null : [x(i), y(p.value)])).filter(Boolean);
    if (pts.length > 1) svg += `<path class="area" d="M${pts[0][0]},${y(0)} L${pts.map(p => p.join(',')).join(' L')} L${pts[pts.length - 1][0]},${y(0)} Z" fill="url(#${gid})"/>`;
    svg += `<polyline class="line" pathLength="1" fill="none" stroke="var(--c1)" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round" points="${pts.map(p => p.join(',')).join(' ')}"/>`;
    points.forEach((p, i) => {
      if (p.value !== null && p.value !== undefined) svg += `<circle class="pt" cx="${x(i)}" cy="${y(p.value)}" r="4" fill="var(--panel)" stroke="var(--c1)" stroke-width="2"><title>${esc(p.label)}: ${p.value}${suffix}</title></circle>`;
      svg += `<text x="${x(i)}" y="${h - 9}" text-anchor="middle">${esc(p.label)}</text>`;
    });
    return svg + '</svg>';
  }

  function hbars(items, { max = 100, suffix = '%', color = 'var(--c1)' } = {}) {
    if (!items.length) return emptyState('No data yet.');
    return items.map((it, i) => {
      const v = it.value === null || it.value === undefined ? null : Number(it.value);
      const tone = it.color || (v === null ? color : v >= 75 ? 'var(--ok)' : v >= 50 ? 'var(--warn)' : 'var(--bad)');
      return `<div class="hbar"><span title="${esc(it.label)}">${esc(it.label)}</span><div class="track"><div class="fill" style="--w:${v === null ? 0 : Math.min(100, (v / max) * 100)}%;background:${tone};animation-delay:${i * 40}ms"></div></div><span class="val">${v === null ? '—' : v + suffix}</span></div>`;
    }).join('');
  }

  // A small trend line for a stat card.
  function sparkline(values, { color = 'var(--c1)' } = {}) {
    const vals = values.map(v => (v === null || v === undefined ? null : Number(v)));
    const real = vals.filter(v => v !== null);
    if (real.length < 2) return '';
    const w = 120, h = 34, min = Math.min(...real), max = Math.max(...real), span = max - min || 1;
    const pts = vals.map((v, i) => (v === null ? null : [((w - 4) * i) / (vals.length - 1) + 2, h - 4 - ((v - min) / span) * (h - 8)])).filter(Boolean);
    return `<svg class="spark" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" aria-hidden="true"><polyline pathLength="1" points="${pts.map(p => p.join(',')).join(' ')}" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  // The attendance ring: present (gold), late, absent, leave around the circle.
  function ring(parts, total, { size = 168, label = '', sub = '' } = {}) {
    const r = 64, c = 2 * Math.PI * r;
    let offset = 0;
    const arcs = parts.filter(p => p.value > 0).map(p => {
      const len = total ? (p.value / total) * c : 0;
      const arc = `<circle r="${r}" cx="80" cy="80" fill="none" stroke="${p.color}" stroke-width="14" stroke-linecap="butt"
        stroke-dasharray="${len} ${c - len}" stroke-dashoffset="${-offset}" class="ring-arc"><title>${esc(p.label)}: ${p.value}</title></circle>`;
      offset += len;
      return arc;
    }).join('');
    return `<div class="ring" style="width:${size}px;height:${size}px"><svg viewBox="0 0 160 160" aria-hidden="true">
      <circle r="${r}" cx="80" cy="80" fill="none" stroke="var(--hover)" stroke-width="14"/><g transform="rotate(-90 80 80)">${arcs}</g></svg>
      <div class="ring-label"><strong>${esc(label)}</strong><span>${esc(sub)}</span></div></div>`;
  }

  // Numbers count up once, the first time a section shows them.
  function countUp(root) {
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    $$('[data-count]', root).forEach(el => {
      const target = Number(el.dataset.count);
      if (!Number.isFinite(target)) return;
      const decimals = (String(el.dataset.count).split('.')[1] || '').length;
      const suffix = el.dataset.suffix || '';
      const start = performance.now(), dur = 700;
      const step = now => {
        const t = Math.min(1, (now - start) / dur), e = 1 - Math.pow(1 - t, 3);
        el.textContent = (target * e).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) + suffix;
        if (t < 1) requestAnimationFrame(step);
      };
      requestAnimationFrame(step);
    });
  }

  // ------------------------------------------------------ CSV, PDF, copy
  function download(filename, text, mime = 'text/csv;charset=utf-8') {
    const blob = new Blob([mime.startsWith('text/csv') ? '﻿' + text : text], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  const csvCell = value => {
    let s = value === null || value === undefined ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // spreadsheet formula injection
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const toCSV = (columns, rows) => [columns.map(c => csvCell(c.label ?? c)).join(','), ...rows.map(r => columns.map(c => csvCell(typeof c === 'string' ? r[c] : r[c.key])).join(','))].join('\r\n');
  const cellText = value => (value === null || value === undefined ? '' : typeof value === 'boolean' ? (value ? 'Yes' : 'No')
    : /^\d{4}-\d{2}-\d{2}T/.test(String(value)) ? fmtDateTime(value) : typeof value === 'object' ? JSON.stringify(value) : String(value));

  // A printable A4 document; the browser's "Save as PDF" makes the PDF.
  function printDocument(title, subtitle, sectionsHtml) {
    const school = session.info?.school_name || 'NEXORA';
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0';
    document.body.appendChild(frame);
    const doc = frame.contentDocument;
    doc.open();
    doc.write(`<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>
      @page { size: A4; margin: 14mm; } body { font: 11px/1.4 "Segoe UI", Arial, sans-serif; color: #111; }
      header { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #a87a16; padding-bottom: 8px; margin-bottom: 12px; }
      h1 { font-size: 18px; margin: 0; } .sub { color: #555; } .school { font-weight: 700; letter-spacing: .06em; color: #0f2557; }
      table { width: 100%; border-collapse: collapse; margin-top: 8px; } th, td { border: 1px solid #ccd; padding: 4px 6px; text-align: left; vertical-align: top; }
      th { background: #f1f2f7; font-size: 10px; text-transform: uppercase; letter-spacing: .04em; } tr { page-break-inside: avoid; }
      .cred { border: 1px dashed #a87a16; padding: 14px; margin: 10px 0; } .cred b { font-family: Consolas, monospace; font-size: 18px; letter-spacing: .08em; }
      footer { margin-top: 14px; color: #777; font-size: 9px; }
    </style></head><body><header><div><div class="school">${esc(school)}</div><h1>${esc(title)}</h1><div class="sub">${esc(subtitle || '')}</div></div>
      <div class="sub">Printed ${esc(new Date().toLocaleString())}<br>NEXORA Principal Hub</div></header>${sectionsHtml}
      <footer>Generated from the school's live NEXORA records.</footer></body></html>`);
    doc.close();
    setTimeout(() => { frame.contentWindow.focus(); frame.contentWindow.print(); setTimeout(() => frame.remove(), 2000); }, 300);
  }
  const printTable = (columns, rows) => `<table><thead><tr>${columns.map(c => `<th>${esc(c.label ?? label(c))}</th>`).join('')}</tr></thead><tbody>
    ${rows.map(r => `<tr>${columns.map(c => `<td>${esc(cellText(typeof c === 'string' ? r[c] : r[c.key]))}</td>`).join('')}</tr>`).join('')}</tbody></table>`;

  async function copy(text, what = 'Copied') {
    try { await navigator.clipboard.writeText(text); toast(what + ' to the clipboard.'); }
    catch { toast('Copying is blocked in this browser. Select the text and copy it instead.', 'warn'); }
  }

  // ---------------------------------------------------- shared look-ups
  let lookupsCache = null;
  async function lookups(force = false) {
    if (!lookupsCache || force) lookupsCache = await api('lookups');
    return lookupsCache;
  }
  const options = (values, selected, { blank } = {}) => (blank !== undefined ? `<option value="">${esc(blank)}</option>` : '') +
    values.map(v => (typeof v === 'object' ? v : { value: v, label: v })).map(o => `<option value="${esc(o.value)}" ${String(o.value) === String(selected ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
  const chipOptions = (name, values, selected = []) => `<div class="chips">${values.map(v => `<label class="chip-opt"><input type="checkbox" name="${esc(name)}" value="${esc(v)}" ${selected.includes(v) ? 'checked' : ''}>${esc(v)}</label>`).join('') || '<span class="muted">None yet.</span>'}</div>`;
  const checkedValues = (root, name) => $$(`input[name="${name}"]:checked`, root).map(i => i.value);

  // Search and pick students (announcements, parents).
  function studentPicker(container, selected /* Map id -> student */, { onChange } = {}) {
    container.innerHTML = `<input type="search" placeholder="Search students by name or code" data-ps-search>
      <div class="chips" data-ps-chosen style="margin-top:8px"></div><div class="list" data-ps-results style="max-height:200px;overflow:auto;margin-top:6px"></div>`;
    const drawChosen = () => {
      $('[data-ps-chosen]', container).innerHTML = [...selected.values()].map(s => `<span class="badge gold">${esc(s.student_name)} · ${esc(s.class_name)} <button type="button" class="link" data-ps-remove="${s.id}" aria-label="Remove">✕</button></span>`).join('');
      $$('[data-ps-remove]', container).forEach(b => b.addEventListener('click', () => { selected.delete(String(b.dataset.psRemove)); drawChosen(); onChange?.(); }));
    };
    const search = debounce(async term => {
      const box = $('[data-ps-results]', container);
      if (term.trim().length < 2) { box.innerHTML = ''; return; }
      try {
        const { students } = await api('students-list', { search: term.trim() });
        box.innerHTML = students.slice(0, 30).map(s => `<label class="list-item check"><input type="checkbox" data-ps-id="${s.id}" ${selected.has(String(s.id)) ? 'checked' : ''}><span class="grow">${esc(s.student_name)} <small>${esc(s.student_code)} · ${esc(s.class_name)}</small></span></label>`).join('') || '<p class="muted" style="padding:8px">No match.</p>';
        $$('[data-ps-id]', box).forEach(cb => cb.addEventListener('change', () => {
          const s = students.find(x => String(x.id) === cb.dataset.psId);
          cb.checked ? selected.set(String(s.id), s) : selected.delete(String(s.id));
          drawChosen();
          onChange?.();
        }));
      } catch (error) { box.innerHTML = `<p class="form-error">${esc(error.message)}</p>`; }
    });
    $('[data-ps-search]', container).addEventListener('input', e => search(e.target.value));
    drawChosen();
  }

  // One-time credential display, with copy and print.
  function showCredentials(title, person, items, note) {
    items = items.filter(([, v]) => v);
    const text = `${person}\n` + items.map(([k, v]) => `${k}: ${v}`).join('\n');
    modal({
      title,
      body: `<p><strong>${esc(person)}</strong></p>
        <div class="grid g2">${items.map(([k, v]) => `<div class="credential"><span>${esc(k)}</span><strong>${esc(v)}</strong></div>`).join('')}</div>
        <p class="note">${esc(note || 'Give these to the person privately. Anyone holding them can sign in.')}</p>`,
      actions: [
        { label: 'Print slip', onClick: () => { printDocument(title, person, `<div class="cred">${items.map(([k, v]) => `<p>${esc(k)}<br><b>${esc(v)}</b></p>`).join('')}</div><p>Keep this slip private.</p>`); return false; } },
        { label: 'Copy', onClick: () => { copy(text, 'Credentials copied'); return false; } },
        { label: 'Done', kind: 'gold' },
      ],
    });
  }

  // -------------------------------------------------------------- routing
  const views = {};
  const NAV = [
    ['Overview', [['dashboard', '◈', 'Dashboard']]],
    ['People', [['teachers', '✦', 'Teachers'], ['students', '◉', 'Students'], ['parents', '❖', 'Parents']]],
    ['Attendance', [['attendance', '◷', 'Attendance'], ['rfid', '⌁', 'RFID & readers']]],
    ['Academics', [['academics', '▤', 'Academics'], ['exams', '✎', 'Examinations'], ['timetable', '▦', 'Timetable']]],
    ['School', [['announcements', '✉', 'Announcements'], ['notifications', '🔔', 'Notifications'], ['reports', '⎙', 'Reports'], ['settings', '⚙', 'Settings'], ['audit', '⛨', 'Audit trail']]],
  ];
  let current = null;
  let refreshTimer = null;

  const ADMIN_LEGACY_HIDDEN = new Set(['exams', 'timetable']);
  const STAFF_HIDDEN = new Set(['teachers', 'parents', 'announcements', 'audit']);
  // Code sign-in: Announcements open once the database allows it (canAnnounce).
  let staffAnnounce = false;
  const hiddenView = key => LEGACY && !(STAFF && key === 'announcements' && staffAnnounce) && (STAFF ? STAFF_HIDDEN : ADMIN_LEGACY_HIDDEN).has(key);
  function renderNav() {
    $('#nav').innerHTML = NAV.map(([group, items]) => `<div class="sb-group">${esc(group)}</div>` +
      items.filter(([key]) => !hiddenView(key)).map(([key, icon, text]) => `<a href="#${key}" data-view="${key}"><span class="ico" data-i="${key}" aria-hidden="true"></span>${esc(text)}<span class="badge gold" data-nav-badge="${key}" hidden></span></a>`).join('')).join('')
      // The school's digital library (VELLORA), opened inside NEXORA (library.html).
      + '<div class="sb-group">Library</div><a href="library.html?from=principal.html" data-library><span class="ico" data-i="library" aria-hidden="true"></span>Digital library</a>';
  }

  function setNavBadge(key, count) {
    const el = $(`[data-nav-badge="${key}"]`);
    if (!el) return;
    el.hidden = !count;
    el.textContent = count;
  }

  async function go(key, params = {}) {
    if (!views[key] || hiddenView(key)) key = 'dashboard';
    const changed = current !== key;
    current = key;
    clearInterval(refreshTimer);
    const view = views[key];
    $$('#nav a').forEach(a => { const on = a.dataset.view === key; a.classList.toggle('active', on); on ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'); });
    $('#viewTitle').textContent = view.title;
    $('#viewSub').textContent = view.sub || '';
    $('#viewActions').innerHTML = '';
    document.title = `${view.title} · Principal Hub`;
    const root = $('#view');
    root.innerHTML = loading(6);
    if (location.hash.slice(1).split('?')[0] !== key) history.replaceState(null, '', '#' + key);
    $('#app').classList.remove('nav-open');
    $('#menuBtn').setAttribute('aria-expanded', 'false');
    if (changed) $('#main').scrollTop = 0;
    try {
      await view.render(root, params);
    } catch (error) {
      if (current === key) root.innerHTML = `<div class="card"><div class="empty"><strong>This section could not be loaded.</strong>${esc(error.message)}<br><br><button class="btn" id="retryView">Try again</button></div></div>`;
      $('#retryView')?.addEventListener('click', () => go(key, params));
    }
  }
  const actionsBar = html => { $('#viewActions').innerHTML = html; return $('#viewActions'); };
  const autoRefresh = (fn, ms) => { clearInterval(refreshTimer); refreshTimer = setInterval(() => { if (!document.hidden && session.token) fn(); }, ms); };

  // =====================================================================
  // Dashboard
  // =====================================================================
  views.dashboard = {
    title: 'Dashboard',
    sub: 'The whole school at a glance, from live records',
    async render(root) {
      actionsBar('<button class="btn btn-ghost" id="dbRefresh">Refresh</button>');
      $('#dbRefresh').addEventListener('click', () => go('dashboard'));
      const d = await api('dashboard');
      const c = d.counts, t = d.today;
      setNavBadge('parents', c.pending_requests);
      const first = !views.dashboard.shown;
      views.dashboard.shown = true;
      const n = (v, suffix = '') => (v === null || v === undefined ? '—' : first ? `<span data-count="${v}" data-suffix="${suffix}">0${suffix}</span>` : num(v) + suffix);
      const hour = NexoraTime.hour();
      const greet = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
      const name = (session.info?.admin?.display_name || '').split(' ')[0] || '';
      const offline = (c.devices || 0) - (c.devices_online || 0);
      const summary = [
        `<b>${num(t.present)}</b> of ${num(t.students)} students are in school`,
        t.late ? `${num(t.late)} late` : '',
        t.unmarked ? `${num(t.unmarked)} not marked yet` : '',
        offline > 0 ? `<span class="tone-bad">${offline} reader${offline > 1 ? 's' : ''} offline</span>` : '',
        c.pending_requests ? `${num(c.pending_requests)} parent request${c.pending_requests > 1 ? 's' : ''} waiting` : '',
      ].filter(Boolean).join(' · ');
      // School days only, so weekends do not read as a drop to zero.
      const weekPresent = d.week.filter(w => w.present + w.absent + w.leave > 0).map(w => w.present);
      const metric = (icon, label, value, note, view, params = '', trend = '') =>
        `<button class="metric" data-go="${view}" data-params='${esc(params)}'><span class="metric-ico"><span class="nx-ico" style="--ico:var(--i-${icon})"></span></span>
          <span class="metric-label">${esc(label)}</span><span class="metric-value">${value}</span><span class="metric-note">${note}</span>${trend}</button>`;
      const chip = (label, value, view, tone = '', params = '') => `<button class="chip ${tone}" data-go="${view}" data-params='${esc(params)}'><span>${esc(label)}</span><b>${value}</b></button>`;
      // On the current server some sections arrive with the server update: say so up front.
      const modeNote = !LEGACY ? '' : STAFF
        ? `<div class="note"><b>Current-server mode.</b> Teacher accounts, parent records, ${staffAnnounce ? '' : 'announcements, '}school settings and the audit trail arrive with the NEXORA server update. Everything shown here is live.</div>`
        : '<div class="note"><b>Current-server mode.</b> Examinations, timetable management, performance analytics, archiving, parent requests and phone notifications arrive with the NEXORA server update. Everything shown here is live.</div>';
      root.innerHTML = `${modeNote}
        <section class="hero card">
          <div class="hero-text">
            <p class="eyebrow">${esc(new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }))} · ${esc(fmtTime(new Date()))} IST</p>
            <h2>${greet}${name ? ', ' + esc(name) : ''}.</h2>
            <p class="hero-summary">${summary}.</p>
            <div class="hero-actions">
              ${LEGACY && STAFF ? '' : '<button class="btn btn-gold btn-sm" data-quick="teacher">+ Add teacher</button>'}
              <button class="btn btn-sm" data-quick="student">+ Add student</button>
              <button class="btn btn-sm" data-go="attendance" data-params='{"tab":"live"}'>Live attendance</button>
              ${LEGACY && STAFF && !staffAnnounce ? '<button class="btn btn-sm" data-go="notifications">Send notification</button>' : '<button class="btn btn-sm" data-quick="announcement">New announcement</button>'}
            </div>
          </div>
          <div class="hero-ring" role="img" aria-label="Attendance today ${fmtPct(t.rate)}">
            ${ring([{ label: 'On time', value: t.present - t.late, color: 'var(--c1)' }, { label: 'Late', value: t.late, color: 'var(--c3)' },
              { label: 'Absent', value: t.absent, color: 'var(--c4)' }, { label: 'Leave', value: t.leave, color: 'var(--c5)' }], t.students || 0,
              { label: fmtPct(t.rate), sub: 'present today' })}
            <ul class="ring-legend">
              <li><i style="background:var(--c1)"></i>On time <b>${num(t.present - t.late)}</b></li><li><i style="background:var(--c3)"></i>Late <b>${num(t.late)}</b></li>
              <li><i style="background:var(--c4)"></i>Absent <b>${num(t.absent)}</b></li><li><i style="background:var(--c5)"></i>Leave <b>${num(t.leave)}</b></li>
              <li><i style="background:var(--hover)"></i>Not marked <b>${num(t.unmarked)}</b></li>
            </ul>
          </div>
        </section>
        <div class="metrics">
          ${metric('usercheck', 'Present today', n(t.present), `${num(t.rfid)} by RFID tap`, 'attendance', '{"status":"present"}', sparkline(weekPresent))}
          ${metric('users', 'Students', n(c.students), `${num(c.classes)} classes${c.archived_students ? ` · ${num(c.archived_students)} archived` : ''}`, 'students')}
          ${metric('teacher', 'Teachers', c.teachers_active === null ? '—' : n(c.teachers_active), c.teachers === null ? 'Arrives with the server update' : `active of ${num(c.teachers)}${c.teachers_suspended ? ` · ${num(c.teachers_suspended)} suspended` : ''}`, 'teachers', '{"status":"active"}')}
          ${metric('rfid', 'RFID readers', `${num(c.devices_online)}<small>/${num(c.devices)}</small>`, offline > 0 ? `<span class="tone-bad">${offline} offline</span>` : 'all online', 'rfid')}
        </div>
        <div class="chips">
          ${chip('Absent today', num(t.absent), 'attendance', t.absent ? 'bad' : '', '{"status":"absent"}')}
          ${chip('Late today', num(t.late), 'attendance', t.late ? 'warn' : '', '{"status":"late"}')}
          ${chip('Not marked', num(t.unmarked), 'attendance', '', '{"status":"unmarked"}')}
          ${chip('Upcoming exams', num(c.upcoming_exams), 'exams')}
          ${chip('Parent requests', num(c.pending_requests), 'parents', c.pending_requests ? 'warn' : '', '{"tab":"requests"}')}
          ${chip('Live announcements', num(c.live_announcements), 'announcements')}
        </div>
        <div class="grid g-2-1">
          <div class="card"><div class="card-head"><h2>This week's attendance</h2><span class="sub">Each school day, by status</span></div>
            <div class="card-body flush">${barChart(d.week.filter(w => w.present + w.absent + w.leave > 0).map(w => ({ label: fmtDay(w.date).replace(',', ''), present: w.present - w.late, late: w.late, absent: w.absent, leave: w.leave })),
              [{ key: 'present', label: 'On time', color: 'var(--c1)' }, { key: 'late', label: 'Late', color: 'var(--c3)' }, { key: 'absent', label: 'Absent', color: 'var(--c4)' }, { key: 'leave', label: 'Leave', color: 'var(--c5)' }], { height: 250 })}</div></div>
          <div class="card"><div class="card-head"><h2>Needs attention</h2><span class="sub">${d.alerts.length || 'Nothing'}</span></div><div class="card-body alerts">
            ${d.alerts.length ? d.alerts.map(a => `<button class="alert ${esc(a.tone)}" data-go="${esc(a.view)}"><i></i><span>${esc(a.text)}</span><span class="go">→</span></button>`).join('') : emptyState('All clear', 'Nothing needs your attention right now.')}
          </div></div>
        </div>
        <div class="grid g3">
          <div class="card"><div class="card-head"><h2>Arrivals today</h2><span class="sub">RFID taps per hour</span></div>
            <div class="card-body flush">${barChart(d.hourly.map(h => ({ label: String(h.hour).padStart(2, '0') + ':00', ontime: h.taps - h.late, late: h.late })),
              [{ key: 'ontime', label: 'On time', color: 'var(--c1)' }, { key: 'late', label: 'Late', color: 'var(--c3)' }], { height: 190 })}</div></div>
          <div class="card"><div class="card-head"><h2>Weekly trend</h2><span class="sub">Attendance rate, 8 weeks</span></div>
            <div class="card-body flush">${lineChart(d.weeks.map(w => ({ label: fmtDate(w.week).split(' ').slice(0, 2).join(' '), value: w.rate === null ? null : Number(w.rate) })), { height: 190 })}</div></div>
          <div class="card"><div class="card-head"><h2>Results by subject</h2><span class="sub">Average, 6 months</span></div>
            <div class="card-body">${hbars(d.subjects.map(s => ({ label: s.subject, value: Number(s.average) })))}</div></div>
        </div>
        <div class="grid g2">
          <div class="card"><div class="card-head"><h2>Classes today</h2><span class="sub">Present of enrolled</span></div><div class="card-body">
            ${hbars(d.by_class.map(cl => ({ label: `${cl.class_name}  ${cl.present}/${cl.students}`, value: pct(cl.present, cl.students) })))}</div></div>
          <div class="card"><div class="card-head"><h2>Latest RFID taps</h2><button class="btn btn-ghost btn-sm" data-go="attendance" data-params='{"tab":"live"}'>Live view</button></div><div class="list">
            ${d.scans.map(s => `<div class="list-item"><span class="avatar sm">${esc(initials(s.student_name || '?'))}</span><div class="grow">${esc(s.student_name || 'Unknown card')}<br><small>${esc(s.class_name || '')} · ${esc(s.device_id)}</small></div><div class="right">${tapBadge(s.result)}<br><small>${fmtTime(s.scanned_at)}</small></div></div>`).join('') || emptyState('No taps yet.')}</div></div>
        </div>
        <div class="grid g2">
          <div class="card"><div class="card-head"><h2>Recent activity</h2><button class="btn btn-ghost btn-sm" data-go="audit">Audit trail</button></div><div class="list">
            ${d.activity.map(a => `<div class="list-item"><span class="avatar sm">${esc(initials(a.actor_name))}</span><div class="grow">${esc(a.summary)}<br><small>${esc(a.actor_name || 'System')} · ${ago(a.created_at)}</small></div></div>`).join('') || emptyState('No activity yet.', LEGACY && STAFF ? ' The audit trail arrives with the server update.' : '')}</div></div>
          <div class="card"><div class="card-head"><h2>Upcoming exams</h2><button class="btn btn-ghost btn-sm" data-go="exams">All exams</button></div><div class="list">
            ${d.exams.map(e => `<div class="list-item"><span class="date-tile"><b>${esc(new Date(e.starts_at).toLocaleDateString('en-IN', { day: 'numeric' }))}</b><small>${esc(new Date(e.starts_at).toLocaleDateString('en-IN', { month: 'short' }))}</small></span><div class="grow"><strong>${esc(e.title)} – ${esc(e.subject)}</strong><br><small>${esc((e.class_names || []).join(', ') || 'Assigned students')} · ${fmtTime(e.starts_at)}</small></div></div>`).join('') || emptyState('No exams scheduled.')}</div></div>
        </div>`;
      $$('[data-go]', root).forEach(b => b.addEventListener('click', () => go(b.dataset.go, b.dataset.params ? JSON.parse(b.dataset.params) : {})));
      $$('[data-quick]', root).forEach(b => b.addEventListener('click', () => {
        const q = b.dataset.quick;
        if (q === 'teacher') teacherForm();
        if (q === 'student') studentForm();
        if (q === 'announcement') PH.announcementForm?.();
        if (q === 'exam') PH.examForm?.();
      }));
      if (first) countUp(root);
      autoRefresh(() => { if (current === 'dashboard' && !$('.modal-scrim')) go('dashboard'); }, 60000);
    },
  };
  const tapBadge = result => ({ present_marked: badge('Present', 'ok'), already_marked: badge('Repeat tap', 'muted'), unregistered_card: badge('Unknown card', 'bad'),
    student_unavailable: badge('Error', 'bad') }[result] || badge(result || '—'));

  // =====================================================================
  // Teachers
  // =====================================================================
  const teacherFilters = { search: '', status: '', subject: '', class_name: '' };
  views.teachers = {
    title: 'Teachers',
    sub: 'Accounts, login codes, subjects, classes and activity',
    async render(root, params) {
      if (params.status !== undefined) teacherFilters.status = params.status;
      actionsBar('<button class="btn" id="tExport">Export CSV</button><button class="btn btn-gold" id="tAdd">+ Add teacher</button>');
      $('#tAdd').addEventListener('click', () => teacherForm());
      const lk = await lookups();
      root.innerHTML = `<div class="card"><div class="card-body"><div class="filters">
          <label class="field grow"><span>Search</span><input type="search" id="tSearch" placeholder="Name, teacher code, login code, phone" value="${esc(teacherFilters.search)}"></label>
          <label class="field"><span>Status</span><select id="tStatus">${options([{ value: 'active', label: 'Active' }, { value: 'inactive', label: 'Inactive' }, { value: 'suspended', label: 'Suspended' }], teacherFilters.status, { blank: 'All' })}</select></label>
          <label class="field"><span>Subject</span><select id="tSubject">${options(lk.subjects, teacherFilters.subject, { blank: 'All subjects' })}</select></label>
          <label class="field"><span>Class</span><select id="tClass">${options(lk.classes, teacherFilters.class_name, { blank: 'All classes' })}</select></label>
        </div></div></div>
        <div class="card"><div class="card-head"><h2>Teachers</h2><span class="sub" id="tCount"></span>
          <label class="check"><input type="checkbox" id="tShowCodes"> Show access codes</label></div><div class="card-body flush" id="tTable">${loading()}</div></div>`;
      let rows = [];
      const load = async () => {
        $('#tTable').innerHTML = loading();
        rows = (await api('teachers-list', teacherFilters)).teachers;
        draw();
      };
      const draw = () => {
        const show = $('#tShowCodes').checked;
        $('#tCount').textContent = `${rows.length} teacher${rows.length === 1 ? '' : 's'}`;
        $('#tTable').replaceChildren(table([
          { key: 'full_name', label: 'Teacher', render: r => `<span class="cell-strong">${esc(r.full_name)}</span><span class="cell-sub mono">${esc(r.teacher_code)}</span>` },
          { key: 'login_code', label: 'Login code', render: r => `<span class="mono">${esc(r.login_code)}</span>` },
          { key: 'access_code', label: 'Access code', sort: false, render: r => r.access_code ? `<span class="secret"><span class="mono">${show ? esc(r.access_code) : '••••••••'}</span><button class="btn btn-ghost btn-sm" data-copy="${esc(r.id)}">Copy</button></span>` : '<span class="muted">Not stored</span>' },
          { key: 'subjects', label: 'Subjects', value: r => (r.subjects || []).join(', '), render: r => esc((r.subjects || []).join(', ') || '—') },
          { key: 'classes', label: 'Classes', value: r => (r.classes || []).join(', '), render: r => esc((r.classes || []).join(', ') || '—') },
          { key: 'students', label: 'Students', num: true },
          { key: 'status', label: 'Status', render: r => statusBadge(r.status) },
          { key: 'last_sign_in_at', label: 'Last sign-in', render: r => `<span title="${esc(fmtDateTime(r.last_sign_in_at))}">${ago(r.last_sign_in_at)}</span>` },
        ], rows, { empty: 'No teachers found.', emptyHint: ' Add a teacher to give them their own login code and access code.', onRow: r => teacherProfile(r.id) }));
        $$('[data-copy]', $('#tTable')).forEach(b => b.addEventListener('click', () => {
          const r = rows.find(x => x.id === b.dataset.copy);
          copy(`${r.full_name}\nLogin code: ${r.login_code}\nAccess code: ${r.access_code}`, 'Login and access codes copied');
        }));
      };
      const reload = debounce(load, 250);
      $('#tSearch').addEventListener('input', e => { teacherFilters.search = e.target.value; reload(); });
      [['#tStatus', 'status'], ['#tSubject', 'subject'], ['#tClass', 'class_name']].forEach(([sel, key]) => $(sel).addEventListener('change', e => { teacherFilters[key] = e.target.value; load(); }));
      $('#tShowCodes').addEventListener('change', draw);
      $('#tExport').addEventListener('click', () => download(`teachers-${isoDay()}.csv`, toCSV([
        { key: 'teacher_code', label: 'Teacher code' }, { key: 'full_name', label: 'Name' }, { key: 'login_code', label: 'Login code' }, { key: 'status', label: 'Status' },
        { key: 'phone', label: 'Phone' }, { key: 'email', label: 'E-mail' }, { key: 'subjects', label: 'Subjects' }, { key: 'classes', label: 'Classes' }, { key: 'responsibilities', label: 'Responsibilities' },
        { key: 'last_sign_in_at', label: 'Last sign-in' }], rows.map(r => ({ ...r, subjects: (r.subjects || []).join('; '), classes: (r.classes || []).join('; ') })))));
      await load();
    },
  };

  async function teacherForm(existing = null) {
    const lk = await lookups(true);
    const t = existing || { subjects: [], classes: [], status: 'active' };
    const isNew = !existing;
    const m = modal({
      title: isNew ? 'Add teacher' : `Edit ${t.full_name}`,
      wide: true,
      body: `<form class="form-grid" id="tf" autocomplete="off">
        <label class="field full"><span>Full name</span><input name="full_name" required maxlength="120" value="${esc(t.full_name || '')}"></label>
        <label class="field"><span>Teacher code (staff ID)</span><input name="teacher_code" maxlength="40" placeholder="${isNew ? 'Leave empty to generate' : ''}" value="${esc(t.teacher_code || '')}" style="text-transform:uppercase"></label>
        ${isNew ? `<label class="field"><span>Login code</span><input name="login_code" maxlength="40" placeholder="Leave empty to generate" style="text-transform:uppercase"><small>6–40 letters, digits or hyphens.</small></label>
        <label class="field"><span>Access code</span><input name="access_code" maxlength="60" placeholder="Leave empty to generate a strong one" style="text-transform:uppercase"><small>8–60 characters, no spaces. Not case-sensitive.</small></label>
        <label class="field"><span>Account status</span><select name="status">${options([{ value: 'active', label: 'Active – can sign in' }, { value: 'inactive', label: 'Inactive' }], 'active')}</select></label>` : ''}
        <label class="field"><span>Phone</span><input name="phone" maxlength="40" inputmode="tel" value="${esc(t.phone || '')}"></label>
        <label class="field"><span>E-mail (optional)</span><input name="email" type="email" maxlength="200" value="${esc(t.email || '')}"></label>
        <div class="field full"><span>Subjects</span>${chipOptions('subjects', lk.subjects, t.subjects)}
          <input name="new_subjects" placeholder="Add other subjects, separated by commas" maxlength="300" style="margin-top:6px"></div>
        <div class="field full"><span>Classes</span>${chipOptions('classes', lk.classes, t.classes)}</div>
        <label class="field full"><span>Additional responsibilities</span><textarea name="responsibilities" maxlength="500" rows="2">${esc(t.responsibilities || '')}</textarea></label>
      </form>`,
      actions: [{ label: 'Cancel' }, { label: isNew ? 'Create teacher' : 'Save changes', kind: 'gold', onClick: async () => {
        const f = $('#tf', m.root);
        const val = name => f.elements[name]?.value.trim() || '';
        const subjects = [...checkedValues(f, 'subjects'), ...val('new_subjects').split(',').map(s => s.trim()).filter(Boolean)];
        const body = { full_name: val('full_name'), teacher_code: val('teacher_code').toUpperCase(), phone: val('phone'), email: val('email'),
          subjects, classes: checkedValues(f, 'classes'), responsibilities: val('responsibilities') };
        if (!body.full_name) throw new Error('Enter the teacher\'s full name.');
        if (!isNew) { body.id = t.id; await api('teacher-save', body); toast('Teacher updated.'); }
        else {
          Object.assign(body, { login_code: val('login_code').toUpperCase(), access_code: val('access_code'), status: val('status') });
          let result;
          try { result = await api('teacher-save', body); }
          catch (error) {
            if (error.code !== 'duplicate_teacher') throw error;
            const again = await confirmDialog({ title: 'Possible duplicate', text: esc(error.message), confirm: 'Create anyway' });
            if (!again) return false;
            result = await api('teacher-save', { ...body, allow_same_name: true });
          }
          const cr = result.credentials;
          showCredentials('Teacher credentials', body.full_name, [['Teacher code', cr.teacher_code], ['Login code', cr.login_code], ['Access code', cr.access_code]],
            'The teacher signs in to the Teacher portal with the login code and access code. You can see them again any time under Teachers.');
        }
        lookupsCache = null;
        if (current === 'teachers') go('teachers');
      } }],
    });
  }

  async function teacherProfile(id) {
    const m = modal({ title: 'Teacher', wide: true, body: loading(5) });
    let d;
    try { d = await api('teacher-get', { id }); } catch (error) { m.error(error.message); return; }
    const t = d.teacher;
    $('.modal-head h2', m.root).textContent = t.full_name;
    const body = $('.modal-body', m.root);
    const tabs = ['Profile', 'Students', 'Timetable', 'Activity', 'History'];
    body.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">${statusBadge(t.status)}<span class="badge muted mono">${esc(t.teacher_code)}</span>
        ${t.status_reason ? `<span class="muted">${esc(t.status_reason)}</span>` : ''}<span style="flex:1"></span>
        <button class="btn btn-sm" data-a="edit">Edit</button><button class="btn btn-sm" data-a="creds">Reset codes</button>
        ${t.status !== 'active' ? '<button class="btn btn-sm" data-a="activate">Activate</button>' : '<button class="btn btn-sm" data-a="deactivate">Deactivate</button>' + (LEGACY ? '' : '<button class="btn btn-sm btn-danger" data-a="suspend">Suspend</button>')}
        <button class="btn btn-sm btn-danger" data-a="delete">Delete</button></div>
      <div class="tabs" role="tablist">${tabs.map((x, i) => `<button type="button" role="tab" class="${i ? '' : 'on'}" data-tab="${i}">${x}</button>`).join('')}</div><div id="tpPane"></div>`;
    const panes = [
      () => `<div class="grid g2"><dl class="kv">
          <dt>Login code</dt><dd><span class="mono">${esc(t.login_code)}</span></dd>
          <dt>Access code</dt><dd>${t.access_code ? `<span class="mono" id="tpAccess">••••••••</span> <button class="btn btn-ghost btn-sm" id="tpShow">Show</button> <button class="btn btn-ghost btn-sm" id="tpCopy">Copy both</button>` : '<span class="muted">Not stored. Reset the codes to issue new ones.</span>'}</dd>
          <dt>Phone</dt><dd>${esc(t.phone || '—')}</dd><dt>E-mail</dt><dd>${esc(t.email || '—')}</dd>
          <dt>Subjects</dt><dd>${esc((t.subjects || []).join(', ') || '—')}</dd><dt>Classes</dt><dd>${esc((t.classes || []).join(', ') || '—')}</dd>
          <dt>Responsibilities</dt><dd>${esc(t.responsibilities || '—')}</dd></dl>
        <dl class="kv"><dt>Added</dt><dd>${fmtDate(t.created_at)}</dd><dt>Last sign-in</dt><dd>${fmtDateTime(t.last_sign_in_at)}</dd>
          <dt>Open sessions</dt><dd>${num(t.sessions)}</dd><dt>Codes last reset</dt><dd>${fmtDateTime(t.credentials_reset_at)}</dd>
          <dt>Days signed in (30 days)</dt><dd>${num(d.days_signed_in)}</dd></dl></div>
        <p class="note">NEXORA does not record teacher attendance at school. "Days signed in" counts the days this teacher used the Teacher portal.</p>`,
      () => '',
      () => d.periods.length ? `<div class="list">${d.periods.map(p => `<div class="list-item"><div class="grow"><strong>${esc(p.day_of_week)} ${esc(String(p.start_time).slice(0, 5))}–${esc(String(p.end_time).slice(0, 5))}</strong> ${esc(p.title)}<br><small>${esc(p.class_name || 'Whole school')}${p.room ? ' · ' + esc(p.room) : ''}</small></div>${p.published ? '' : badge('Draft', 'warn')}</div>`).join('')}</div>` : emptyState('No timetable periods assigned.', ' Assign periods under Timetable.'),
      () => `<div class="stats">${[['Attendance marked (30 days)', d.activity.attendance_marked_30d], ['Assignments set (30 days)', d.activity.assignments_30d], ['Marks entered (30 days)', d.activity.marks_30d],
          ['Assignments in total', d.activity.assignments_total], ['Marks in total', d.activity.marks_total]].map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${num(v)}</span></div>`).join('')}</div>
        <h3 style="margin-top:8px;font-size:14px">Recent sign-ins</h3><div class="list">${d.sign_ins.map(s => `<div class="list-item"><div class="grow">${s.success ? badge('Signed in', 'ok') : badge('Failed', 'bad')} <small>${esc(s.reason || '')}</small></div><small>${fmtDateTime(s.created_at)}</small></div>`).join('') || emptyState('No sign-ins recorded yet.')}</div>
        <h3 style="margin-top:8px;font-size:14px">Recent assignments</h3><div class="list">${d.recent_assignments.map(a => `<div class="list-item"><div class="grow">${esc(a.title)} <small>${esc(a.subject)} · ${esc(a.target_code)}</small></div><small>due ${fmtDate(a.due_date)}</small></div>`).join('') || emptyState('None yet.')}</div>`,
      () => `<div class="list">${d.history.map(h => `<div class="list-item"><div class="grow">${esc(h.summary)}<br><small>${esc(h.actor_name || 'System')} · ${esc(h.action)}</small></div><small>${fmtDateTime(h.created_at)}</small></div>`).join('') || emptyState('No history yet.')}</div>`,
    ];
    const show = i => {
      $$('[data-tab]', body).forEach(b => b.classList.toggle('on', Number(b.dataset.tab) === i));
      const pane = $('#tpPane', body);
      if (i === 1) pane.replaceChildren(table([{ key: 'student_name', label: 'Student' }, { key: 'student_code', label: 'Code', render: r => `<span class="mono">${esc(r.student_code)}</span>` }, { key: 'class_name', label: 'Class' }],
        d.students, { empty: 'No students in this teacher\'s classes.', onRow: r => studentProfile(r.id) }));
      else pane.innerHTML = panes[i]();
      if (i === 0 && t.access_code) {
        $('#tpShow', pane).addEventListener('click', e => { const s = $('#tpAccess', pane); const hide = s.textContent === t.access_code; s.textContent = hide ? '••••••••' : t.access_code; e.target.textContent = hide ? 'Show' : 'Hide'; });
        $('#tpCopy', pane).addEventListener('click', () => copy(`${t.full_name}\nLogin code: ${t.login_code}\nAccess code: ${t.access_code}`, 'Login and access codes copied'));
      }
    };
    $$('[data-tab]', body).forEach(b => b.addEventListener('click', () => show(Number(b.dataset.tab))));
    show(0);
    const after = () => { m.close(); if (current === 'teachers') go('teachers'); };
    $$('[data-a]', body).forEach(b => b.addEventListener('click', async () => {
      try {
        const a = b.dataset.a;
        if (a === 'edit') { m.close(); return teacherForm(t); }
        if (a === 'creds') {
          const choice = await new Promise(resolve => {
            const cm = modal({ title: 'Reset login codes', body: `<p>Issue a new access code for <b>${esc(t.full_name)}</b>. Their open sessions end at once.</p>
              ${LEGACY ? '<input type="checkbox" id="rcLogin" hidden>' : '<label class="check"><input type="checkbox" id="rcLogin"> Also issue a new login code</label>'}
              <label class="field"><span>New access code</span><input id="rcCode" maxlength="60" placeholder="Leave empty to generate a strong one" style="text-transform:uppercase"></label>`,
              actions: [{ label: 'Cancel', onClick: () => resolve(null) }, { label: 'Reset codes', kind: 'gold', onClick: () => resolve({ newLogin: $('#rcLogin', cm.root).checked, code: $('#rcCode', cm.root).value.trim() }) }] });
          });
          if (!choice) return;
          const r = await api('teacher-credentials', { id: t.id, generate_login_code: choice.newLogin, access_code: choice.code });
          m.close();
          showCredentials('New teacher codes', t.full_name, [['Login code', r.credentials.login_code], ['Access code', r.credentials.access_code]],
            'The old access code no longer works and the teacher was signed out everywhere.');
          if (current === 'teachers') go('teachers');
        }
        if (a === 'activate' || a === 'deactivate' || a === 'suspend') {
          const status = { activate: 'active', deactivate: 'inactive', suspend: 'suspended' }[a];
          const ok = await confirmDialog({ title: `${label(a)} ${t.full_name}?`, danger: status !== 'active', confirm: label(a),
            text: status === 'active' ? 'The teacher will be able to sign in again.' : 'The teacher is signed out everywhere at once and cannot sign in until reactivated.',
            reason: status === 'suspended' ? 'required' : status === 'inactive' ? true : false });
          if (!ok) return;
          const r = await api('teacher-status', { id: t.id, status, reason: ok.reason });
          toast(`${t.full_name} is now ${status}${r.sessions_ended ? ` (${r.sessions_ended} session${r.sessions_ended > 1 ? 's' : ''} ended)` : ''}.`);
          after();
        }
        if (a === 'delete') {
          const ok = await confirmDialog({ title: `Delete ${t.full_name}?`, danger: true, confirm: 'Delete teacher', typed: 'DELETE',
            text: 'The teacher account is removed for good. Records they created (attendance, marks, assignments) stay. Usually deactivating is better.' });
          if (!ok) return;
          await api('teacher-delete', { id: t.id });
          toast('Teacher removed.');
          lookupsCache = null;
          after();
        }
      } catch (error) { if (error.code !== 'cancelled') toast(error.message, 'bad'); }
    }));
  }

  // =====================================================================
  // Students
  // =====================================================================
  const studentFilters = { search: '', class_name: '', status: 'active' };
  const selectedStudents = new Set();
  views.students = {
    title: 'Students',
    sub: 'Records, logins, RFID cards, attendance and results',
    async render(root, params) {
      if (params.class_name !== undefined) studentFilters.class_name = params.class_name;
      actionsBar('<button class="btn" id="sImport">Import CSV</button><button class="btn" id="sExport">Export CSV</button><button class="btn btn-gold" id="sAdd">+ Add student</button>');
      $('#sAdd').addEventListener('click', () => studentForm());
      $('#sImport').addEventListener('click', importStudents);
      const lk = await lookups();
      root.innerHTML = `<div class="card"><div class="card-body"><div class="filters">
          <label class="field grow"><span>Search</span><input type="search" id="sSearch" placeholder="Name, student code or guardian" value="${esc(studentFilters.search)}"></label>
          <label class="field"><span>Class</span><select id="sClass">${options(lk.classes, studentFilters.class_name, { blank: 'All classes' })}</select></label>
          <label class="field"><span>Status</span><select id="sStatus">${options([{ value: 'active', label: 'Current students' }, { value: 'archived', label: 'Archived' }, { value: 'all', label: 'All' }], studentFilters.status)}</select></label>
        </div></div></div>
        <div class="card"><div class="card-head"><h2>Students</h2><span class="sub" id="sCount"></span>
          <div id="sBulk" hidden style="display:flex;gap:6px;flex-wrap:wrap"><span class="badge gold" id="sSel"></span>
            <button class="btn btn-sm" data-bulk="move">Move to class</button><button class="btn btn-sm" data-bulk="archive">Archive</button><button class="btn btn-sm" data-bulk="restore">Restore</button>
            <button class="btn btn-sm btn-ghost" data-bulk="clear">Clear</button></div></div>
          <div class="card-body flush" id="sTable">${loading()}</div></div>`;
      let rows = [];
      const bulkBar = () => { $('#sBulk').hidden = !selectedStudents.size; $('#sSel').textContent = `${selectedStudents.size} selected`; };
      const load = async () => {
        $('#sTable').innerHTML = loading();
        rows = (await api('students-list', studentFilters)).students;
        const ids = new Set(rows.map(r => String(r.id)));
        [...selectedStudents].forEach(id => { if (!ids.has(id)) selectedStudents.delete(id); });
        $('#sCount').textContent = `${rows.length} student${rows.length === 1 ? '' : 's'}`;
        $('#sTable').replaceChildren(table([
          { key: 'student_name', label: 'Student', render: r => `<span class="cell-strong">${esc(r.student_name)}</span><span class="cell-sub mono">${esc(r.student_code)}</span>` },
          { key: 'class_name', label: 'Class' },
          { key: 'guardian_name', label: 'Guardian', render: r => `${esc(r.guardian_name || '—')}<span class="cell-sub">${esc(r.guardian_phone || '')}</span>` },
          { key: 'has_login', label: 'Login', value: r => (r.has_login ? 1 : 0), render: r => (r.has_login ? `${badge('Has login', 'ok')}<span class="cell-sub">${ago(r.last_sign_in_at)}</span>` : badge('No login', 'warn')) },
          { key: 'card_uid', label: 'RFID card', render: r => (r.card_uid ? `<span class="mono">${esc(r.card_uid)}</span>` : badge('No card', 'muted')) },
          { key: 'attendance', label: 'Attendance (30 d)', num: true, value: r => pct(r.present, r.marked), render: r => fmtPct(pct(r.present, r.marked)) },
          { key: 'parent_access', label: 'Parent access', value: r => (r.parent_access ? 1 : 0), render: r => (r.parent_access ? badge('Allowed', 'ok') : badge('Paused', 'bad')) },
          { key: 'archived_at', label: 'Status', render: r => (r.archived_at ? badge('Archived', 'muted') : badge('Current', 'ok')) },
        ], rows, { empty: 'No students found.', emptyHint: ' Add a student, or import a CSV file.', onRow: r => studentProfile(r.id),
          selectable: LEGACY ? null : { selected: selectedStudents, key: r => r.id, onChange: bulkBar } }));
        bulkBar();
      };
      const reload = debounce(load, 250);
      $('#sSearch').addEventListener('input', e => { studentFilters.search = e.target.value; reload(); });
      $('#sClass').addEventListener('change', e => { studentFilters.class_name = e.target.value; load(); });
      $('#sStatus').addEventListener('change', e => { studentFilters.status = e.target.value; load(); });
      $('#sExport').addEventListener('click', () => download(`students-${isoDay()}.csv`, toCSV(['student_code', 'student_name', 'class_name', 'grade', 'division', 'guardian_name', 'guardian_phone',
        'guardian_email', 'has_login', 'card_uid', 'parent_access', 'archived_at'].map(k => ({ key: k, label: label(k) })), rows)));
      $$('[data-bulk]', root).forEach(b => b.addEventListener('click', async () => {
        const op = b.dataset.bulk;
        if (op === 'clear') { selectedStudents.clear(); return load(); }
        const ids = [...selectedStudents];
        try {
          let body = { ids, op };
          if (op === 'move') {
            const target = await new Promise(resolve => {
              const mm = modal({ title: `Move ${ids.length} student${ids.length > 1 ? 's' : ''}`, body: `<label class="field"><span>New class</span><select id="bmClass">${options(lk.classes, '')}</select></label>`,
                actions: [{ label: 'Cancel', onClick: () => resolve(null) }, { label: 'Move', kind: 'gold', onClick: () => resolve($('#bmClass', mm.root).value) }] });
            });
            if (!target) return;
            body.class_name = target;
          } else {
            const ok = await confirmDialog({ title: `${label(op)} ${ids.length} student${ids.length > 1 ? 's' : ''}?`, confirm: label(op), danger: op === 'archive',
              text: op === 'archive' ? 'Archived students cannot sign in, their RFID cards are switched off and they disappear from the teacher portal. Their records are kept and they can be restored.' : 'Restored students can sign in again. Assign their RFID cards again if needed.',
              reason: op === 'archive' ? 'required' : false });
            if (!ok) return;
            body.reason = ok.reason;
          }
          const r = await api('students-bulk', body);
          toast(`${r.done} student${r.done === 1 ? '' : 's'} updated.${r.failed?.length ? ` ${r.failed.length} could not be changed.` : ''}`, r.failed?.length ? 'warn' : 'ok');
          selectedStudents.clear();
          lookupsCache = null;
          load();
        } catch (error) { if (error.code !== 'cancelled') toast(error.message, 'bad'); }
      }));
      await load();
    },
  };

  async function studentForm(existing = null) {
    const lk = await lookups();
    const s = existing || {};
    const isNew = !existing;
    const m = modal({
      title: isNew ? 'Add student' : `Edit ${s.student_name}`,
      wide: true,
      body: `<form class="form-grid" id="sf" autocomplete="off">
        <label class="field"><span>Full name</span><input name="student_name" required maxlength="120" value="${esc(s.student_name || '')}"></label>
        <label class="field"><span>Class</span><select name="class_name" required>${options(lk.classes, s.class_name, { blank: 'Choose a class' })}</select><small>Add classes under Academics → Classes.</small></label>
        <label class="field"><span>Grade</span><input name="grade" maxlength="20" value="${esc(s.grade || '')}"></label>
        <label class="field"><span>Division</span><input name="division" maxlength="20" value="${esc(s.division || '')}"></label>
        ${isNew ? `<label class="field"><span>Student code (login name)</span><input name="student_code" maxlength="40" placeholder="Leave empty to generate" style="text-transform:uppercase"></label>
          <label class="field"><span>RFID card UID (optional)</span><input name="card_uid" maxlength="30" placeholder="e.g. 39C38E02" style="text-transform:uppercase"></label>
          <label class="check full"><input type="checkbox" name="make_login" checked> Create the student's portal login with a generated password</label>` : ''}
        <label class="field"><span>Guardian name</span><input name="guardian_name" maxlength="120" value="${esc(s.guardian_name || '')}"></label>
        <label class="field"><span>Guardian phone</span><input name="guardian_phone" maxlength="40" inputmode="tel" value="${esc(s.guardian_phone || '')}"></label>
        <label class="field full"><span>Guardian e-mail</span><input name="guardian_email" type="email" maxlength="200" value="${esc(s.guardian_email || '')}"></label>
      </form>`,
      actions: [{ label: 'Cancel' }, { label: isNew ? 'Add student' : 'Save changes', kind: 'gold', onClick: async () => {
        const f = $('#sf', m.root);
        const val = name => f.elements[name]?.value.trim() || '';
        const body = { student_name: val('student_name'), class_name: val('class_name'), grade: val('grade'), division: val('division'),
          guardian_name: val('guardian_name'), guardian_phone: val('guardian_phone'), guardian_email: val('guardian_email') };
        if (!body.student_name || !body.class_name) throw new Error('Enter the name and choose the class.');
        if (!isNew) body.id = s.id;
        else Object.assign(body, { student_code: val('student_code').toUpperCase(), card_uid: val('card_uid'), generate_password: f.elements.make_login.checked });
        const r = await api('student-save', body);
        if (r.credentials?.password) {
          showCredentials('Student login', `${r.student.student_name} · ${r.student.class_name}`, [['Student code', r.student.student_code], ['Password', r.credentials.password]],
            'The student signs in to the Student portal with this code and password. The password is shown only now; you can set a new one at any time. Parents use the student code.');
        } else toast(isNew ? `Added ${r.student.student_name} (${r.student.student_code}).` : 'Student updated.');
        lookupsCache = null;
        if (current === 'students') go('students');
      } }],
    });
  }

  async function studentProfile(id) {
    const m = modal({ title: 'Student', wide: true, body: loading(5) });
    let d;
    try { d = await api('student-get', { id }); } catch (error) { m.error(error.message); return; }
    const s = d.student;
    $('.modal-head h2', m.root).textContent = `${s.student_name} · ${s.class_name}`;
    const body = $('.modal-body', m.root);
    const sum = d.summary;
    const tabs = ['Overview', 'Attendance', 'Marks', 'Assignments', 'History'];
    body.innerHTML = `<div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center"><span class="badge muted mono">${esc(s.student_code)}</span>
        ${s.archived_at ? badge('Archived', 'muted') : badge('Current', 'ok')} ${d.parent_access ? '' : badge('Parent access paused', 'bad')}<span style="flex:1"></span>
        <button class="btn btn-sm" data-a="edit">Edit</button><button class="btn btn-sm" data-a="password">${s.has_login ? 'Reset password' : 'Create login'}</button>
        <button class="btn btn-sm" data-a="card">Assign / replace card</button>
        ${LEGACY ? '' : s.archived_at ? '<button class="btn btn-sm" data-a="restore">Restore</button>' : '<button class="btn btn-sm" data-a="archive">Archive</button>'}
        <button class="btn btn-sm btn-danger" data-a="delete">Delete</button></div>
      <div class="tabs">${tabs.map((x, i) => `<button type="button" class="${i ? '' : 'on'}" data-tab="${i}">${x}</button>`).join('')}</div><div id="spPane"></div>`;
    const panes = [
      () => `<div class="grid g2"><dl class="kv"><dt>Grade / division</dt><dd>${esc([s.grade, s.division].filter(Boolean).join(' / ') || '—')}</dd>
          <dt>Guardian</dt><dd>${esc(s.guardian_name || '—')} ${esc(s.guardian_phone || '')}<br>${esc(s.guardian_email || '')}</dd>
          <dt>Added</dt><dd>${fmtDate(s.created_at)}</dd>${s.archived_at ? `<dt>Archived</dt><dd>${fmtDate(s.archived_at)} – ${esc(s.archived_reason || '')}</dd>` : ''}
          <dt>Portal login</dt><dd>${s.has_login ? `Yes · last sign-in ${ago(d.account?.last_sign_in_at)} · ${num(d.account?.sessions)} open session(s)` : 'No login yet'}</dd>
          <dt>Parent visits</dt><dd>${num(d.parent_visits.total)} in total, ${num(d.parent_visits.last_30_days)} in 30 days</dd></dl>
        <div><h3 style="font-size:14px;margin-bottom:6px">Linked parents</h3><div class="list">${d.parents.map(p => `<div class="list-item"><div class="grow">${esc(p.full_name)} <small>${esc(p.relationship || '')}</small><br><small>${esc(p.phone || '')} ${esc(p.email || '')}</small></div></div>`).join('') || emptyState('No parent records linked.', ' Link parents under Parents.')}</div>
          <h3 style="font-size:14px;margin:10px 0 6px">RFID cards</h3><div class="list">${d.cards.map(c => `<div class="list-item"><div class="grow mono">${esc(c.card_uid)}</div>${c.active ? badge('Active', 'ok') : badge('Off', 'muted')}<small>${fmtDate(c.created_at)}</small></div>`).join('') || emptyState('No card yet.')}</div></div></div>`,
      () => `<div class="stats">${[['Days recorded', sum.days], ['Present', sum.present], ['Late', sum.late], ['Absent', sum.absent], ['Leave', sum.leave], ['Rate', fmtPct(pct(sum.present, sum.days))]]
          .map(([k, v]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${typeof v === 'string' ? v : num(v)}</span></div>`).join('')}</div>`,
      () => '', () => '',
      () => `<h3 style="font-size:14px">Attendance corrections</h3><div class="list">${d.corrections.map(c => `<div class="list-item"><div class="grow">${fmtDate(c.attendance_date)}: ${esc(c.before?.status || 'not marked')} → ${esc(c.after?.status || 'removed')}<br><small>${esc(c.reason)} · ${esc(c.actor_name)}</small></div><small>${fmtDateTime(c.created_at)}</small></div>`).join('') || emptyState('No corrections.')}</div>
        <h3 style="font-size:14px;margin-top:10px">Record history</h3><div class="list">${d.history.map(h => `<div class="list-item"><div class="grow">${esc(h.summary)}<br><small>${esc(h.actor_name || 'System')}</small></div><small>${fmtDateTime(h.created_at)}</small></div>`).join('') || emptyState('No changes recorded.')}</div>`,
    ];
    const show = i => {
      $$('[data-tab]', body).forEach(b => b.classList.toggle('on', Number(b.dataset.tab) === i));
      const pane = $('#spPane', body);
      pane.innerHTML = panes[i]();
      if (i === 1) pane.appendChild(table([{ key: 'attendance_date', label: 'Date', render: r => fmtDay(r.attendance_date) }, { key: 'status', label: 'Status', render: r => attBadge(r) },
        { key: 'source', label: 'Source', render: r => (r.source === 'rfid' ? `RFID ${fmtTime(r.scanned_at)}` : 'Manual') + (r.corrected_at ? ` ${badge('Corrected', 'gold')}` : '') }, { key: 'device_id', label: 'Reader' }], d.attendance, { empty: 'No attendance yet.' }));
      if (i === 2) pane.appendChild(table([{ key: 'assessed_on', label: 'Date', render: r => fmtDate(r.assessed_on) }, { key: 'exam_name', label: 'Exam' }, { key: 'subject', label: 'Subject' },
        { key: 'marks_obtained', label: 'Marks', num: true, render: r => `${num(r.marks_obtained)} / ${num(r.marks_total)}` }, { key: 'percent', label: '%', num: true, value: r => Number(r.percent), render: r => fmtPct(r.percent) }], d.marks, { empty: 'No marks yet.' }));
      if (i === 3) pane.appendChild(table([{ key: 'due_date', label: 'Due', render: r => fmtDate(r.due_date) }, { key: 'title', label: 'Assignment' }, { key: 'subject', label: 'Subject' },
        { key: 'status', label: 'Status', render: r => badge(r.status, r.status === 'Completed' ? 'ok' : r.status === 'Not Completed' ? 'bad' : 'muted') }], d.assignments, { empty: 'No assignments.' }));
    };
    $$('[data-tab]', body).forEach(b => b.addEventListener('click', () => show(Number(b.dataset.tab))));
    show(0);
    const after = () => { m.close(); lookupsCache = null; if (current === 'students') go('students'); };
    $$('[data-a]', body).forEach(b => b.addEventListener('click', async () => {
      try {
        const a = b.dataset.a;
        if (a === 'edit') { m.close(); return studentForm(s); }
        if (a === 'password') {
          const pw = await new Promise(resolve => {
            const pm = modal({ title: s.has_login ? 'Reset password' : 'Create login', body: `<p>${s.has_login ? 'The student is signed out everywhere and must use the new password.' : 'The student signs in with their student code and this password.'}</p>
              <label class="field"><span>New password</span><input id="pwNew" type="text" maxlength="72" placeholder="Leave empty to generate one" autocomplete="off"><small>10 to 72 characters.</small></label>`,
              actions: [{ label: 'Cancel', onClick: () => resolve(null) }, { label: 'Save password', kind: 'gold', onClick: () => resolve($('#pwNew', pm.root).value) }] });
          });
          if (pw === null) return;
          const r = await api('student-password', pw ? { id: s.id, password: pw } : { id: s.id, generate_password: true });
          showCredentials('Student login', `${s.student_name} · ${s.class_name}`, [['Student code', s.student_code], ['Password', r.credentials.password]]);
          return;
        }
        if (a === 'card') {
          const res = await new Promise(resolve => {
            const cm = modal({ title: 'Assign or replace RFID card', body: `<p>Current active card: <b class="mono">${esc(d.cards.find(c => c.active)?.card_uid || 'none')}</b>. Assigning a new card switches the old one off; past taps are kept.</p>
              <label class="field"><span>New card UID</span><input id="ncUid" maxlength="30" style="text-transform:uppercase" placeholder="e.g. 39C38E02"></label>
              <label class="field"><span>Reason (lost, broken, new…)</span><input id="ncWhy" maxlength="300" value="${d.cards.some(c => c.active) ? '' : 'First card'}"></label>`,
              actions: [{ label: 'Cancel', onClick: () => resolve(null) }, { label: 'Assign card', kind: 'gold', onClick: () => resolve({ uid: $('#ncUid', cm.root).value, reason: $('#ncWhy', cm.root).value }) }] });
          });
          if (!res) return;
          await api('card-replace', { student_id: s.id, card_uid: res.uid, reason: res.reason });
          toast('Card assigned.');
          return after();
        }
        if (a === 'archive' || a === 'restore') {
          const ok = await confirmDialog({ title: `${label(a)} ${s.student_name}?`, confirm: label(a), danger: a === 'archive', reason: a === 'archive' ? 'required' : false,
            text: a === 'archive' ? 'The student cannot sign in, their RFID cards are switched off and they are hidden from the teacher portal. All records are kept.' : 'The student can sign in again. Assign their RFID card again if needed.' });
          if (!ok) return;
          await api('student-' + a, { id: s.id, reason: ok.reason });
          toast(a === 'archive' ? 'Student archived.' : 'Student restored.');
          return after();
        }
        if (a === 'delete') {
          const ok = await confirmDialog({ title: `Delete ${s.student_name} permanently?`, danger: true, confirm: 'Delete permanently', typed: s.student_code,
            text: 'This removes the student, their login, cards, attendance and homework updates for good. Archive instead to keep the records.' });
          if (!ok) return;
          await api('student-delete', { id: s.id });
          toast('Student deleted.');
          return after();
        }
      } catch (error) { if (error.code !== 'cancelled') toast(error.message, 'bad'); }
    }));
  }

  // CSV columns: student_name, class_name, grade, division, guardian_name,
  // guardian_phone, guardian_email, student_code, card_uid.
  function parseCSV(text) {
    const rows = [];
    let row = [], field = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) { if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; } else if (ch === '"') quoted = false; else field += ch; continue; }
      if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(field); rows.push(row); row = []; field = ''; }
      else field += ch;
    }
    if (field || row.length) { row.push(field); rows.push(row); }
    return rows.filter(r => r.some(c => c.trim()));
  }
  function importStudents() {
    const m = modal({
      title: 'Import students from CSV', wide: true,
      body: `<p>The first row names the columns. Required: <b>student_name</b>, <b>class_name</b>. Optional: grade, division, guardian_name, guardian_phone, guardian_email, student_code, card_uid.
        Each class must already exist. Logins are not created by import; set passwords afterwards.</p>
        <input type="file" id="impFile" accept=".csv,text/csv"><div id="impPreview"></div>`,
      actions: [{ label: 'Template', onClick: () => { download('students-template.csv', 'student_name,class_name,grade,division,guardian_name,guardian_phone,guardian_email,student_code,card_uid\r\n'); return false; } },
        { label: 'Cancel' },
        { label: 'Import', kind: 'gold', onClick: async () => {
          if (!parsed.length) throw new Error('Choose a CSV file with at least one student.');
          const r = await api('students-import', { rows: parsed });
          $('#impPreview', m.root).innerHTML = `<p class="note">${r.created} imported, ${r.failed} failed.</p>`;
          $('#impPreview', m.root).appendChild(table([{ key: 'row', label: 'Row', num: true }, { key: 'ok', label: 'Result', render: x => (x.ok ? badge('Added', 'ok') : badge('Failed', 'bad')) },
            { key: 'student_name', label: 'Student / error', render: x => esc(x.ok ? `${x.student_name} (${x.student_code})` : x.error) }], r.results));
          parsed = [];
          lookupsCache = null;
          if (current === 'students') go('students');
          return false;
        } }],
    });
    let parsed = [];
    $('#impFile', m.root).addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) return m.error('The file is larger than 2 MB. Split it into smaller files.');
      const rows = parseCSV(await file.text());
      const head = (rows.shift() || []).map(h => h.trim().toLowerCase().replace(/^﻿/, ''));
      if (!head.includes('student_name') || !head.includes('class_name')) return m.error('The first row must name the columns, including student_name and class_name.');
      parsed = rows.map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] || '').trim()]).filter(([h]) => ['student_name', 'class_name', 'grade', 'division', 'guardian_name', 'guardian_phone', 'guardian_email', 'student_code', 'card_uid'].includes(h))));
      m.error('');
      $('#impPreview', m.root).replaceChildren(table(['student_name', 'class_name', 'student_code', 'guardian_name', 'card_uid'].map(k => ({ key: k, label: label(k) })), parsed.slice(0, 50)));
      $('#impPreview', m.root).insertAdjacentHTML('afterbegin', `<p class="note">${parsed.length} student${parsed.length === 1 ? '' : 's'} ready to import${parsed.length > 50 ? ' (first 50 shown)' : ''}.</p>`);
    });
  }

  // =====================================================================
  // Parents
  // =====================================================================
  views.parents = {
    title: 'Parents',
    sub: 'Requests, parent records, portal access and visits',
    async render(root, params) {
      let tab = LEGACY ? (['records', 'visits'].includes(params.tab) ? params.tab : 'records') : params.tab || 'requests';
      actionsBar('<button class="btn btn-gold" id="pAdd">+ Add parent</button>');
      $('#pAdd').addEventListener('click', () => parentForm());
      root.innerHTML = `<div class="tabs" id="pTabs">${[['requests', 'Requests'], ['records', 'Parent records'], ['access', 'Portal access'], ['visits', 'Portal visits']].filter(([k]) => !LEGACY || ['records', 'visits'].includes(k)).map(([k, v]) => `<button data-t="${k}">${v}</button>`).join('')}</div><div id="pPane"></div>`;
      const pane = $('#pPane');
      const draw = async () => {
        $$('#pTabs button').forEach(b => b.classList.toggle('on', b.dataset.t === tab));
        pane.innerHTML = `<div class="card">${loading()}</div>`;
        if (tab === 'requests') {
          pane.innerHTML = `<div class="card"><div class="card-head"><h2>Requests from parents</h2><select id="rqStatus" style="width:auto">${options([{ value: 'pending', label: 'Waiting' }, { value: 'open', label: 'New' }, { value: 'in_progress', label: 'In progress' }, { value: 'resolved', label: 'Resolved' }], params.rq || 'pending', { blank: 'All' })}</select></div><div class="card-body flush" id="rqList">${loading()}</div></div>`;
          const loadRq = async () => {
            const { messages } = await api('parent-messages', { status: $('#rqStatus').value });
            setNavBadge('parents', messages.filter(x => x.status !== 'resolved').length || null);
            $('#rqList').replaceChildren(table([
              { key: 'created_at', label: 'Received', render: r => fmtDateTime(r.created_at) },
              { key: 'subject', label: 'Request', render: r => `<span class="cell-strong">${esc(r.subject)}</span><span class="cell-sub">${esc(r.message.slice(0, 90))}${r.message.length > 90 ? '…' : ''}</span>` },
              { key: 'parent_name', label: 'From', render: r => `${esc(r.parent_name)}<span class="cell-sub">${esc(r.contact || '')}</span>` },
              { key: 'student_name', label: 'Student', render: r => `${esc(r.student_name || r.student_code)}<span class="cell-sub">${esc(r.class_name || '')}</span>` },
              { key: 'status', label: 'Status', render: r => statusBadge(r.status) },
            ], messages, { empty: 'No parent requests.', emptyHint: ' Parents send requests from the Parent portal ("Contact the school").', onRow: r => replyRequest(r, loadRq) }));
          };
          $('#rqStatus').addEventListener('change', () => { params.rq = $('#rqStatus').value; loadRq(); });
          await loadRq();
        }
        if (tab === 'records' || tab === 'access') {
          const data = await api('parents-list', {});
          if (tab === 'records') {
            pane.innerHTML = `<div class="card"><div class="card-head"><h2>Parent records</h2><input type="search" id="prSearch" placeholder="Search parents or children" style="max-width:280px"></div><div class="card-body flush" id="prList"></div></div>`;
            const drawList = list => $('#prList').replaceChildren(table([
              { key: 'full_name', label: 'Parent', render: r => `<span class="cell-strong">${esc(r.full_name)}</span><span class="cell-sub">${esc([r.phone, r.email].filter(Boolean).join(' · '))}</span>` },
              { key: 'children', label: 'Children', sort: false, render: r => r.children.map(c => `<span class="badge ${c.access ? '' : 'bad'}">${esc(c.student_name)} · ${esc(c.class_name)}${c.access ? '' : ' · paused'}</span>`).join(' ') || '—' },
              { key: 'last_portal_visit', label: 'Last portal visit', render: r => ago(r.last_portal_visit) },
              { key: 'active', label: 'Record', render: r => (r.active ? badge('Active', 'ok') : badge('Inactive', 'muted')) },
              { key: 'id', label: '', sort: false, render: r => (LEGACY ? '' : `<div class="actions"><button class="btn btn-sm" data-pa="${r.id}" data-on="0">Pause access</button><button class="btn btn-sm" data-pa="${r.id}" data-on="1">Allow access</button></div>`) },
            ], list, { empty: 'No parent records yet.', emptyHint: ' Parents open the portal with their child\'s student code; add a record to keep their contact details and link several children.', onRow: r => parentForm(r) }));
            drawList(data.parents);
            const search = debounce(async v => drawList((await api('parents-list', { search: v })).parents), 250);
            $('#prSearch').addEventListener('input', e => search(e.target.value));
            pane.addEventListener('click', async e => {
              const b = e.target.closest('[data-pa]');
              if (!b) return;
              const enabled = b.dataset.on === '1';
              const ok = await confirmDialog({ title: enabled ? 'Allow parent access?' : 'Pause parent access?', confirm: enabled ? 'Allow' : 'Pause', danger: !enabled, reason: enabled ? false : 'required',
                text: enabled ? 'The parent portal opens again for all of this parent\'s children.' : 'The parent portal stops opening for all of this parent\'s children until you allow it again.' });
              if (!ok) return;
              try { const r = await api('parent-access', { parent_id: b.dataset.pa, enabled, reason: ok.reason }); toast(`Parent access ${enabled ? 'allowed' : 'paused'} for ${r.changed} child(ren).`); draw(); }
              catch (error) { toast(error.message, 'bad'); }
            });
          } else {
            const p = data.portal || {};
            pane.innerHTML = `<div class="grid g2"><div class="card"><div class="card-head"><h2>What parents can see</h2><button class="btn btn-sm" id="paSettings">Change in Settings</button></div><div class="card-body"><dl class="kv">
              <dt>Parent portal</dt><dd>${p.parent_code_access === false ? badge('Switched off', 'bad') : badge('Open', 'ok')}</dd>
              ${['attendance', 'homework', 'timetable', 'teacher_notes'].map(k => `<dt>${label(k)}</dt><dd>${p['parent_show_' + k] === false ? badge('Hidden', 'muted') : badge('Shown', 'ok')}</dd>`).join('')}</dl></div></div>
              <div class="card"><div class="card-head"><h2>Pause access for one child</h2></div><div class="card-body" style="display:grid;gap:10px"><div id="paPicker"></div>
                <label class="field"><span>Reason</span><input id="paReason" maxlength="300"></label><button class="btn btn-danger" id="paPause">Pause access</button></div></div></div>
              <div class="card"><div class="card-head"><h2>Paused</h2><span class="sub">${data.blocked.length} child(ren)</span></div><div class="card-body flush" id="paList"></div></div>`;
            const picked = new Map();
            studentPicker($('#paPicker'), picked);
            $('#paSettings').addEventListener('click', () => go('settings', { tab: 'portals' }));
            $('#paPause').addEventListener('click', async () => {
              try { await api('parent-access', { student_ids: [...picked.keys()], enabled: false, reason: $('#paReason').value }); toast('Parent access paused.'); draw(); }
              catch (error) { toast(error.message, 'bad'); }
            });
            $('#paList').replaceChildren(table([{ key: 'student_name', label: 'Student', render: r => `${esc(r.student_name)}<span class="cell-sub mono">${esc(r.student_code)}</span>` }, { key: 'class_name', label: 'Class' },
              { key: 'reason', label: 'Reason' }, { key: 'created_at', label: 'Paused', render: r => `${fmtDate(r.created_at)}<span class="cell-sub">${esc(r.created_by || '')}</span>` },
              { key: 'student_id', label: '', sort: false, render: r => `<button class="btn btn-sm" data-allow="${r.student_id}">Allow again</button>` }], data.blocked, { empty: 'Parent access is open for every student.' }));
            $$('[data-allow]', pane).forEach(b => b.addEventListener('click', async () => {
              try { await api('parent-access', { student_ids: [b.dataset.allow], enabled: true }); toast('Parent access allowed.'); draw(); } catch (error) { toast(error.message, 'bad'); }
            }));
          }
        }
        if (tab === 'visits') {
          const v = await api('parent-requests', {});
          pane.innerHTML = `<div class="stats">${[['Visits today', v.today], ['Visits this week', v.week], ['Children viewed today', v.children_today], ['Wrong codes today', v.failed_today]].map(([k, x]) => `<div class="stat" style="cursor:default"><span class="label">${k}</span><span class="value">${num(x)}</span></div>`).join('')}</div>
            <div class="card"><div class="card-head"><h2>Parent portal visits</h2><span class="sub">Every time the portal was opened with a student code</span></div><div class="card-body flush" id="pvList"></div></div>`;
          $('#pvList').replaceChildren(table([{ key: 'created_at', label: 'When', render: r => fmtDateTime(r.created_at) }, { key: 'student_code', label: 'Code used', render: r => `<span class="mono">${esc(r.student_code)}</span>` },
            { key: 'student_name', label: 'Student', render: r => esc(r.student_name || '—') }, { key: 'class_name', label: 'Class' }, { key: 'success', label: 'Result', render: r => (r.success ? badge('Opened', 'ok') : badge('Wrong code', 'bad')) }], v.requests, { empty: 'No visits yet.' }));
        }
      };
      $$('#pTabs button').forEach(b => b.addEventListener('click', () => { tab = b.dataset.t; draw().catch(e => toast(e.message, 'bad')); }));
      await draw();
    },
  };

  function replyRequest(r, reload) {
    const m = modal({
      title: r.subject,
      body: `<dl class="kv"><dt>From</dt><dd>${esc(r.parent_name)} ${esc(r.contact || '')}</dd><dt>Student</dt><dd>${esc(r.student_name || r.student_code)} · ${esc(r.class_name || '')}</dd><dt>Received</dt><dd>${fmtDateTime(r.created_at)}</dd></dl>
        <p style="white-space:pre-wrap;padding:12px;border-radius:10px;background:var(--bg-2)">${esc(r.message)}</p>
        <label class="field"><span>Reply to the parent (shown in the Parent portal)</span><textarea id="rpText" maxlength="2000" rows="4">${esc(r.response || '')}</textarea></label>
        <label class="field"><span>Status</span><select id="rpStatus">${options([{ value: 'open', label: 'New' }, { value: 'in_progress', label: 'In progress' }, { value: 'resolved', label: 'Resolved' }], r.status === 'open' ? 'resolved' : r.status)}</select></label>
        ${r.responded_at ? `<small class="muted">Last reply ${fmtDateTime(r.responded_at)} by ${esc(r.responded_by || '')}</small>` : ''}`,
      actions: [{ label: 'Cancel' }, { label: 'Save', kind: 'gold', onClick: async () => {
        await api('parent-message-update', { id: r.id, status: $('#rpStatus', m.root).value, response: $('#rpText', m.root).value });
        toast('Request updated.');
        reload();
      } }],
    });
  }

  function parentForm(p = null) {
    const chosen = new Map((p?.children || []).map(c => [String(c.student_id), { id: c.student_id, student_name: c.student_name, class_name: c.class_name, relationship: c.relationship }]));
    const m = modal({
      title: p ? `Edit ${p.full_name}` : 'Add parent', wide: true,
      body: `<form class="form-grid" id="pf"><label class="field"><span>Full name</span><input name="full_name" maxlength="120" value="${esc(p?.full_name || '')}"></label>
        <label class="field"><span>Phone</span><input name="phone" maxlength="40" value="${esc(p?.phone || '')}"></label>
        <label class="field"><span>E-mail</span><input name="email" type="email" maxlength="200" value="${esc(p?.email || '')}"></label>
        <label class="field"><span>Address</span><input name="address" maxlength="300" value="${esc(p?.address || '')}"></label>
        <label class="field full"><span>Notes</span><textarea name="notes" maxlength="1000" rows="2">${esc(p?.notes || '')}</textarea></label>
        <label class="check full"><input type="checkbox" name="active" ${p?.active === false ? '' : 'checked'}> Active record</label>
        <div class="field full"><span>Children (several allowed)</span><div id="pfPicker"></div><div id="pfRel" style="display:grid;gap:6px;margin-top:8px"></div></div></form>`,
      actions: [
        ...(p ? [{ label: 'Delete', kind: 'danger', onClick: async () => {
          const ok = await confirmDialog({ title: 'Delete this parent record?', danger: true, confirm: 'Delete', text: 'The contact record is removed. The children and their parent portal access are not affected.' });
          if (!ok) return false;
          await api('parent-delete', { id: p.id });
          toast('Parent record deleted.');
          go('parents', { tab: 'records' });
        } }] : []),
        { label: 'Cancel' },
        { label: 'Save', kind: 'gold', onClick: async () => {
          const f = $('#pf', m.root);
          const children = [...chosen.values()].map(c => ({ student_id: c.id, relationship: $(`[data-rel="${c.id}"]`, m.root)?.value || '' }));
          await api('parent-save', { id: p?.id || '', full_name: f.elements.full_name.value, phone: f.elements.phone.value, email: f.elements.email.value,
            address: f.elements.address.value, notes: f.elements.notes.value, active: f.elements.active.checked, children });
          toast('Parent saved.');
          go('parents', { tab: 'records' });
        } }],
    });
    const drawRel = () => { $('#pfRel', m.root).innerHTML = [...chosen.values()].map(c => `<label class="field"><span>${esc(c.student_name)} – relationship</span><input data-rel="${c.id}" maxlength="40" value="${esc(c.relationship || '')}" placeholder="Mother, father, guardian…"></label>`).join(''); };
    studentPicker($('#pfPicker', m.root), chosen, { onChange: drawRel });
    drawRel();
  }

  // ---------------------------------------------------------- sign-in
  function showSignIn(message = '') {
    // The sign-in form instead of the hub: no welcome (welcome.js).
    window.NexoraWelcome?.cancel();
    $('#app').hidden = true;
    $('#signin').hidden = false;
    $('#signinError').textContent = message;
    ['#schoolCode', '#loginCode', '#secretCode'].forEach(s => { $(s).value = ''; });
    document.title = 'Principal Hub · NEXORA';
    applyThemeLabels();
    setSigninKind(LEGACY ? signinKind : 'principal');
  }

  // Which codes the sign-in form asks for: the principal's three codes.
  function setSigninKind(kind) {
    signinKind = kind;
    const staff = kind === 'staff';
    $('#schoolField').hidden = staff;
    $('#loginLvl').textContent = staff ? '1' : '2';
    $('#secretLvl').textContent = staff ? '2' : '3';
    $('#loginLabel').textContent = staff ? 'Login code' : 'Principal login code';
    $('#secretLabel').textContent = staff ? 'Access code' : 'Principal secret code';
    $('#signinIntro').textContent = staff ? 'Enter your login code and access code.'
      : 'Enter your three codes, one step at a time. For your security, the hub does not say which one is wrong.';
    $('#signinModeNote').hidden = true;
    showStep(0);
  }

  // Step-by-step sign-in: one code per screen (school code → login code → secret code). Nothing is sent until the last step, and
  // the server checks every code together, so it never reveals which was wrong.
  let signinStep = 0;
  const signinSteps = () => (LEGACY && signinKind === 'staff' ? ['#loginField', '#secretField'] : ['#schoolField', '#loginField', '#secretField']);
  const stepNames = () => (LEGACY && signinKind === 'staff' ? ['login code', 'access code'] : ['school code', 'login code', 'secret code']);
  function showStep(index) {
    const steps = signinSteps();
    signinStep = Math.max(0, Math.min(index, steps.length - 1));
    ['#schoolField', '#loginField', '#secretField'].forEach(s => { $(s).hidden = steps[signinStep] !== s; });
    $('#stepText').textContent = `Step ${signinStep + 1} of ${steps.length}`;
    $('#stepDots').innerHTML = steps.map((_, i) => `<i class="${i <= signinStep ? 'on' : ''}"></i>`).join('');
    $('#stepBack').hidden = signinStep === 0;
    stepLabel();
    $(`${steps[signinStep]} input`).focus();
  }
  // "Sign in securely" on the last step, or once every code is filled in.
  const allFilled = () => signinSteps().every(s => $(`${s} input`).value.trim());
  const stepLabel = () => { $('#signinButton').textContent = signinStep === signinSteps().length - 1 || allFilled() ? 'Sign in securely' : 'Next →'; };
  ['#schoolCode', '#loginCode', '#secretCode'].forEach(s => $(s).addEventListener('input', stepLabel));
  $('#stepBack').addEventListener('click', () => { $('#signinError').textContent = ''; showStep(signinStep - 1); });

  $('#showCodes').addEventListener('change', e => ['#schoolCode', '#loginCode', '#secretCode'].forEach(s => { $(s).type = e.target.checked ? 'text' : 'password'; }));
  $('#signinForm').addEventListener('submit', async event => {
    event.preventDefault();
    const staffKind = LEGACY && signinKind === 'staff';
    const codes = { school_code: $('#schoolCode').value.trim(), login_code: $('#loginCode').value.trim(), secret_code: $('#secretCode').value.trim() };
    const steps = signinSteps();
    const empty = steps.findIndex(s => !$(`${s} input`).value.trim());
    if (empty !== -1) {
      // This step is empty: ask for it. Otherwise go on to the first empty step.
      $('#signinError').textContent = empty === signinStep ? `Enter the ${stepNames()[empty]}.` : '';
      showStep(empty);
      return;
    }
    STAFF = staffKind;
    const button = $('#signinButton');
    button.disabled = true;
    button.textContent = 'Checking…';
    button.setAttribute('aria-busy', 'true');
    $('#signinError').textContent = '';
    try {
      const result = await request('/api/principal/login', codes);
      session.token = result.token;
      ['#schoolCode', '#loginCode', '#secretCode'].forEach(s => { $(s).value = ''; });
      await startHub();
      // Signed in just now (not a restored session): a short welcome.
      window.NexoraWelcome?.opened({ role: 'principal', name: session.info?.admin?.display_name, force: true });
    } catch (error) {
      $('#signinError').textContent = error.message;
      $('#secretCode').value = '';
    } finally {
      button.disabled = false;
      button.removeAttribute('aria-busy');
      if (!$('#signin').hidden) showStep(signinSteps().length - 1); // back on the secret code step; Back reaches the others
    }
  });

  async function startHub() {
    const info = await api('session');
    staffAnnounce = Boolean(LEGACY && STAFF && await window.PHStaff?.canAnnounce?.());
    session.info = { ...info, school_name: info.school_name };
    lastActivity = Date.now();
    $('#signin').hidden = true;
    $('#app').hidden = false;
    $('#userName').textContent = info.admin.display_name;
    $('#userInitials').textContent = initials(info.admin.display_name);
    $('#schoolName').textContent = info.school_name || 'Principal Hub';
    applyThemeLabels();
    renderNav();
    startIdleWatch();
    lookupsCache = null;
    go(location.hash.slice(1) || 'dashboard');
  }

  // ------------------------------------------------------- command palette
  // Ctrl+K / ⌘K: jump to a section, run an action, or find a student or
  // teacher. Everything it lists is something the hub can already do.
  function openPalette() {
    if (!session.info || $('.palette-scrim')) return;
    const sections = NAV.flatMap(([group, items]) => items.filter(([key]) => !hiddenView(key)).map(([key, , text]) => ({ kind: 'Go to', label: text, sub: group, icon: key, run: () => go(key) })));
    const actions = [
      ...(LEGACY && STAFF ? [] : [{ kind: 'Action', label: 'Add a teacher', icon: 'teachers', run: () => teacherForm() }]),
      { kind: 'Action', label: 'Add a student', icon: 'students', run: () => studentForm() },
      ...(LEGACY && STAFF && !staffAnnounce ? [] : [{ kind: 'Action', label: 'New announcement', icon: 'announcements', run: () => PH.announcementForm?.() }]),
      ...(LEGACY && !STAFF ? [] : [{ kind: 'Action', label: 'Create an exam', icon: 'exams', run: () => PH.examForm?.() }]),
      { kind: 'Action', label: 'Send a notification', icon: 'notifications', run: () => go('notifications') },
      { kind: 'Action', label: 'Live attendance', icon: 'attendance', run: () => go('attendance', { tab: 'live' }) },
      { kind: 'Action', label: 'Run a report', icon: 'reports', run: () => go('reports') },
      { kind: 'Action', label: 'Switch light / dark', icon: 'settings', run: () => document.querySelector('[data-theme-toggle]')?.click() },
    ];
    const scrim = document.createElement('div');
    scrim.className = 'palette-scrim';
    scrim.innerHTML = `<div class="palette" role="dialog" aria-modal="true" aria-label="Search the Principal Hub">
      <div class="palette-input"><span class="nx-ico" data-i="search"></span><input type="text" placeholder="Search sections, actions, students and teachers…" aria-label="Search" autocomplete="off" spellcheck="false"><kbd>Esc</kbd></div>
      <div class="palette-list" role="listbox"></div></div>`;
    document.body.appendChild(scrim);
    const input = $('input', scrim), list = $('.palette-list', scrim);
    const previous = document.activeElement;
    let items = [], active = 0, people = [], term = '';
    const close = () => { scrim.remove(); document.removeEventListener('keydown', onKey, true); previous?.focus?.(); };
    const draw = () => {
      const q = term.trim().toLowerCase();
      const match = it => !q || (it.label + ' ' + (it.sub || '')).toLowerCase().includes(q);
      items = [...sections.filter(match), ...actions.filter(match), ...people];
      active = Math.min(active, Math.max(0, items.length - 1));
      let lastKind = '';
      list.innerHTML = items.map((it, i) => {
        const head = it.kind !== lastKind ? `<div class="palette-group">${esc(it.kind)}</div>` : '';
        lastKind = it.kind;
        return `${head}<button type="button" role="option" class="palette-item ${i === active ? 'on' : ''}" data-i="${i}" aria-selected="${i === active}">
          <span class="ico" data-i="${esc(it.icon || 'search')}"></span><span class="grow">${esc(it.label)}${it.sub ? `<small>${esc(it.sub)}</small>` : ''}</span><span class="hint">↵</span></button>`;
      }).join('') || `<p class="palette-empty">${q.length >= 2 ? 'Nothing matches “' + esc(term) + '”.' : 'Type to search.'}</p>`;
      $('.palette-item.on', list)?.scrollIntoView({ block: 'nearest' });
    };
    const pick = i => { const it = items[i]; if (!it) return; close(); it.run(); };
    const search = debounce(async q => {
      people = [];
      if (q.trim().length >= 2) {
        try {
          const [s, t] = await Promise.all([api('students-list', { search: q.trim() }), (LEGACY && STAFF) ? Promise.resolve({ teachers: [] }) : api('teachers-list', { search: q.trim() }).catch(() => ({ teachers: [] }))]);
          if (term !== q) return;
          people = [...s.students.slice(0, 6).map(x => ({ kind: 'Students', label: x.student_name, sub: `${x.class_name} · ${x.student_code}`, icon: 'students', run: () => studentProfile(x.id) })),
            ...t.teachers.slice(0, 4).map(x => ({ kind: 'Teachers', label: x.full_name, sub: (x.subjects || []).join(', ') || x.teacher_code, icon: 'teachers', run: () => teacherProfile(x.id) }))];
        } catch { /* offline: sections and actions still work */ }
      }
      draw();
    }, 220);
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); close(); }
      else if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); draw(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); draw(); }
      else if (e.key === 'Enter' && document.activeElement === input) { e.preventDefault(); pick(active); }
    };
    document.addEventListener('keydown', onKey, true);
    input.addEventListener('input', () => { term = input.value; active = 0; draw(); search(term); });
    list.addEventListener('click', e => { const b = e.target.closest('.palette-item'); if (b) pick(Number(b.dataset.i)); });
    scrim.addEventListener('mousedown', e => { if (e.target === scrim) close(); });
    draw();
    input.focus();
  }
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && session.info) { e.preventDefault(); openPalette(); }
  });
  $('#searchBtn').addEventListener('click', () => openPalette());
  if (/Mac|iPhone|iPad/.test(navigator.platform || '')) $('kbd').forEach(k => { k.textContent = k.textContent.replace('Ctrl', '⌘'); });

  window.addEventListener('hashchange', () => { if (session.info) { const key = location.hash.slice(1); if (key && key !== current) go(key); } });
  $('#nav').addEventListener('click', e => { const a = e.target.closest('a[data-view]'); if (!a) return; e.preventDefault(); go(a.dataset.view); });
  $('#signOut').addEventListener('click', async () => {
    const ok = await confirmDialog({ title: 'Sign out?', text: 'Your Principal Hub session ends on this device.', confirm: 'Sign out' });
    if (ok) endSession('You have signed out.', true);
  });
  $('#menuBtn').addEventListener('click', () => { const open = !$('#app').classList.contains('nav-open'); $('#app').classList.toggle('nav-open', open); $('#menuBtn').setAttribute('aria-expanded', String(open)); });
  $('#scrim').addEventListener('click', () => { $('#app').classList.remove('nav-open'); $('#menuBtn').setAttribute('aria-expanded', 'false'); });

  // Shared with part 2.
  window.PH = { $, $$, esc, num, pct, fmtPct, fmtDate, fmtDay, fmtTime, fmtDateTime, ago, isoDay, localInput, debounce, label, initials, toast, modal, confirmDialog, api, table,
    loading, emptyState, badge, statusBadge, attBadge, tapBadge, barChart, lineChart, hbars, download, toCSV, cellText, printDocument, printTable, copy, lookups,
    resetLookups: () => { lookupsCache = null; }, options, chipOptions, checkedValues, studentPicker, showCredentials, views, go, actionsBar, autoRefresh,
    studentProfile, teacherProfile, openPalette, sparkline, ring, countUp, get current() { return current; }, get legacy() { return LEGACY === true; }, get staff() { return LEGACY === true && STAFF; }, session };

  // Resume a session in this tab, if any.
  document.addEventListener('DOMContentLoaded', async () => {
    applyThemeLabels();
    await detectServer();
    if (!session.token) return showSignIn();
    try {
      await startHub();
      // Opening the hub with a saved session: welcome once per visit (welcome.js).
      window.NexoraWelcome?.opened({ role: 'principal', name: session.info?.admin?.display_name });
    } catch (error) {
      // Offline without saved data: keep the session for when the connection returns.
      if (error.code === 'offline') return showSignIn('You are offline. Connect to the internet to open the Principal Hub on this device for the first time.');
      session.token = null;
      showSignIn('Please sign in again.');
    }
  });
})();
